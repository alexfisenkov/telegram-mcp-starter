import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Installed, manifest-applied runtime with a synthetic client. No session, no Telegram endpoint.
const packageDir = resolve(process.env.TELEGRAM_MCP_RUNTIME_PACKAGE_DIR ?? 'node_modules/@overpod/mcp-telegram');
const requireFromPackage = createRequire(join(packageDir, 'package.json'));
const { Api, TelegramClient, utils } = requireFromPackage('telegram');
const { StringSession } = requireFromPackage('telegram/sessions');
const { z } = await import(pathToFileURL(requireFromPackage.resolve('zod')));
const load = (path) => import(pathToFileURL(join(packageDir, 'dist', path)));
const { TelegramService } = await load('telegram-client.js');
const { expandRestrictFlags, missingRestrictFlags, parseRestrictDuration, RESTRICT_FLAGS } = await load('telegram-helpers.js');
const { registerChatTools } = await load('tools/chats.js');
const { RateLimiter } = await load('rate-limiter.js');

const CHAT = '@synthetic_group';
const USER = '@synthetic_user';
const DAY = 86400;
const FOREVER = 2147483647;
const common = { title: 'Synthetic', photo: new Api.ChatPhotoEmpty(), date: 1 };
const supergroup = new Api.Channel({ id: 9n, accessHash: 4n, megagroup: true, ...common });
const member = new Api.ChannelParticipant({ userId: 7n, date: 1 });
const banned = (rights, extra = {}) => new Api.ChannelParticipantBanned({
  peer: new Api.PeerUser({ userId: 7n }), kickedBy: 1n, date: 1, bannedRights: new Api.ChatBannedRights({ untilDate: 0, ...rights }), ...extra
});
const rpcError = (code) => Object.assign(new Error(`400: ${code}`), { errorMessage: code });
const now = () => Math.floor(Date.now() / 1000);

/** The fake server keeps one participant; editBanned replaces it the way Telegram does. */
function fixture({ entity = supergroup, participant = member, onEdit, onRead } = {}) {
  const state = { participant, edits: [], reads: 0 };
  const service = Object.create(TelegramService.prototype);
  service.connected = true;
  service.rateLimiter = new RateLimiter({ maxRequestsPerSecond: 1000 });
  service.ensureConnected = async () => true;
  service.resolveChat = async () => entity;
  service.client = {
    async getEntity(id) {
      if (id !== USER) throw new Error(`Could not find the input entity for ${id}`);
      return new Api.User({ id: 7n, accessHash: 3n, firstName: 'Synthetic', username: 'synthetic_user' });
    },
    async invoke(request) {
      if (request instanceof Api.channels.GetParticipant) {
        state.reads += 1;
        onRead?.(state);
        if (state.participant === null) throw rpcError('USER_NOT_PARTICIPANT');
        return { participant: state.participant };
      }
      assert.ok(request instanceof Api.channels.EditBanned);
      state.edits.push(request);
      const replaced = onEdit?.(request, state, this);
      const rights = request.bannedRights;
      const any = [...RESTRICT_FLAGS, 'viewMessages'].some((flag) => rights[flag]);
      state.participant = replaced ?? (any ? banned({ ...rights }) : member);
      return new Api.Updates({ updates: [], users: [], chats: [], date: 0, seq: 0 });
    }
  };
  const tools = new Map();
  registerChatTools({ registerTool: (name, config, handler) => tools.set(name, { config, handler }) }, service);
  const call = async (name, args) => {
    const { config, handler } = tools.get(name);
    const result = await handler(z.object(config.inputSchema).parse({ chatId: CHAT, ...args }), {});
    return { text: result.content[0].text, isError: result.isError === true };
  };
  return { state, call, service };
}
const deniedFlags = (rights) => [...RESTRICT_FLAGS, 'viewMessages'].filter((flag) => rights[flag]);

test('duration parser accepts clear terms and refuses what Telegram would turn into forever', () => {
  for (const [text, seconds] of [['1m', 60], ['30m', 1800], ['2h', 7200], ['7d', 7 * DAY], ['1w', 7 * DAY], ['1d 12h', 129600],
    ['1d12h', 129600], ['90 minutes', 5400], ['2 Hours', 7200], ['365d', 365 * DAY], ['forever', 0], [' Forever ', 0]])
    assert.equal(parseRestrictDuration(text), seconds, text);
  for (const text of ['0m', '10s', '29s', '59s', '366d', '367d', '9999999d']) assert.throws(() => parseRestrictDuration(text), /out of range/u, text);
  for (const text of ['', '30', '-5m', '2 months', '1.5h', 'soon', '2h later', 'forever 2h', undefined]) assert.throws(() => parseRestrictDuration(text), /Invalid duration/u, String(text));
});

