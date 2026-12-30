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
const { CHAT_PERMISSION_PARTS, deniedPermissions, describeServiceEvent, isChatRefusal, mergeBannedRights } = await load('telegram-helpers.js');
const { registerChatTools } = await load('tools/chats.js');
const { registerMessageTools } = await load('tools/messages.js');
const { fromOwnerToolName, toOwnerToolName, explainOwnerError } = await load('ipc-protocol.js');
const { RateLimiter } = await load('rate-limiter.js');

const CHAT = '@synthetic_group';
const USER = '@synthetic_user';
const common = { title: 'Synthetic', photo: new Api.ChatPhotoEmpty(), date: 1 };
const rights = (flags = {}) => new Api.ChatBannedRights({ untilDate: 0, ...flags });
const group = (id, extra) => new Api.Channel({ ...common, id, accessHash: 4n, megagroup: true, username: 'synthetic_group', defaultBannedRights: rights(), ...extra });
const user = (id, firstName, extra) => new Api.User({ id, accessHash: 3n, firstName, ...extra });
const target = user(7n, 'Synthetic', { username: 'synthetic_user' });
const member = new Api.ChannelParticipant({ userId: 7n, date: 1 });
const admin = new Api.ChannelParticipantAdmin({ userId: 7n, promotedBy: 1n, date: 1, adminRights: new Api.ChatAdminRights({ deleteMessages: true }) });
const creator = new Api.ChannelParticipantCreator({ userId: 7n, adminRights: new Api.ChatAdminRights({}) });
const banned = (flags, extra = {}) => new Api.ChannelParticipantBanned({ peer: new Api.PeerUser({ userId: 7n }), kickedBy: 1n, date: 1, bannedRights: rights(flags), ...extra });
const rpcError = (code, number = 400) => Object.assign(new Error(`${number}: ${code}`), { errorMessage: code, code: number });
const timeoutError = () => Object.assign(new Error('RPC timed out after 20000ms'), { name: 'TimeoutError' });
const WRITES = ['channels.EditBanned', 'channels.EditAdmin', 'channels.DeleteParticipantHistory', 'messages.DeleteParticipantReactions', 'messages.EditChatDefaultBannedRights'];

/** A synthetic client: `on` answers a request by its class name, everything asked is kept in `sent`. */
function fixture({ entity = group(9n), on = {}, dialogs = [], messages = [] } = {}) {
  const sent = [], history = [];
  const state = { sent, history, entity, lookups: 0 };
  const service = Object.create(TelegramService.prototype);
  Object.assign(service, { connected: true, entityCache: new Map(), rateLimiter: new RateLimiter({ maxRequestsPerSecond: 1000 }), ensureConnected: async () => true });
  const answers = {
    'channels.GetChannels': () => ({ chats: [state.entity] }),
    'messages.GetChats': () => ({ chats: [state.entity] }),
    'channels.GetParticipant': () => ({ participant: member, users: [target], chats: [] }),
    'messages.EditChatDefaultBannedRights': (r) => { state.entity = Object.assign(Object.create(Object.getPrototypeOf(state.entity)), state.entity, { defaultBannedRights: r.bannedRights }); return {}; },
    ...on
  };
  service.client = {
    getDialogs: async () => dialogs.map((e) => ({ entity: e, title: e.title })),
    getInputEntity: async (e) => utils.getInputPeer(e),
    async getEntity(id) {
      if (id === CHAT || id === '9') { state.lookups += 1; return state.entity; }
      if (id === USER || id === '7') return target;
      throw new Error(`Could not find the input entity for ${id}`);
    },
    async getMessages(peer, options) { history.push(options); return messages; },
    async invoke(request, _dc, options) {
      sent.push(request);
      if (WRITES.includes(request.className)) assert.deepEqual([options.floodSleepThreshold, options.maxRetryCount, options.timeout > 0 && options.timeout <= 20_000], [0, 0, true]);
      assert.ok(answers[request.className], `unexpected ${request.className}`);
      return answers[request.className](request, state, sent.filter((r) => r.className === request.className).length);
    }
  };
  const tools = new Map();
  const server = { registerTool: (name, config, handler) => tools.set(name, { config, handler }) };
  registerChatTools(server, service); registerMessageTools(server, service);
  const call = async (name, args = {}, extra = {}) => {
    const { config, handler } = tools.get(name);
    const result = await handler(z.object(config.inputSchema).parse({ chatId: CHAT, ...args }), extra);
    return { text: result.content[0].text, isError: result.isError === true };
  };
  const writes = () => sent.filter((r) => WRITES.includes(r.className));
  return { state, sent, history, service, tools, call, writes };
}
/** Real TL serialization of what would be sent; no connection is made. */
async function serialize(request) {
  await request.resolve(new TelegramClient(new StringSession(''), 1, '0'.repeat(32), {}), utils);
  assert.ok(request.getBytes().length > 0);
}
const page = (all) => (r) => {
  const rows = all.slice(r.offset, r.offset + Math.min(200, r.limit));
  return new Api.channels.ChannelParticipants({ count: all.length, participants: rows, chats: [], users: rows.map((p) => user(p.userId, `Name ${p.userId}`)) });
};
const people = (n) => Array.from({ length: n }, (_, i) => new Api.ChannelParticipant({ userId: BigInt(i + 1), date: 1 }));

