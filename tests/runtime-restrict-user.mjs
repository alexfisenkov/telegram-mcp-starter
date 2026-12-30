import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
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

// The owner module cleans up its socket on exit: point it away from any real session directory.
const sandbox = mkdtempSync(join(tmpdir(), 'mcp-m33-'));
process.env.TELEGRAM_SESSION_PATH = join(sandbox, 'no-session');
process.on('exit', () => rmSync(sandbox, { recursive: true, force: true }));
const { handleClient } = await load('master.js');
const { IpcClient } = await load('client.js');
const { McpServer } = await import(pathToFileURL(requireFromPackage.resolve('@modelcontextprotocol/sdk/server/mcp.js')));

const CHAT = '@synthetic_group';
const USER = '@synthetic_user';
const DAY = 86400;
const FOREVER = 2147483647;
const common = { title: 'Synthetic', photo: new Api.ChatPhotoEmpty(), date: 1 };
const supergroup = new Api.Channel({ id: 9n, accessHash: 4n, megagroup: true, username: 'synthetic_group', ...common });
const CHAT_LINE = 'Chat: Synthetic (9)';
const timeoutError = () => Object.assign(new Error('RPC timed out after 20000ms'), { name: 'TimeoutError' });
const member = new Api.ChannelParticipant({ userId: 7n, date: 1 });
const banned = (rights, extra = {}) => new Api.ChannelParticipantBanned({
  peer: new Api.PeerUser({ userId: 7n }), kickedBy: 1n, date: 1, bannedRights: new Api.ChatBannedRights({ untilDate: 0, ...rights }), ...extra
});
const rpcError = (code) => Object.assign(new Error(`400: ${code}`), { errorMessage: code });
const now = () => Math.floor(Date.now() / 1000);

/** The fake server keeps one participant; editBanned replaces it the way Telegram does. */
function fixture({ entity = supergroup, participant = member, dialogs = [], onEdit, onRead } = {}) {
  const state = { participant, edits: [], reads: 0, options: [], lookups: 0, dialogReads: 0, reloads: 0, entity, live: undefined };
  const service = Object.create(TelegramService.prototype);
  service.connected = true;
  service.entityCache = new Map();
  service.rateLimiter = new RateLimiter({ maxRequestsPerSecond: 1000 });
  service.ensureConnected = async () => true;
  service.client = {
    async getDialogs() { state.dialogReads += 1; return dialogs.map((e) => ({ entity: e, title: e.title })); },
    async getEntity(id) {
      if (id === CHAT) { state.lookups += 1; return state.entity; }
      if (id !== USER) throw new Error(`Could not find the input entity for ${id}`);
      return new Api.User({ id: 7n, accessHash: 3n, firstName: 'Synthetic', username: 'synthetic_user' });
    },
    async invoke(request, _dcId, options) {
      state.options.push([request.className, options]);
      // The server's current view of a chat; `live` overrides what the test handed out earlier.
      if (request instanceof Api.channels.GetChannels) {
        state.reloads += 1;
        const chats = state.live ? state.live() : [state.entity, ...dialogs];
        return { chats: chats.filter((c) => String(c.id) === String(request.id[0].channelId)) };
      }
      if (request instanceof Api.channels.GetParticipant) {
        state.reads += 1;
        onRead?.(state);
        if (state.participant === null) throw rpcError('USER_NOT_PARTICIPANT');
        return { participant: state.participant };
      }
      assert.ok(request instanceof Api.channels.EditBanned);
      state.edits.push(request);
      const replaced = onEdit?.(request, state);
      const rights = request.bannedRights;
      const any = [...RESTRICT_FLAGS, 'viewMessages'].some((flag) => rights[flag]);
      state.participant = replaced ?? (any ? banned({ ...rights }) : member);
      return new Api.Updates({ updates: [], users: [], chats: [], date: 0, seq: 0 });
    }
  };
  const tools = new Map();
  registerChatTools({ registerTool: (name, config, handler) => tools.set(name, { config, handler }) }, service);
  const call = async (name, args, extra = {}) => {
    const { config, handler } = tools.get(name);
    const result = await handler(z.object(config.inputSchema).parse({ chatId: CHAT, ...args }), extra);
    return { text: result.content[0].text, isError: result.isError === true };
  };
  return { state, call, service, tools };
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
  const { state, call } = fixture({ onEdit: (_request, s) => {
    if (s.edits.length === 1) throw rpcError('FLOOD_WAIT_2');
  } });
  const { isError } = await call('telegram-restrict-user', { userId: USER, duration: '1m' });
  assert.equal(isError, false);
  for (const [name, options] of state.options) {
    assert.equal(options.floodSleepThreshold, 0, name);
    assert.ok(options.timeout > 0 && options.timeout <= 20000, name);
  }
  assert.ok(state.edits[1].bannedRights.untilDate - state.edits[0].bannedRights.untilDate >= 2);
});