test('flags: umbrellas expand, viewMessages is never accepted, every flag exists in the TL schema', () => {
  const schema = Object.keys(new Api.ChatBannedRights({ untilDate: 0 }));
  for (const flag of RESTRICT_FLAGS) assert.ok(schema.includes(flag), flag);
  assert.equal(RESTRICT_FLAGS.includes('viewMessages'), false);
  assert.throws(() => expandRestrictFlags(['viewMessages']), /unknown flags/u);
  assert.throws(() => expandRestrictFlags([]), /empty list/u);
  const all = expandRestrictFlags();
  for (const flag of schema.filter((name) => /^(send|embed)/u.test(name) && name !== 'sendReactions')) assert.ok(all.includes(flag), flag);
  assert.equal(all.includes('sendReactions'), false);
  assert.deepEqual(missingRestrictFlags({ sendMessages: true }, all), []);
  assert.deepEqual(missingRestrictFlags({ sendPhotos: true }, ['sendPhotos', 'sendVideos']), ['sendVideos']);
});

test('default restriction: timed, keeps reading, serializes and is verified by a read-back', async () => {
  const { state, call } = fixture();
  const from = now();
  const { text, isError } = await call('telegram-restrict-user', { userId: USER, duration: '2h' });
  assert.equal(isError, false, text);
  assert.equal(state.edits.length, 1);
  const [request] = state.edits;
  assert.ok(request.bannedRights.untilDate >= from + 7200 && request.bannedRights.untilDate <= now() + 7200);
  assert.deepEqual(deniedFlags(request.bannedRights), expandRestrictFlags());
  assert.ok(!request.bannedRights.viewMessages);
  assert.equal(text, ['Restricted: Synthetic (@synthetic_user) (7)', 'Chat: Synthetic (9)', 'Denied: all messages and media',
    `Until: ${new Date(request.bannedRights.untilDate * 1000).toISOString()} (UTC)`, 'Still in the group, can read', 'Verified: Telegram reports this state'].join('\n'));
  const client = new TelegramClient(new StringSession(''), 1, '0'.repeat(32), {});
  await request.resolve(client, utils);
  assert.equal(request.participant.className, 'InputPeerUser');
  assert.ok(request.getBytes().length > 0);
});

test('duration is mandatory; forever must be spelled out; custom deny sets only the chosen flags', async () => {
  const { state, call } = fixture();
  await assert.rejects(call('telegram-restrict-user', { userId: USER }));
  await assert.rejects(call('telegram-restrict-user', { userId: USER, duration: '1h', deny: ['viewMessages'] }));
  await assert.rejects(call('telegram-restrict-user', { userId: USER, duration: '1h', deny: [] }));
  assert.equal(state.edits.length, 0);
  const { text } = await call('telegram-restrict-user', { userId: USER, duration: 'forever', deny: ['sendPlain', 'sendReactions'] });
  assert.equal(state.edits[0].bannedRights.untilDate, 0);
  assert.deepEqual(deniedFlags(state.edits[0].bannedRights), ['sendPlain', 'sendReactions']);
  assert.match(text, /Denied: sendPlain, sendReactions\nUntil: forever\n/u);
  assert.match(text, /Verified/u);
});

test('refusals happen before any write', async () => {
  const basic = new Api.Chat({ id: 9n, participantsCount: 1, version: 1, ...common });
  const channel = new Api.Channel({ id: 9n, broadcast: true, ...common });
  const admin = new Api.ChannelParticipantAdmin({ userId: 7n, promotedBy: 1n, date: 1, canEdit: true, adminRights: new Api.ChatAdminRights({}) });
  const creator = new Api.ChannelParticipantCreator({ userId: 7n, adminRights: new Api.ChatAdminRights({}) });
  for (const [options, args, pattern] of [
    [{ entity: basic }, {}, /basic group/u],
    [{ entity: channel }, {}, /only in supergroups/u],
    [{ participant: admin }, {}, /admin or the creator/u],
    [{ participant: creator }, {}, /admin or the creator/u],
    [{ participant: banned({ viewMessages: true }) }, {}, /telegram-unban-user/u],
    [{}, { duration: '20s' }, /out of range/u],
    [{}, { duration: '400d' }, /out of range/u],
    [{}, { userId: '123' }, /telegram-get-chat-members/u]
  ]) {
    const { state, call } = fixture(options);
    const { text, isError } = await call('telegram-restrict-user', { userId: USER, duration: '1h', ...args });
    assert.equal(isError, true); assert.match(text, pattern); assert.equal(state.edits.length, 0);
  }
});

