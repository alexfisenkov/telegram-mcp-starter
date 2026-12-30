import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Installed, manifest-applied runtime with a synthetic client. No session, no Telegram endpoint.
const packageDir = resolve(process.env.TELEGRAM_MCP_RUNTIME_PACKAGE_DIR ?? 'node_modules/@overpod/mcp-telegram');
const requireFromPackage = createRequire(join(packageDir, 'package.json'));
const { Api } = requireFromPackage('telegram/tl/index.js');
const { z } = await import(pathToFileURL(requireFromPackage.resolve('zod')));
const load = (path) => import(pathToFileURL(join(packageDir, 'dist', path)));
const { TelegramService } = await load('telegram-client.js');
const { ADMIN_RIGHTS, checkAdminRights, grantedAdminRights } = await load('telegram-helpers.js');
const { registerChatTools } = await load('tools/chats.js');

const { RateLimiter } = await load('rate-limiter.js');

const CHAT = '@synthetic_group';
const USER = '@synthetic_user';
const FULL = ['changeInfo', 'postMessages', 'editMessages', 'deleteMessages', 'banUsers', 'inviteUsers', 'pinMessages', 'manageCall',
  'manageTopics', 'postStories', 'editStories', 'deleteStories'];
const HELD = ['changeInfo', 'deleteMessages', 'banUsers', 'inviteUsers', 'pinMessages', 'addAdmins', 'manageCall', 'other'];
const toRights = (names) => new Api.ChatAdminRights(Object.fromEntries(names.map((name) => [name, true])));
const admin = (names, extra = {}) => new Api.ChannelParticipantAdmin({ userId: 7n, promotedBy: 1n, date: 1, adminRights: toRights(names), ...extra });
const member = new Api.ChannelParticipant({ userId: 7n, date: 1 });
const forbidden = () => Object.assign(new Error('Your admin rights do not allow you to do this. (caused by channels.EditAdmin)'), { errorMessage: 'RIGHT_FORBIDDEN' });

/** The fake server refuses rights the caller lacks, like Telegram does. */
function fixture({ target = member, own = admin(HELD), broadcast = false, grant, onEdit, onRead } = {}) {
  const state = { target, edits: [], targetReads: 0, options: [] };
  const channel = new Api.Channel({ id: 9n, username: 'synthetic_group', title: 'Synthetic', photo: new Api.ChatPhotoEmpty(), date: 1, megagroup: !broadcast, broadcast });
  const service = Object.create(TelegramService.prototype);
  service.connected = true;
  service.entityCache = new Map();
  service.ensureConnected = async () => true;
  service.rateLimiter = new RateLimiter({ maxRequestsPerSecond: 1000 });
  service.client = {
    async getEntity(id) { return id === CHAT ? channel : new Api.User({ id: 7n, accessHash: 3n, firstName: 'Synthetic' }); },
    async invoke(request, _dcId, options) {
      if (request instanceof Api.channels.GetChannels) return { chats: [channel] };
      state.options.push(options);
      if (request instanceof Api.channels.GetParticipant) {
        if (request.participant instanceof Api.InputPeerSelf) return { participant: own };
        state.targetReads += 1;
        onRead?.(state);
        return { participant: state.target };
      }
      assert.ok(request instanceof Api.channels.EditAdmin);
      state.edits.push(request);
      onEdit?.(state);
      const names = grantedAdminRights(request.adminRights);
      const held = own instanceof Api.ChannelParticipantCreator ? ADMIN_RIGHTS : grantedAdminRights(own.adminRights);
      const channelOnly = broadcast ? [] : ['postMessages', 'editMessages'];
      if (!held.includes('addAdmins') || names.some((name) => !held.includes(name) && !channelOnly.includes(name))) throw forbidden();
      state.target = admin(grant ?? [...names, 'other'], { rank: request.rank });
      return new Api.Updates({ updates: [], users: [], chats: [], date: 0, seq: 0 });
    }
  };
  const tools = new Map();
  registerChatTools({ registerTool: (name, config, handler) => tools.set(name, { config, handler }) }, service);
  const call = async (args) => {
    const { config, handler } = tools.get('telegram-set-admin');
    const result = await handler(z.object(config.inputSchema).parse({ chatId: CHAT, userId: USER, ...args }), {});
    return { text: result.content[0].text, isError: result.isError === true };
  };
  return { state, call, service };
}
const creator = new Api.ChannelParticipantCreator({ userId: 1n, adminRights: toRights([]) });

test('the accepted names are exactly the pinned TL schema', () => {
  const schema = Object.keys(new Api.ChatAdminRights({})).filter((name) => !['flags', 'originalArgs'].includes(name));
  assert.deepEqual([...ADMIN_RIGHTS].sort(), schema.sort());
});

test('rights: only the listed ones are sent, the resulting set is reported', async () => {
  const { state, call } = fixture();
  const { text, isError } = await call({ rights: ['deleteMessages'] });
  assert.equal(isError, false, text);
  assert.equal(state.edits.length, 1);
  assert.deepEqual(grantedAdminRights(state.edits[0].adminRights), ['deleteMessages']);
  assert.ok(state.edits[0].adminRights.getBytes().length > 0);
  assert.equal(text, `Promoted ${USER} to admin in ${CHAT}\nChat: Synthetic (9)\nAdmin rights now: deleteMessages, other`);
});