test('a different or unreadable final state is a warning, never a false success', async () => {
  const run = async (options) => (await fixture(options).call('telegram-restrict-user', { userId: USER, duration: '1h' })).text;
  assert.match(await run({ onEdit: (r) => banned({ ...r.bannedRights, untilDate: FOREVER }) }), /written once more\nWarning: .*actual end: forever/u);
  assert.match(await run({ onEdit: (r) => banned({ untilDate: r.bannedRights.untilDate, sendPhotos: true }) }), /Warning: .*not denied: sendMessages/u);
  assert.match(await run({ onEdit: () => member }), /Warning: .*does not list/u);
  const unread = await run({ onRead: (s) => { if (s.reads === 2) throw rpcError('FLOOD_WAIT_60'); } });
  assert.match(unread, /Warning: .*could not be read back/u); assert.doesNotMatch(unread, /Still in the group/u);
  assert.match(await run({ participant: null, onEdit: (r) => banned({ ...r.bannedRights }, { left: true }) }), /Not in the group now/u);
  assert.match(await run({ participant: banned({ sendPlain: true, untilDate: FOREVER }) }), /Replaced an earlier restriction \(its end: forever\)/u);
});

test('unban lifts a restriction with one empty editBanned: no kick, the member stays', async () => {
  const { state, call } = fixture({ participant: banned({ sendMessages: true, untilDate: now() + DAY }) });
  assert.equal((await call('telegram-unban-user', { userId: USER })).text, `Unbanned ${USER} in ${CHAT}\n${CHAT_LINE}`);
  assert.equal(state.edits.length, 1);
  assert.deepEqual(deniedFlags(state.edits[0].bannedRights), []);
  assert.equal(state.edits[0].bannedRights.untilDate, 0);
  assert.equal(state.participant, member);
});