test('Telegram errors arrive explained, with the original code', async () => {
  for (const [code, pattern] of [['USER_ADMIN_INVALID', /admin or the creator/u], ['CHAT_ADMIN_REQUIRED', /not an admin/u]]) {
    const { call } = fixture({ onEdit: () => { throw rpcError(code); } });
    const { text, isError } = await call('telegram-restrict-user', { userId: USER, duration: '1h' });
    assert.equal(isError, true); assert.match(text, pattern); assert.ok(text.includes(code));
  }
});

test('FLOOD_WAIT is retried with a fresh untilDate and without the library sleeping', async () => {
  const thresholds = [];
  const { state, call } = fixture({ onEdit: (_request, s, client) => {
    thresholds.push(client._floodSleepThreshold);
    if (s.edits.length === 1) throw rpcError('FLOOD_WAIT_2');
  } });
  const { isError } = await call('telegram-restrict-user', { userId: USER, duration: '1m' });
  assert.equal(isError, false); assert.deepEqual(thresholds, [0, 0]);
  assert.ok(state.edits[1].bannedRights.untilDate - state.edits[0].bannedRights.untilDate >= 2);
});

test('a different or unreadable final state is a warning, never a false success', async () => {
  const run = async (options) => (await fixture(options).call('telegram-restrict-user', { userId: USER, duration: '1h' })).text;
  assert.match(await run({ onEdit: (r) => banned({ ...r.bannedRights, untilDate: FOREVER }) }), /Warning: .*actual end: forever/u);
  assert.match(await run({ onEdit: (r) => banned({ untilDate: r.bannedRights.untilDate, sendPhotos: true }) }), /Warning: .*not denied: sendMessages/u);
  assert.match(await run({ onEdit: () => member }), /Warning: .*does not list/u);
  const unread = await run({ onRead: (s) => { if (s.reads === 2) throw new Error('synthetic read failure'); } });
  assert.match(unread, /Warning: .*could not be read back/u); assert.doesNotMatch(unread, /Still in the group/u);
  assert.match(await run({ participant: null, onEdit: (r) => banned({ ...r.bannedRights }, { left: true }) }), /Not in the group now/u);
  assert.match(await run({ participant: banned({ sendPlain: true, untilDate: FOREVER }) }), /Replaced an earlier restriction \(its end: forever\)/u);
});

test('unban lifts a restriction with one empty editBanned: no kick, the member stays', async () => {
  const { state, call } = fixture({ participant: banned({ sendMessages: true, untilDate: now() + DAY }) });
  assert.equal((await call('telegram-unban-user', { userId: USER })).text, `Unbanned ${USER} in ${CHAT}`);
  assert.equal(state.edits.length, 1);
  assert.deepEqual(deniedFlags(state.edits[0].bannedRights), []);
  assert.equal(state.edits[0].bannedRights.untilDate, 0);
  assert.equal(state.participant, member);
});

test('ban: unchanged without duration, timed with it', async () => {
  const plain = fixture();
  assert.equal((await plain.call('telegram-ban-user', { userId: USER })).text, `Banned ${USER} from ${CHAT}`);
  assert.equal(plain.state.edits.length, 1); assert.equal(plain.state.reads, 0);
  assert.equal(plain.state.edits[0].bannedRights.untilDate, 0);
  assert.deepEqual(deniedFlags(plain.state.edits[0].bannedRights), ['viewMessages']);
  const timed = fixture();
  const { text } = await timed.call('telegram-ban-user', { userId: USER, duration: '7d' });
  const { untilDate, viewMessages } = timed.state.edits[0].bannedRights;
  assert.equal(viewMessages, true); assert.ok(Math.abs(untilDate - now() - 7 * DAY) <= 2);
  assert.equal(text, `Banned ${USER} from ${CHAT} until ${new Date(untilDate * 1000).toISOString()} (UTC)`);
  const refused = fixture();
  assert.equal((await refused.call('telegram-ban-user', { userId: USER, duration: '10s' })).isError, true);
  assert.equal(refused.state.edits.length, 0);
});

test('member list tells restricted from banned', () => {
  const role = (p) => TelegramService.prototype.getParticipantRole(p);
  const untilDate = 1893456000;
  assert.equal(role(banned({ viewMessages: true, untilDate })), 'banned');
  assert.equal(role(banned({ sendMessages: true, untilDate })), 'restricted until 2030-01-01T00:00:00.000Z');
  assert.equal(role(banned({ sendMessages: true, untilDate: FOREVER })), 'restricted forever');
  assert.equal(role(banned({ sendMessages: true, untilDate: 0 }, { left: true })), 'restricted forever, left');
  assert.equal(role(member), 'member');
});