test('members: the short call sends the same request and answers byte for byte as before', async () => {
  const f = fixture({ on: { 'channels.GetParticipants': page([...people(2), creator]) } });
  const { text } = await f.call('telegram-get-chat-members', { limit: 200 });
  assert.equal(text, 'Name 1 (1)\nName 2 (2)\nName 7 (7) [creator]');
  assert.equal(f.sent.length, 1); assert.equal(f.sent[0].filter.className, 'ChannelParticipantsRecent');
  assert.deepEqual([f.sent[0].offset, f.sent[0].limit], [0, 200]);
});

test('members: paging walks through all 1120 without gaps, in the same line format', async () => {
  const f = fixture({ on: { 'channels.GetParticipants': page(people(1120)) } });
  const ids = [];
  let offset = 0;
  for (let calls = 0; offset !== undefined; calls += 1) {
    assert.ok(calls < 10);
    const { text } = await f.call('telegram-get-chat-members', { limit: 300, offset });
    const [lines, footer] = text.split('\n\n');
    ids.push(...lines.split('\n').map((line) => Number(line.match(/^Name \d+ \((\d+)\)$/u)[1])));
    assert.match(footer, /^Total: 1120\. Shown: \d+-\d+\. /u);
    // A line parser that takes "(digits)" at the end of a line must not see a member in the footer.
    assert.doesNotMatch(footer, /\(\d+\)(?: \[[^\]]+\])?\s*$/u);
    offset = footer.match(/Next page: offset=(\d+)/u)?.[1]; offset = offset && Number(offset);
  }
  assert.deepEqual(ids, people(1120).map((p) => Number(p.userId)));
  assert.equal(f.sent[0].filter.className, 'ChannelParticipantsSearch'); assert.equal(f.sent[0].filter.q, '');
  await serialize(f.sent[0]);
  assert.match((await f.call('telegram-get-chat-members', { limit: 5000, offset: 0 })).text, /Shown: 1-1000\. Next page: offset=1000$/u);
});

test('members: filters use the right TL lists, short lists are searched here', async () => {
  const kinds = { admins: 'ChannelParticipantsAdmins', bots: 'ChannelParticipantsBots', restricted: 'ChannelParticipantsBanned', banned: 'ChannelParticipantsKicked' };
  for (const [filter, name] of Object.entries(kinds)) {
    const f = fixture({ on: { 'channels.GetParticipants': page([]) } });
    assert.equal((await f.call('telegram-get-chat-members', { filter })).text, 'No members found\n\nTotal: 0. Shown: none. End of the list');
    assert.equal(f.sent[0].filter.className, name); await serialize(f.sent[0]);
  }
  const named = fixture({ on: { 'channels.GetParticipants': page([]) } });
  await named.call('telegram-get-chat-members', { search: ' Ann ', filter: 'banned' });
  assert.equal(named.sent[0].filter.q, 'Ann');
  const admins = fixture({ on: { 'channels.GetParticipants': page(people(30)) } });
  assert.equal((await admins.call('telegram-get-chat-members', { search: 'name 2', filter: 'admins', limit: 3 })).text,
    'Name 2 (2)\nName 20 (20)\nName 21 (21)\n\nTotal: 11. Shown: 1-3. Next page: offset=3');
  // A banned channel has no user ID: it is shown with its title, not as "Unknown (0)".
  const channel = new Api.ChannelParticipantBanned({ peer: new Api.PeerChannel({ channelId: 55n }), kickedBy: 1n, date: 1, bannedRights: rights({ viewMessages: true }) });
  const list = fixture({ on: { 'channels.GetParticipants': (r) => ({ count: 2, users: [target], chats: [group(55n, { title: 'Spam', username: undefined })], participants: r.offset ? [] : [channel, banned({ sendMessages: true, untilDate: 1893456000 })] }) } });
  assert.match((await list.call('telegram-get-chat-members', { filter: 'banned' })).text, /^Spam \(-10055\) \[banned\]\nSynthetic \(@synthetic_user\) \(7\) \[restricted until 2030-01-01T00:00:00\.000Z\]\n/u);
});