test('an existing admin: rights are replaced, the old set is shown, the title survives', async () => {
  const target = admin(['banUsers', 'pinMessages'], { rank: 'Helper' });
  const kept = fixture({ target });
  const { text } = await kept.call({ rights: ['deleteMessages'] });
  assert.match(text, /Admin rights now: deleteMessages, other\nReplaced previous rights: banUsers, pinMessages$/u);
  assert.equal(kept.state.edits[0].rank, 'Helper');
  for (const [title, rank] of [['New', 'New'], ['', '']]) {
    const f = fixture({ target });
    await f.call({ rights: ['deleteMessages'], title });
    assert.equal(f.state.edits[0].rank, rank);
  }
});

test('without rights the request and the answer are unchanged, with no extra reads', async () => {
  const { state, call } = fixture({ own: creator, target: admin(['banUsers'], { rank: 'Old' }) });
  assert.equal((await call({ title: 'Rank' })).text, `Promoted ${USER} to admin in ${CHAT} (Rank)\nChat: Synthetic (9)`);
  assert.deepEqual(grantedAdminRights(state.edits[0].adminRights).sort(), [...FULL].sort());
  await call({});
  assert.equal(state.edits[1].rank, '');
  assert.equal(state.targetReads, 0);
  assert.deepEqual(state.options, [undefined, undefined]);
});

test('unknown names and an empty list are refused before any request', async () => {
  const { state, call, service } = fixture();
  await assert.rejects(call({ rights: ['deleteEverything'] }));
  await assert.rejects(call({ rights: [] }));
  await assert.rejects(service.setAdmin(CHAT, USER, { rights: ['deleteEverything'] }), /Unknown admin rights: deleteEverything\. Allowed: changeInfo/u);
  await assert.rejects(service.setAdmin(CHAT, USER, { rights: [] }), /empty.*telegram-remove-admin/u);
  assert.throws(() => checkAdminRights(['flags']), /Unknown/u);
  assert.equal(state.edits.length, 0); assert.equal(state.targetReads, 0);
});

test('rights the caller lacks are named, with and without the parameter', async () => {
  const explicit = await fixture().call({ rights: ['deleteMessages', 'manageTopics'] });
  assert.equal(explicit.isError, true);
  assert.match(explicit.text, /Missing: manageTopics\. .*RIGHT_FORBIDDEN/u);
  const full = await fixture().call({});
  assert.match(full.text, /Missing: manageTopics, postStories, editStories, deleteStories\./u);
  const inChannel = await fixture({ broadcast: true }).call({ rights: ['postMessages'] });
  assert.match(inChannel.text, /Missing: postMessages\./u);
  const noAppoint = await fixture({ own: admin(['deleteMessages']) }).call({ rights: ['deleteMessages'] });
  assert.match(noAppoint.text, /Missing: addAdmins\./u);
  const plain = await fixture({ own: member }).call({ rights: ['deleteMessages'] });
  assert.match(plain.text, /not an admin/u);
  const foreign = await fixture({ onEdit: () => { throw forbidden(); } }).call({ rights: ['deleteMessages'] });
  assert.match(foreign.text, /appointed by someone else/u);
  const other = await fixture({ onEdit: () => { throw Object.assign(new Error('USER_PRIVACY_RESTRICTED'), { errorMessage: 'USER_PRIVACY_RESTRICTED' }); } }).call({ rights: ['deleteMessages'] });
  assert.equal(other.text, 'Error: USER_PRIVACY_RESTRICTED');
});

test('a partial grant or an unreadable result is a warning', async () => {
  assert.match((await fixture({ grant: ['other'] }).call({ rights: ['deleteMessages'] })).text, /Admin rights now: other\nWarning: Telegram did not grant: deleteMessages/u);
  const unread = await fixture({ onRead: (s) => { if (s.targetReads === 2) throw new Error('synthetic'); } }).call({ rights: ['deleteMessages'] });
  assert.equal(unread.isError, false); assert.match(unread.text, /Warning: .*could not be read back/u); assert.doesNotMatch(unread.text, /rights now/u);
});

test('an unconfirmed grant is looked up, retried within the call and never reported as a success blindly', async () => {
  const lost = () => { throw Object.assign(new Error('RPC timed out after 20000ms'), { name: 'TimeoutError' }); };
  const applied = fixture({ onEdit: (s) => { s.target = admin(['deleteMessages', 'other']); lost(); } });
  const { text, isError } = await applied.call({ rights: ['deleteMessages'] });
  assert.equal(isError, false); assert.equal(applied.state.edits.length, 1); assert.match(text, /Admin rights now: deleteMessages, other$/u);
  // Rights wider than requested are not "applied": the target was a full admin before.
  const wide = fixture({ target: admin(FULL), onEdit: (s) => { if (s.edits.length === 1) lost(); } });
  await wide.call({ rights: ['deleteMessages'] });
  assert.equal(wide.state.edits.length, 2);
  for (const options of wide.state.options) assert.ok(options.timeout <= 20000 && options.floodSleepThreshold === 0);
  const dead = await fixture({ onEdit: lost }).call({ rights: ['deleteMessages'] });
  assert.match(dead.text, /may or may not have been applied/u);
});

test('remove-admin names the real chat', async () => {
  const { service } = fixture({ target: admin(['banUsers']), own: creator });
  assert.deepEqual(await service.removeAdmin(CHAT, USER), { chatId: '9', chatName: 'Synthetic' });
});

test('a lost change of the title alone is repeated, not taken for applied', async () => {
  const f = fixture({ target: admin(['deleteMessages'], { rank: 'Old' }), onEdit: (s) => { if (s.edits.length === 1) throw Object.assign(new Error('RPC timed out after 20000ms'), { name: 'TimeoutError' }); } });
  assert.equal((await f.call({ rights: ['deleteMessages'], title: 'New' })).isError, false);
  assert.equal(f.state.edits.length, 2); assert.equal(f.state.target.rank, 'New');
});