test('ban: unchanged without duration, timed with it', async () => {
  const plain = fixture();
  assert.equal((await plain.call('telegram-ban-user', { userId: USER })).text, `Banned ${USER} from ${CHAT}\n${CHAT_LINE}`);
  assert.equal(plain.state.edits.length, 1); assert.equal(plain.state.reads, 0);
  assert.equal(plain.state.edits[0].bannedRights.untilDate, 0);
  assert.deepEqual(deniedFlags(plain.state.edits[0].bannedRights), ['viewMessages']);
  const timed = fixture();
  const { text } = await timed.call('telegram-ban-user', { userId: USER, duration: '7d' });
  const { untilDate, viewMessages } = timed.state.edits[0].bannedRights;
  assert.equal(viewMessages, true); assert.ok(Math.abs(untilDate - now() - 7 * DAY) <= 2);
  assert.equal(text, `Banned ${USER} from ${CHAT} until ${new Date(untilDate * 1000).toISOString()} (UTC)\n${CHAT_LINE}`);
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

test('a member promoted or banned while the call was waiting is not touched', async () => {
  for (const changed of [new Api.ChannelParticipantAdmin({ userId: 7n, promotedBy: 1n, date: 1, adminRights: new Api.ChatAdminRights({}) }), banned({ viewMessages: true })]) {
    const { state, call } = fixture({ onEdit: (_r, s) => { s.participant = changed; throw rpcError('FLOOD_WAIT_1'); } });
    const { text, isError } = await call('telegram-restrict-user', { userId: USER, duration: '1h' });
    assert.equal(isError, true); assert.match(text, /admin or the creator|is banned/u);
    assert.equal(state.edits.length, 1, 'no second write');
  }
});

test('a term stored as permanent is written once more, not endlessly', async () => {
  for (const name of ['telegram-restrict-user', 'telegram-ban-user']) {
    const { state, call } = fixture({ onEdit: (r, s) => s.edits.length === 1 ? banned({ ...r.bannedRights, untilDate: FOREVER }) : undefined });
    const { text, isError } = await call(name, { userId: USER, duration: '1h' });
    assert.equal(isError, false, text); assert.equal(state.edits.length, 2);
    assert.match(text, /written once more/u); assert.doesNotMatch(text, /Warning/u);
    const stuck = fixture({ onEdit: (r) => banned({ ...r.bannedRights, untilDate: FOREVER }) });
    assert.match((await stuck.call(name, { userId: USER, duration: '1h' })).text, /Warning: .*actual end: forever/u);
    assert.equal(stuck.state.edits.length, 2);
  }
});

test('an unconfirmed write is looked up before it is repeated', async () => {
  for (const name of ['telegram-restrict-user', 'telegram-ban-user']) {
    const applied = fixture({ onEdit: (r, s) => { s.participant = banned({ ...r.bannedRights }); throw timeoutError(); } });
    const ok = await applied.call(name, { userId: USER, duration: '1h' });
    assert.equal(ok.isError, false, ok.text); assert.equal(applied.state.edits.length, 1); assert.doesNotMatch(ok.text, /Warning|Replaced/u);
    const lost = fixture({ onEdit: (_r, s) => { if (s.edits.length === 1) throw timeoutError(); } });
    assert.equal((await lost.call(name, { userId: USER, duration: '1h' })).isError, false); assert.equal(lost.state.edits.length, 2);
  }
  const dead = fixture({ onEdit: () => { throw timeoutError(); } });
  const { text, isError } = await dead.call('telegram-restrict-user', { userId: USER, duration: '1h' });
  assert.equal(isError, true); assert.match(text, /may or may not have been applied/u); assert.doesNotMatch(text, /Nothing was changed/u);
});

test('a flood wait longer than the call may last fails at once and honestly', async () => {
  const from = Date.now();
  const write = fixture({ onRead: (s) => { if (s.reads === 1) throw rpcError('FLOOD_WAIT_120'); } });
  const { text } = await write.call('telegram-restrict-user', { userId: USER, duration: '1h' });
  assert.match(text, /Nothing was changed.*FLOOD_WAIT_120/u); assert.equal(write.state.edits.length, 0);
  assert.ok(Date.now() - from < 2000);
});

test('Telegram may round the end by a few seconds', async () => {
  const shift = (d) => ({ onEdit: (r) => banned({ ...r.bannedRights, untilDate: r.bannedRights.untilDate + d }) });
  const near = fixture(shift(-3));
  const { text } = await near.call('telegram-restrict-user', { userId: USER, duration: '1h' });
  assert.match(text, /Verified/u); assert.ok(text.includes(new Date(near.state.participant.bannedRights.untilDate * 1000).toISOString()));
  assert.match((await fixture(shift(-60)).call('telegram-restrict-user', { userId: USER, duration: '1h' })).text, /Warning: .*actual end/u);
});

test('a timed ban never shortens a permanent one and shows what it replaces', async () => {
  for (const untilDate of [0, FOREVER]) {
    const { state, call } = fixture({ participant: banned({ viewMessages: true, untilDate }) });
    const { text, isError } = await call('telegram-ban-user', { userId: USER, duration: '7d' });
    assert.equal(isError, true); assert.match(text, /already banned forever.*telegram-unban-user.*Nothing was changed/u); assert.equal(state.edits.length, 0);
  }
  const end = now() + DAY;
  const timed = fixture({ participant: banned({ viewMessages: true, untilDate: end }) });
  assert.ok((await timed.call('telegram-ban-user', { userId: USER, duration: '7d' })).text.includes(`Replaced an earlier ban (its end: ${new Date(end * 1000).toISOString()})`));
  const admin = fixture({ participant: new Api.ChannelParticipantAdmin({ userId: 7n, promotedBy: 1n, date: 1, adminRights: new Api.ChatAdminRights({}) }) });
  assert.match((await admin.call('telegram-ban-user', { userId: USER, duration: '7d' })).text, /admin/u); assert.equal(admin.state.edits.length, 0);
});

test('member and admin changes never guess the chat by a part of its title', async () => {
  const group = (id, title, extra) => new Api.Channel({ ...common, id, accessHash: 4n, megagroup: true, title, ...extra });
  const team = group(100n, 'Synthetic team');
  const old = new Api.Chat({ ...common, id: 55n, title: 'Synthetic team', participantsCount: 1, version: 1, deactivated: true });
  const dialogs = [team, old, group(101n, 'Twin'), group(102n, 'twin'), group(103n, '777 club')];
  const ops = [['telegram-restrict-user', { duration: '1h' }], ['telegram-ban-user', {}], ['telegram-ban-user', { duration: '1h' }], ['telegram-unban-user', {}],
    ['telegram-kick-user', {}], ['telegram-set-admin', {}], ['telegram-set-admin', { rights: ['deleteMessages'] }], ['telegram-remove-admin', {}]];
  for (const [name, args] of ops) {
    for (const [chatId, pattern] of [['Synthetic', /exactly "Synthetic".*Similar:\n {2}Synthetic team \(-100100\)/su], ['Twin', /Several chats.*-100101.*-100102/su],
      ['777', /No single group/u], ['nothing', /No chat is titled/u], ['', /No chat is titled/u], [USER, /not a group or channel/u]]) {
      const f = fixture({ dialogs });
      const { text, isError } = await f.call(name, { userId: USER, ...args, chatId });
      assert.equal(isError, true, `${name} ${chatId}`); assert.match(text, pattern); assert.match(text, /Nothing was changed/u); assert.equal(f.state.options.length, 0);
    }
  }
  const { service } = fixture({ dialogs });
  for (const chatId of ['Synthetic team', ' synthetic TEAM ', '100', '-100100', 'https://t.me/c/100/7']) assert.equal(await service.resolveChatExact(chatId), team, chatId);
  assert.equal(await service.resolveChatExact(CHAT), supergroup);
});

test('IPC: an owner from before the update refuses new parameters instead of dropping them', async () => {
  const fail = (e) => { throw e; };
  const run = async (serve, use) => {
    const path = process.platform === 'win32' ? `\\\\.\\pipe\\mcp-m33-${process.pid}` : join(sandbox, 'daemon.sock');
    const server = createServer(serve);
    await new Promise((done) => server.listen(path, done));
    const ipc = new IpcClient();
    try { assert.equal(await ipc.connect(), true); await use(ipc); }
    finally { ipc.destroy(); await new Promise((done) => server.close(done)); }
  };
  // The old owner's dispatch: look the name up, let the handler pick only the arguments it knows.
  const writes = [];
  const oldTools = {
    'telegram-ban-user': async ({ chatId, userId }) => { writes.push(['ban', chatId, userId]); return 'Banned'; },
    'telegram-set-admin': async ({ chatId, userId, title }) => { writes.push(['admin', chatId, userId, title]); return 'Promoted'; }
  };
  const oldOwner = (socket) => socket.on('data', async (chunk) => {
    for (const line of chunk.toString().trim().split('\n')) {
      const { id, tool, args } = JSON.parse(line);
      const handler = oldTools[tool];
      socket.write(`${JSON.stringify({ type: 'tool_response', id, ...(handler ? { result: await handler(args) } : { error: `Unknown tool: ${tool}` }) })}\n`);
    }
  });
  await run(oldOwner, async (ipc) => {
    for (const [tool, extra, named] of [['telegram-ban-user', { duration: '1h' }, 'duration'], ['telegram-set-admin', { rights: ['deleteMessages'] }, 'rights'], ['telegram-restrict-user', { duration: '1h' }, 'telegram-restrict-user']])
      await ipc.call(tool, { chatId: CHAT, userId: USER, ...extra }).then(() => fail(new Error(tool)), (e) => { assert.match(e.message, /older than this client.*Nothing was changed\. Restart the session owner/u); assert.ok(e.message.includes(named)); assert.doesNotMatch(e.message, /#m33/u); });
    assert.deepEqual(writes, []);
    assert.equal(await ipc.call('telegram-ban-user', { chatId: CHAT, userId: USER }), 'Banned');
    assert.equal(writes.length, 1);
  });
  // The updated owner: the same calls arrive with their parameters, and the internal names are not tools.
  const f = fixture();
  const mcp = new McpServer({ name: 'synthetic', version: '1' });
  registerChatTools(mcp, f.service);
  assert.equal(Object.keys(mcp._registeredTools).some((name) => name.includes('#')), false);
  await run((socket) => handleClient(socket, mcp, f.service), async (ipc) => {
    // The client's own patience reaches the owner: a client that waits 5 s gets a refusal, not a late write.
    ipc.callTimeoutMs = 5_000;
    const late = await ipc.call('telegram-ban-user', { chatId: CHAT, userId: USER, duration: '1h' });
    assert.match(late.content[0].text, /Not enough time left/u); assert.equal(f.state.edits.length, 0);
    ipc.callTimeoutMs = 30_000;
    const result = await ipc.call('telegram-ban-user', { chatId: CHAT, userId: USER, duration: '1h' });
    assert.match(result.content[0].text, / until /u);
    assert.ok(f.state.edits[0].bannedRights.untilDate > now());
    await assert.rejects(ipc.call('telegram-kick-user#m33', {}), /older than this client/u);
  });
});

test('teleproto: a timed-out request is cancelled and never requeued after a reconnect', async () => {
  const { Session } = requireFromPackage('telegram/network/session/Session');
  const { RequestQueue } = requireFromPackage('telegram/network/session/RequestQueue');
  const { PendingRequests } = requireFromPackage('telegram/network/mtproto/PendingRequests');
  for (const options of [undefined, { timeout: 30, floodSleepThreshold: 0, maxRetryCount: 0 }]) {
    const client = new TelegramClient(new StringSession(''), 1, '0'.repeat(32), {});
    const sender = Object.assign(Object.create(Session.prototype), { queue: new RequestQueue(), pending: new PendingRequests(), status: 'connected' });
    client._sender = sender;
    client._connectedDeferred.resolve();
    const request = new Api.channels.EditBanned({ channel: new Api.InputChannel({ channelId: 9n, accessHash: 4n }), participant: new Api.InputPeerUser({ userId: 7n, accessHash: 3n }), bannedRights: new Api.ChatBannedRights({ untilDate: now() + 60, sendMessages: true }) });
    const call = client.invoke(request, undefined, options);
    call.catch(() => {});
    while (!sender.queue.requests.length) await new Promise((r) => setTimeout(r, 1));
    // Taken by the sending loop, then the link drops: the library puts the batch back.
    const batch = sender.queue.requests.splice(0);
    if (options) await assert.rejects(call, /RPC timed out/u);
    sender.queue.requeue(batch);
    assert.equal(sender.queue.requests.length, options ? 0 : 1, options ? 'cancelled' : 'without a timeout the stale request goes out again');
  }
});

test('the chat is remembered by ID and @username, dialogs for a minute, titles are always matched again', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const team = new Api.Channel({ ...common, id: 100n, accessHash: 4n, megagroup: true, title: 'Team' });
  const dialogs = [team];
  const { state, service } = fixture({ dialogs });
  for (let i = 0; i < 3; i += 1) assert.equal(await service.resolveChatExact(CHAT), supergroup);
  assert.equal(state.lookups, 1, 'contacts.ResolveUsername once');
  for (let i = 0; i < 3; i += 1) assert.equal(await service.resolveChatExact('-100100'), team);
  for (let i = 0; i < 3; i += 1) assert.equal(await service.resolveChatExact('Team'), team);
  assert.equal(state.dialogReads, 1);
  // A miss in the kept list is checked against a fresh one: a chat created a moment ago is found.
  const fresh = new Api.Channel({ ...common, id: 101n, accessHash: 4n, megagroup: true, title: 'Fresh' });
  dialogs.push(fresh);
  assert.equal(await service.resolveChatExact('Fresh'), fresh); assert.equal(state.dialogReads, 2);
  // Not weaker: a loose match remembered by the reading tools is not used, and a twin is noticed.
  service.entityCache.set('Tea', team);
  await assert.rejects(service.resolveChatExact('Tea'), /exactly "Tea"/u);
  dialogs.push(new Api.Channel({ ...common, id: 102n, accessHash: 4n, megagroup: true, title: 'Team' }));
  t.mock.timers.tick(61_000);
  await assert.rejects(service.resolveChatExact('Team'), /Several chats/u);
  t.mock.timers.tick(3_600_000);
  await service.resolveChatExact(CHAT); assert.equal(state.lookups, 2);
  service.forgetExactChats();
  await service.resolveChatExact(CHAT); assert.equal(state.lookups, 3, 'another session starts clean');
});

test('the time budget starts with the call: no write once the client is about to stop waiting', async () => {
  for (const name of ['telegram-restrict-user', 'telegram-ban-user']) {
    const late = fixture();
    const { text, isError } = await late.call(name, { userId: USER, duration: '1h' }, { deadline: Date.now() + 5_000 });
    assert.equal(isError, true); assert.match(text, /Not enough time left.*Nothing was changed/u); assert.equal(late.state.edits.length, 0);
    const inTime = fixture();
    assert.equal((await inTime.call(name, { userId: USER, duration: '1h' }, { deadline: Date.now() + 30_000 })).isError, false);
  }
  // A slow connection check is a part of the call too.
  const { state, call, service } = fixture();
  const realNow = Date.now;
  service.ensureConnected = async () => { Date.now = () => realNow() + 24_000; return true; };
  try { assert.match((await call('telegram-restrict-user', { userId: USER, duration: '1h' })).text, /Not enough time left/u); }
  finally { Date.now = realNow; }
  assert.equal(state.edits.length, 0);
});

test('FLOOD_WAIT on a write is a definite refusal, not an unconfirmed one', async () => {
  const long = fixture({ onEdit: () => { throw rpcError('FLOOD_WAIT_120'); } });
  const { text } = await long.call('telegram-restrict-user', { userId: USER, duration: '1h' });
  assert.match(text, /Nothing was changed.*FLOOD_WAIT_120/u); assert.doesNotMatch(text, /may or may not/u);
  // Another admin bans the user forever while we wait: the timed ban must not replace it.
  const raced = fixture({ onEdit: (_r, s) => { if (s.edits.length === 1) { s.participant = banned({ viewMessages: true }); throw rpcError('FLOOD_WAIT_1'); } } });
  const ban = await raced.call('telegram-ban-user', { userId: USER, duration: '1h' });
  assert.equal(ban.isError, true); assert.match(ban.text, /already banned forever.*Nothing was changed/u); assert.equal(raced.state.edits.length, 1);
});

test('a remembered name that moved to another group is looked up again before the write', async () => {
  const make = (id, title, extra) => new Api.Channel({ ...common, id, accessHash: 4n, megagroup: true, title, ...extra });
  for (const moved of [make(9n, 'Synthetic', {}), make(9n, 'Synthetic', { usernames: [new Api.Username({ username: 'synthetic_group' })] })]) {
    const { state, call } = fixture();
    await call('telegram-restrict-user', { userId: USER, duration: '1h' });
    const heir = make(10n, 'Heir', { username: 'synthetic_group' });
    state.entity = heir; state.live = () => [moved, heir];
    const { text } = await call('telegram-restrict-user', { userId: USER, duration: '1h' });
    assert.match(text, /Chat: Heir \(10\)/u); assert.equal(state.edits[1].channel.id, 10n); assert.equal(state.lookups, 2);
  }
  // Still the same group: no new username lookup, and the answer carries the fresh title.
  const same = fixture();
  await same.call('telegram-unban-user', { userId: USER });
  same.state.live = () => [make(9n, 'Renamed', { usernames: [new Api.Username({ username: 'Synthetic_Group', active: true })] })];
  assert.match((await same.call('telegram-unban-user', { userId: USER })).text, /Chat: Renamed \(9\)/u); assert.equal(same.state.lookups, 1);
  // The check itself failed: nothing is written.
  same.state.live = () => { throw rpcError('FLOOD_WAIT_30'); };
  const failed = await same.call('telegram-ban-user', { userId: USER });
  assert.equal(failed.isError, true); assert.match(failed.text, /Could not verify.*Nothing was changed.*FLOOD_WAIT_30/u); assert.equal(same.state.edits.length, 2);
});

test('a title from the kept list is compared with the current one before the write', async () => {
  const make = (id, title) => new Api.Channel({ ...common, id, accessHash: 4n, megagroup: true, title });
  const dialogs = [make(100n, 'Team')];
  const { state, call } = fixture({ dialogs });
  assert.match((await call('telegram-unban-user', { userId: USER, chatId: 'Team' })).text, /Chat: Team \(100\)/u);
  // The title went to another group: found again through a fresh list.
  dialogs.splice(0, 1, make(100n, 'Old team'), make(101n, 'Team'));
  assert.match((await call('telegram-unban-user', { userId: USER, chatId: 'Team' })).text, /Chat: Team \(101\)/u); assert.equal(state.edits[1].channel.id, 101n);
  // The list says one thing and the server another, twice: refused.
  state.live = () => [make(101n, 'Something else')];
  const { text, isError } = await call('telegram-ban-user', { userId: USER, chatId: 'Team' });
  assert.equal(isError, true); assert.match(text, /no longer matches.*Nothing was changed/u); assert.equal(state.edits.length, 2);
});

test('the client deadline covers the queue even with an hour-long IPC timeout, and only moderation reads it', async () => {
  const ipc = new IpcClient({ callTimeoutMs: 3_600_000 });
  let sent;
  ipc.socket = { write: (line) => { sent = JSON.parse(line); }, destroyed: false, destroy() {} };
  ipc.connected = true;
  const from = Date.now();
  const pending = ipc.call('telegram-ban-user', { duration: '1h' });
  ipc.destroy();
  await assert.rejects(pending, /destroyed/u);
  assert.ok(sent.deadline >= from + 55_000 && sent.deadline <= Date.now() + 55_000, String(sent.deadline - from));
  const tools = join(packageDir, 'dist/tools');
  const readers = readdirSync(tools).filter((name) => name.endsWith('.js') && /extra\??\.deadline/u.test(readFileSync(join(tools, name), 'utf8')));
  assert.deepEqual(readers, ['chats.js']);
  // Other tools run whatever the deadline says: the owner itself never enforces it.
  const f = fixture();
  assert.equal((await f.call('telegram-kick-user', { userId: USER }, { deadline: 1 })).isError, false);
  const asked = [];
  const fake = { _registeredTools: { 'telegram-download-media': { handler: async (_args, extra) => { asked.push(extra.deadline); return 'saved'; } } } };
  const written = [];
  const listeners = {};
  handleClient({ on: (event, fn) => { listeners[event] = fn; }, write: (line) => written.push(JSON.parse(line)), destroyed: false }, fake, f.service);
  listeners.data(Buffer.from(`${JSON.stringify({ type: 'tool', id: '1', tool: 'telegram-download-media', args: {}, deadline: 1 })}\n`));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(asked, [1]); assert.equal(written[0].result, 'saved');
});