test('members: a stop in the middle keeps what was read and says where to go on', async () => {
  const all = page(people(1120));
  const flood = fixture({ on: { 'channels.GetParticipants': (r, _s, n) => { if (n === 2) throw rpcError('FLOOD_WAIT_300', 420); return all(r); } } });
  assert.match((await flood.call('telegram-get-chat-members', { offset: 0, limit: 600 })).text, /Shown: 1-200\. Stopped early: FLOOD_WAIT_300\. Next page: offset=200$/u);
  const capped = fixture({ on: { 'channels.GetParticipants': (r) => r.offset >= 200 ? { count: 1120, participants: [], users: [], chats: [] } : all(r) } });
  assert.match((await capped.call('telegram-get-chat-members', { offset: 0, limit: 600 })).text, /Telegram gives no more of this list/u);
  const refused = fixture({ on: { 'channels.GetParticipants': () => { throw rpcError('CHAT_ADMIN_REQUIRED'); } } });
  assert.equal((await refused.call('telegram-get-chat-members', { filter: 'banned' })).isError, true);
});

test('members and check: a basic group shows roles and has no banned list', async () => {
  const basic = new Api.Chat({ ...common, id: 9n, participantsCount: 2, version: 1 });
  const on = { 'messages.GetFullChat': () => ({ users: [target, user(8n, 'Bot', { bot: true })], chats: [], fullChat: { participants: { participants: [
    new Api.ChatParticipantAdmin({ userId: 7n, inviterId: 8n, date: 1 }), new Api.ChatParticipant({ userId: 8n, inviterId: 7n, date: 1 })] } } }) };
  const f = fixture({ entity: basic, on });
  assert.match((await f.call('telegram-get-chat-members', { offset: 0 })).text, /^Synthetic \(@synthetic_user\) \(7\) \[admin\]\nBot \(8\)\n\nTotal: 2\./u);
  assert.match((await f.call('telegram-get-chat-members', { filter: 'bots' })).text, /^Bot \(8\)\n\nTotal: 1\./u);
  assert.match((await f.call('telegram-get-chat-members', { filter: 'banned' })).text, /only supergroups/u);
  assert.match((await f.call('telegram-check-member', { userId: USER })).text, /In the group: yes\nRole: admin\n.*Invited by: Bot \(8\)/su);
});

test('check-member: role, limits, their end and who set them; nothing is written', async () => {
  const boss = user(1n, 'Boss', { username: 'boss' });
  const run = async (participant) => {
    const f = fixture({ on: { 'channels.GetParticipant': () => { if (!participant) throw rpcError('USER_NOT_PARTICIPANT'); return { participant, users: [target, boss], chats: [] }; } } });
    const { text, isError } = await f.call('telegram-check-member', { userId: USER });
    assert.equal(isError, false, text); assert.equal(f.writes().length, 0);
    return text;
  };
  const head = 'User: Synthetic (@synthetic_user) (7)\nChat: Synthetic (9)\n';
  assert.equal(await run(member), `${head}In the group: yes\nRole: member\nJoined: 1970-01-01T00:00:01.000Z`);
  assert.equal(await run(undefined), `${head}In the group: no\nRole: not a member`);
  assert.equal(await run(banned({ sendMedia: true, untilDate: 1893456000 })), `${head}In the group: yes\nRole: restricted until 2030-01-01T00:00:00.000Z\nJoined: 1970-01-01T00:00:01.000Z\n`
    + 'Denied: sendPhotos, sendVideos, sendRoundvideos, sendAudios, sendVoices, sendDocs\nUntil: 2030-01-01T00:00:00.000Z (UTC)\nLimited by: Boss (@boss) (1)');
  assert.match(await run(banned({ viewMessages: true })), /In the group: no\nRole: banned\n.*Until: forever\nLimited by: Boss/su);
  assert.match(await run(admin), /Role: admin\n.*Admin rights: deleteMessages\nPromoted by: Boss/su);
});

