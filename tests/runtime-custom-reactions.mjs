import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Import only the installed, manifest-applied runtime. Never construct a live service or client.
const packageDir = resolve(process.env.TELEGRAM_MCP_RUNTIME_PACKAGE_DIR ?? 'node_modules/@overpod/mcp-telegram');
const requireFromPackage = createRequire(join(packageDir, 'package.json'));
const { Api } = requireFromPackage('telegram/tl/index.js');
const bigInt = requireFromPackage('big-integer');
const { TelegramService } = await import(pathToFileURL(join(packageDir, 'dist/telegram-client.js')));
const { registerReactionTools } = await import(pathToFileURL(join(packageDir, 'dist/tools/reactions.js')));
const CHAT = '@synthetic_fixture_chat';
const ID = '1234567890123456789';
const MAX_ID = '9223372036854775807';

const emo = (emoticon) => new Api.ReactionEmoji({ emoticon });
const custom = (id) => new Api.ReactionCustomEmoji({ documentId: bigInt(id) });
const bytes = (reaction) =>
  new Api.messages.SendReaction({ peer: new Api.InputPeerSelf(), msgId: 5, reaction }).getBytes().toString('hex');
const state = (...list) => new Api.MessageReactions({
  results: list.map(([reaction, chosenOrder]) => new Api.ReactionCount({ reaction, count: 1, chosenOrder }))
});

function fixture({ existing, updated } = {}) {
  const calls = { requests: [], total: 0 };
  const service = Object.create(TelegramService.prototype);
  service.connected = true;
  service.ensureConnected = async () => true;
  service.resolvePeer = async (chat) => { calls.total += 1; return chat; };
  service.client = {
    async getInputEntity() { calls.total += 1; return new Api.InputPeerSelf(); },
    async getMessages() { calls.total += 1; return [{ reactions: existing }]; },
    async invoke(request) {
      calls.total += 1; calls.requests.push(request);
      if (!updated) return {};
      return { updates: [new Api.UpdateMessageReactions({ peer: new Api.PeerUser({ userId: bigInt(1) }), msgId: 5, reactions: updated })] };
    }
  };
  const tools = new Map();
  registerReactionTools({ registerTool: (name, config, handler) => tools.set(name, handler) }, service);
  const run = async (name, args) => {
    const result = await tools.get(name)({ chatId: CHAT, messageId: 5, addToExisting: false, ...args });
    return { error: result.isError === true, text: result.content[0].text };
  };
  return { calls, run, react: (args) => run('telegram-send-reaction', args) };
}

test('custom, plain, mixed and removed reactions send the exact request', async () => {
  for (const [emoji, expected] of [
    [`custom:${ID}`, [custom(ID)]],
    [`custom:${MAX_ID}`, [custom(MAX_ID)]],
    ['🖤', [emo('🖤')]],
    [['👍', `custom:${ID}`, '🔥'], [emo('👍'), custom(ID), emo('🔥')]],
    [undefined, []]
  ]) {
    const f = fixture();
    const result = await f.react({ emoji });
    assert.equal(result.error, false, result.text);
    assert.equal(f.calls.requests.length, 1);
    assert.equal(f.calls.requests[0].getBytes().toString('hex'), bytes(expected));
  }
});

test('addToExisting keeps own plain and custom reactions', async () => {
  const f = fixture({ existing: state([emo('❤'), 0], [custom(MAX_ID), 1], [emo('👎'), undefined]) });
  await f.react({ emoji: `custom:${ID}`, addToExisting: true });
  assert.equal(f.calls.requests[0].getBytes().toString('hex'), bytes([emo('❤'), custom(MAX_ID), custom(ID)]));
});

test('the reply and telegram-get-reactions use the string that can be sent back', async () => {
  const current = state([custom(ID), 0], [emo('👍'), 1]);
  const f = fixture({ existing: current, updated: current });
  const sent = await f.react({ emoji: [`custom:${ID}`, '👍'] });
  assert.equal(sent.text, `Reacted custom:${ID} 👍 to message 5 in ${CHAT} | Reactions: custom:${ID}×1(me) 👍×1(me)`);
  const read = await f.run('telegram-get-reactions', {});
  assert.equal(read.text.split(' × ')[0], `custom:${ID}`);
});

test('an invalid custom id is refused before any client call', async () => {
  for (const bad of ['custom', 'custom:', 'custom5', 'custom:abc', 'custom:0', 'custom:-5', 'custom:1.5', 'custom: 5', ' custom:5',
    'Custom:5', 'custom:5\n', 'custom:9223372036854775808', 'custom:99999999999999999999']) {
    for (const emoji of [bad, ['👍', bad]]) {
      const f = fixture();
      const result = await f.react({ emoji, addToExisting: true });
      assert.equal(result.error, true, JSON.stringify(emoji));
      assert.match(result.text, /Invalid custom emoji reaction .*custom:<document_id>/su);
      assert.equal(f.calls.total, 0, JSON.stringify(emoji));
    }
  }
});