test('a person is never guessed: a bare word is refused before any lookup', async () => {
  for (const [name, args] of [['telegram-check-member', {}], ['telegram-delete-user-messages', { confirm: true }]]) {
    for (const userId of ['Synthetic', 'synthetic_user', '', '-7', 'https://example.com/x']) {
      const f = fixture();
      const { text, isError } = await f.call(name, { ...args, userId });
      assert.equal(isError, true); assert.match(text, /not a user ID or @username.*telegram-get-chat-members/u); assert.equal(f.writes().length, 0);
    }
  }
  const f = fixture();
  assert.match((await f.call('telegram-delete-user-messages', { userId: USER, chatId: 'Synth', confirm: true })).text, /No chat is titled exactly/u);
  assert.equal(f.sent.length, 0);
});

test('merge: the old merge left the group closed after sendMessages=true; now text really opens', () => {
  const all = Object.fromEntries(CHAT_PERMISSION_PARTS.map((flag) => [flag, true]));
  const closed = { sendMessages: true, sendMedia: true, ...all };
  const opened = mergeBannedRights(closed, { sendMessages: true });
  assert.equal(opened.sendMessages, false); assert.equal(opened.sendPlain, false);
  // Nothing beyond the request opens.
  assert.deepEqual(deniedPermissions(opened), CHAT_PERMISSION_PARTS.filter((flag) => flag !== 'sendPlain'));
  const media = mergeBannedRights({ sendMedia: true, sendPhotos: true, sendVoices: true }, { sendMedia: true });
  assert.deepEqual(deniedPermissions(media), []);
  // Close and open again: what was denied separately stays denied.
  const night = mergeBannedRights({ sendPhotos: true }, { sendMessages: false });
  assert.equal(deniedPermissions(night).includes('sendPlain'), true);
  assert.deepEqual(deniedPermissions(mergeBannedRights(night, { sendMessages: true })), ['sendPhotos']);
});

test('merge: opening one kind under a wide ban opens only that kind', () => {
  const parts = CHAT_PERMISSION_PARTS;
  const photos = mergeBannedRights({ sendMessages: true }, { sendPhotos: true });
  assert.equal(photos.sendMessages, false); assert.equal(photos.sendMedia, false);
  assert.deepEqual(parts.filter((p) => /^(send|embed)/u.test(p) && p !== 'sendReactions' && !deniedPermissions(photos).includes(p)), ['sendPhotos']);
  const media = mergeBannedRights({ sendMedia: true }, { sendVoices: true });
  assert.deepEqual(deniedPermissions(media), ['sendPhotos', 'sendVideos', 'sendRoundvideos', 'sendAudios', 'sendDocs']);
  const mixed = mergeBannedRights({ sendMessages: true }, { sendMedia: true, sendVoices: false });
  assert.deepEqual(['sendPlain', 'sendPhotos', 'sendVoices'].map((f) => deniedPermissions(mixed).includes(f)), [true, false, true]);
  const links = mergeBannedRights({ sendMessages: true }, { embedLinks: true });
  assert.equal(links.sendMessages, true, 'link previews alone do not lift the ban on messages');
  // Rights that the old merge silently cleared, and those that have no parameter.
  const kept = mergeBannedRights({ sendReactions: true, editRank: true, manageLinkedPeers: true }, { pinMessages: false });
  assert.deepEqual(deniedPermissions(kept), ['sendReactions', 'pinMessages', 'editRank', 'manageLinkedPeers']);
  const schema = Object.keys(rights());
  for (const flag of parts) assert.ok(schema.includes(flag), flag);
});

test('permissions: shows before and now, serializes, verified by a fresh read', async () => {
  const f = fixture({ entity: group(9n, { defaultBannedRights: rights({ sendMessages: true, sendPlain: true, sendPhotos: true, sendReactions: true }) }) });
  const { text, isError } = await f.call('telegram-set-chat-permissions', { sendMessages: true });
  assert.equal(isError, false, text);
  assert.equal(text, ['Updated default permissions for @synthetic_group: sendMessages=allow', 'Chat: Synthetic (9)', 'Denied before: all messages and media, sendReactions',
    'Denied now: sendPhotos, sendReactions', 'sendMessages=true opens text only; the kinds listed above are opened by their own names'].join('\n'));
  assert.equal(f.writes().length, 1); await serialize(f.writes()[0]);
  const again = await f.call('telegram-set-chat-permissions', { sendMessages: true });
  assert.match(again.text, /^No permission changes for @synthetic_group: already so/u); assert.equal(f.writes().length, 1);
  assert.match((await f.call('telegram-set-chat-permissions')).text, /^No permission changes for @synthetic_group\nChat: Synthetic \(9\)\nDenied now: sendPhotos, sendReactions$/u);
  const get = await f.call('telegram-get-chat-permissions');
  assert.match(get.text, /^Chat: Synthetic \(9\)\nAllowed: sendPlain, .*\nDenied: sendPhotos, sendReactions$/u); assert.equal(f.writes().length, 1);
});

test('permissions: a failed read-back is a warning, an unknown state is never written over', async () => {
  const unread = fixture({ on: { 'channels.GetChannels': (_r, s, n) => { if (n > 1) throw timeoutError(); return { chats: [s.entity] }; } } });
  const { text, isError } = await unread.call('telegram-set-chat-permissions', { sendPhotos: false });
  assert.equal(isError, false); assert.match(text, /Denied now: unknown\nWarning: .*could not be read back/u);
  const blind = fixture({ entity: group(9n, { defaultBannedRights: undefined }) });
  const refused = await blind.call('telegram-set-chat-permissions', { sendPhotos: false });
  assert.equal(refused.isError, true); assert.match(refused.text, /did not report default permissions.*Nothing was changed/u); assert.equal(blind.writes().length, 0);
  const other = fixture({ on: { 'messages.EditChatDefaultBannedRights': () => ({}) } });
  assert.match((await other.call('telegram-set-chat-permissions', { sendPhotos: false })).text, /Warning: Telegram stored something else/u);
  // A lost answer: the state is looked up before the write is repeated.
  const lost = fixture({ on: { 'messages.EditChatDefaultBannedRights': (r, s) => { s.entity = group(9n, { defaultBannedRights: r.bannedRights }); throw timeoutError(); } } });
  assert.equal((await lost.call('telegram-set-chat-permissions', { sendPhotos: false })).isError, false); assert.equal(lost.writes().length, 1);
  const flood = fixture({ on: { 'messages.EditChatDefaultBannedRights': () => { throw rpcError('FLOOD_WAIT_120', 420); } } });
  assert.match((await flood.call('telegram-set-chat-permissions', { sendPhotos: false })).text, /Nothing was changed.*FLOOD_WAIT_120/u);
  const late = fixture();
  assert.match((await late.call('telegram-set-chat-permissions', { sendPhotos: false }, { deadline: Date.now() + 5_000 })).text, /Not enough time left/u); assert.equal(late.writes().length, 0);
});

const erase = (portions) => ({
  'messages.Search': () => ({ count: 42, messages: [] }),
  'channels.DeleteParticipantHistory': (_r, _s, n) => { const p = portions[n - 1]; if (p instanceof Error) throw p; return new Api.messages.AffectedHistory({ pts: 1, ptsCount: p[0], offset: p[1] }); }
});

test('delete: without confirm nothing is written, whatever else is passed', async () => {
  for (const args of [{}, { confirm: false }, { reactions: true }]) {
    const f = fixture({ on: erase([]) });
    const { text, isError } = await f.call('telegram-delete-user-messages', { userId: USER, ...args });
    assert.equal(isError, false, text); assert.equal(f.writes().length, 0);
    assert.match(text, /^PREVIEW: nothing was deleted\nUser: Synthetic \(@synthetic_user\) \(7\)\nChat: Synthetic \(9\)\nMessages found: 42\n/u);
    assert.equal(/Reactions/u.test(text), args.reactions === true);
    await serialize(f.sent.find((r) => r.className === 'messages.Search'));
  }
  // The owner runs the handler without the schema: only the boolean itself confirms.
  const { tools, writes } = fixture({ on: erase([]) });
  for (const confirm of ['true', 1, 'yes']) await tools.get('telegram-delete-user-messages').handler({ chatId: CHAT, userId: USER, confirm }, {});
  assert.equal(writes().length, 0);
  const uncounted = fixture({ on: { 'messages.Search': () => { throw timeoutError(); } } });
  assert.match((await uncounted.call('telegram-delete-user-messages', { userId: USER })).text, /could not be counted \(RPC timed out/u);
});

test('delete: works in portions, reactions only when asked for', async () => {
  const f = fixture({ on: { ...erase([[100, 5], [20, 0]]), 'messages.Search': () => ({ count: 0, messages: [] }) } });
  const { text } = await f.call('telegram-delete-user-messages', { userId: '7', confirm: true });
  assert.equal(text, 'Deleted messages: 120\nUser: Synthetic (@synthetic_user) (7)\nChat: Synthetic (9)\nStill found: 0');
  assert.deepEqual(f.writes().map((r) => r.className), ['channels.DeleteParticipantHistory', 'channels.DeleteParticipantHistory']);
  await serialize(f.writes()[0]); assert.equal(f.writes()[0].participant.className, 'InputPeerUser');
  const both = fixture({ on: { ...erase([[3, 0]]), 'messages.DeleteParticipantReactions': () => true } });
  assert.match((await both.call('telegram-delete-user-messages', { userId: USER, confirm: true, reactions: true })).text, /Reactions: deleted\nWarning: some messages are still found/u);
  await serialize(both.writes()[1]);
  const half = fixture({ on: { ...erase([[3, 0]]), 'messages.DeleteParticipantReactions': () => { throw rpcError('PEER_ID_INVALID'); } } });
  const partly = await half.call('telegram-delete-user-messages', { userId: USER, confirm: true, reactions: true });
  assert.equal(partly.isError, false); assert.match(partly.text, /^Deleted messages: 3\n.*Warning: the messages are deleted, but the reactions are not/su);
  const unread = fixture({ on: { ...erase([[3, 0]]), 'messages.Search': () => { throw timeoutError(); } } });
  const done = await unread.call('telegram-delete-user-messages', { userId: USER, confirm: true });
  assert.equal(done.isError, false); assert.match(done.text, /^Deleted messages: 3\n.*Still found: could not be counted/su);
});

test('delete: admins and the creator are refused, also when promoted between portions', async () => {
  for (const participant of [admin, creator]) for (const confirm of [false, true]) {
    const f = fixture({ on: { ...erase([]), 'channels.GetParticipant': () => ({ participant, users: [] }) } });
    const { text, isError } = await f.call('telegram-delete-user-messages', { userId: USER, confirm });
    assert.equal(isError, true); assert.match(text, /admin or the creator.*Nothing was changed/u); assert.equal(f.writes().length, 0);
  }
  const raced = fixture({ on: { ...erase([[100, 5], [1, 0]]), 'channels.GetParticipant': (_r, _s, n) => ({ participant: n > 1 ? admin : member, users: [] }) } });
  const { text, isError } = await raced.call('telegram-delete-user-messages', { userId: USER, confirm: true });
  assert.equal(isError, true); assert.match(text, /Not finished: .*already deleted 100 message.*admin or the creator/u);
  assert.doesNotMatch(text, /Nothing was changed/u); assert.equal(raced.writes().length, 1);
  // Not knowing who the target is means no deletion.
  const unknown = fixture({ on: { ...erase([[1, 0]]), 'channels.GetParticipant': () => { throw rpcError('CHANNEL_PRIVATE'); } } });
  assert.equal((await unknown.call('telegram-delete-user-messages', { userId: USER, confirm: true })).isError, true); assert.equal(unknown.writes().length, 0);
  for (const entity of [new Api.Chat({ ...common, id: 9n, participantsCount: 1, version: 1 }), group(9n, { megagroup: false, broadcast: true })]) {
    const f = fixture({ entity });
    assert.match((await f.call('telegram-delete-user-messages', { userId: USER, confirm: true })).text, /only in supergroups/u); assert.equal(f.writes().length, 0);
  }
  // Someone who has left is not an admin: their messages can be deleted.
  const left = fixture({ on: { ...erase([[2, 0]]), 'channels.GetParticipant': () => { throw rpcError('USER_NOT_PARTICIPANT'); } } });
  assert.match((await left.call('telegram-delete-user-messages', { userId: USER, confirm: true })).text, /^Deleted messages: 2/u);
});

test('delete: refusals are exact, a lost answer is called unknown', async () => {
  const run = async (portions, extra) => fixture({ on: erase(portions) }).call('telegram-delete-user-messages', { userId: USER, confirm: true }, extra);
  assert.match((await run([rpcError('CHAT_ADMIN_REQUIRED')])).text, /not an admin with the right to delete messages.*Nothing was changed.*CHAT_ADMIN_REQUIRED/u);
  const flood = await run([rpcError('FLOOD_WAIT_120', 420)]);
  assert.match(flood.text, /Nothing was changed.*FLOOD_WAIT_120/u); assert.doesNotMatch(flood.text, /may or may not/u);
  const dead = await run([timeoutError(), timeoutError(), timeoutError(), timeoutError()]);
  assert.equal(dead.isError, true); assert.match(dead.text, /may or may not have been applied.*Check the chat history/u);
  assert.match((await run([timeoutError(), [0, 0]])).text, /^Deleted messages: at least 0 \(one answer from Telegram was lost/u);
  assert.match((await run([[1, 0]], { deadline: Date.now() + 5_000 })).text, /Not enough time left/u);
});

test('search: author, topic and pins reach the request; the old call is unchanged', async () => {
  const messages = Object.assign([new Api.Message({ id: 5, peerId: new Api.PeerChannel({ channelId: 9n }), date: 1, message: 'text' })], { total: 12 });
  const f = fixture({ messages });
  const old = await f.call('telegram-search-messages', { query: 'q', limit: 1, maxDate: 100 });
  assert.deepEqual(f.history[0], { search: 'q', limit: 1, offsetDate: 100 }); assert.match(old.text, /^\[#5\] \[1970-01-01T00:00:01\.000Z\] \w+: text$/u);
  const by = await f.call('telegram-search-messages', { fromUser: USER, topicId: 3, pinned: true, offsetId: 50, limit: 1 });
  const { fromUser, filter, ...rest } = f.history[1];
  assert.equal(fromUser, target); assert.equal(filter.className, 'InputMessagesFilterPinned');
  assert.deepEqual(rest, { search: undefined, limit: 1, topMsgId: 3, offsetId: 50 });
  assert.match(by.text, /text\n\nFound in total: 12\. Next page: offsetId=5$/u);
  await f.call('telegram-search-messages', { fromUser: 'me' }); assert.equal(f.history[2].fromUser, 'me');
  assert.match((await f.call('telegram-search-messages')).text, /Nothing to search for/u);
  assert.match((await f.call('telegram-search-messages', { fromUser: 'Somebody' })).text, /not a user ID/u); assert.equal(f.history.length, 3);
});

test('search: teleproto turns the options into one messages.Search with all conditions', async () => {
  const client = new TelegramClient(new StringSession(''), 1, '0'.repeat(32), {});
  const sent = [];
  client.invoke = async (request) => { sent.push(request); return new Api.messages.ChannelMessages({ pts: 1, count: 0, messages: [], topics: [], chats: [], users: [] }); };
  await client.getMessages(group(9n), { search: undefined, limit: 5, fromUser: target, topMsgId: 3, filter: new Api.InputMessagesFilterPinned(), offsetId: 50 });
  assert.equal(sent.length, 1);
  const [r] = sent;
  assert.deepEqual([r.className, r.q, r.topMsgId, r.offsetId, r.filter.className, r.fromId.className, String(r.fromId.userId)], ['messages.Search', '', 3, 50, 'InputMessagesFilterPinned', 'InputPeerUser', '7']);
});

test('service events are named; text and the fields of ordinary messages stay as they were', async () => {
  const peerId = new Api.PeerChannel({ channelId: 9n });
  const service = (action, extra) => new Api.MessageService({ id: 5, peerId, date: 1, fromId: new Api.PeerUser({ userId: 7n }), action, ...extra });
  const cases = [
    [service(new Api.MessageActionChatAddUser({ users: [7n] })), 'joined'],
    [service(new Api.MessageActionChatAddUser({ users: [8n] })), 'added 8'],
    [service(new Api.MessageActionChatJoinedByLink({ inviterId: 1n })), 'joined by link'],
    [service(new Api.MessageActionChatJoinedByRequest()), 'joined by request'],
    [service(new Api.MessageActionChatDeleteUser({ userId: 7n })), 'left'],
    [service(new Api.MessageActionChatDeleteUser({ userId: 8n })), 'removed 8'],
    [service(new Api.MessageActionPinMessage(), { replyTo: new Api.MessageReplyHeader({ replyToMsgId: 3 }) }), 'pinned #3'],
    [service(new Api.MessageActionTopicCreate({ title: 'A [b]\nc', iconColor: 1 })), 'topic created "A  b c"'],
    [service(new Api.MessageActionScreenshotTaken()), 'screenshot taken']
  ];
  for (const [message, label] of cases) {
    const f = fixture({ messages: [message] });
    f.service.resolveSenderName = async () => 'Synthetic';
    assert.equal((await f.call('telegram-read-messages')).text, `[#5] [1970-01-01T00:00:01.000Z] Synthetic: [event: ${label}]`);
    const [raw] = JSON.parse((await f.call('telegram-read-messages', { raw: true })).text);
    assert.equal(raw.text, ''); assert.equal(typeof raw.event.type, 'string');
  }
  const named = cases[1][0]; named._entities = new Map([['8', user(8n, 'Guest')]]);
  const f = fixture({ messages: [named] });
  f.service.resolveSenderName = async () => 'Synthetic';
  assert.match((await f.call('telegram-read-messages')).text, /\[event: added Guest \(8\)\]$/u);
  const plain = new Api.Message({ id: 6, peerId, date: 1, message: 'hi' });
  assert.equal(describeServiceEvent(plain), undefined);
  const g = fixture({ messages: [plain] });
  assert.equal('event' in JSON.parse((await g.call('telegram-read-messages', { raw: true })).text)[0], false);
});

test('a remembered group is forgotten on a definite refusal, not on a flood wait or a timeout', async () => {
  for (const [error, isRefusal] of [[rpcError('CHANNEL_PRIVATE'), true], [rpcError('CHANNEL_PRIVATE', 406), true], [rpcError('CHANNEL_INVALID'), true], [rpcError('FLOOD_WAIT_30', 420), false],
    [Object.assign(new Error('A wait of 30 seconds is required'), { errorMessage: 'FLOOD', seconds: 30, code: 420 }), false], [timeoutError(), false], [rpcError('AUTH_KEY_UNREGISTERED', 401), false], [rpcError('RPC_CALL_FAIL', 500), false]]) {
    assert.equal(isChatRefusal(error), isRefusal, error.message);
    let failing = false;
    const f = fixture({ on: { 'channels.GetChannels': (_r, s) => { if (failing) throw error; return { chats: [s.entity] }; } } });
    await f.service.resolveChatExact(CHAT);
    failing = true;
    if (!isRefusal) {
      await assert.rejects(f.service.resolveChatExact(CHAT), /Could not verify.*Nothing was changed/u);
      assert.equal(f.state.lookups, 1); assert.equal(f.service.exactChats.size, 1);
      continue;
    }
    // The username now belongs to another group: found at once, not in an hour.
    f.state.entity = group(10n);
    assert.equal((await f.service.resolveChatExact(CHAT)).id, 10n); assert.equal(f.state.lookups, 2);
  }
});

test('IPC: an owner of any earlier version refuses the new parameters instead of dropping them', () => {
  const added = { 'telegram-get-chat-members': { offset: 0 }, 'telegram-search-messages': { fromUser: USER }, 'telegram-set-chat-permissions': { sendPhotos: false } };
  for (const [tool, args] of Object.entries(added)) {
    assert.equal(toOwnerToolName(tool, { chatId: CHAT, limit: 5, query: 'q', sendMessages: true }), tool);
    const wire = toOwnerToolName(tool, { chatId: CHAT, ...args });
    assert.equal(wire, `${tool}#m34`); assert.equal(fromOwnerToolName(wire), tool); assert.equal(fromOwnerToolName(`${tool}#m33`), `${tool}#m33`);
    // The M33 owner knows only its own suffix and its own two tools, so the name stays unknown to it.
    const m33 = (name) => { const bare = name.endsWith('#m33') ? name.slice(0, -4) : name; return ['telegram-ban-user', 'telegram-set-admin'].includes(bare) ? bare : name; };
    assert.equal(m33(wire), wire);
    const text = explainOwnerError(tool, `Unknown tool: ${wire}`);
    assert.match(text, /older than this client.*Nothing was changed/u); assert.ok(text.includes(Object.keys(args)[0])); assert.doesNotMatch(text, /#m34/u);
  }
  assert.equal(toOwnerToolName('telegram-ban-user', { duration: '1h' }), 'telegram-ban-user#m33');
  assert.equal(fromOwnerToolName('telegram-set-admin#m33'), 'telegram-set-admin'); assert.equal(fromOwnerToolName('telegram-kick-user#m34'), 'telegram-kick-user#m34');
  // Every parameter that the old owner would drop is on the list.
  const { tools } = fixture();
  const before = { 'telegram-get-chat-members': ['chatId', 'limit'], 'telegram-search-messages': ['chatId', 'query', 'limit', 'minDate', 'maxDate'],
    'telegram-set-chat-permissions': ['chatId', 'sendMessages', 'sendMedia', 'sendStickers', 'sendGifs', 'sendPolls', 'sendInline', 'embedLinks', 'changeInfo', 'inviteUsers', 'pinMessages'] };
  for (const [tool, known] of Object.entries(before)) for (const name of Object.keys(tools.get(tool).config.inputSchema))
    assert.equal(toOwnerToolName(tool, { [name]: true }) !== tool, !known.includes(name), `${tool} ${name}`);
  for (const name of ['telegram-check-member', 'telegram-get-chat-permissions']) assert.equal(tools.get(name).config.annotations.readOnlyHint, true);
  assert.equal(tools.get('telegram-delete-user-messages').config.annotations.destructiveHint, true);
});
