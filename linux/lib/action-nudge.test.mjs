import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('./http-bridge.js', import.meta.url), 'utf8');
const start = source.indexOf('async function runAgent(');
const end = source.indexOf('/* --------------------- DSH 工具通道', start);

const QQ_TASK = '【会话令牌】0123456789abcdef0123456789abcdef（调用二代状态/发送工具时请带上此令牌）\n\n【当前时间】……\n内部备忘\n【目的】和 qm 分享冬日摄影征集这件事';
const PLAIN_TASK = '读一下 E:/tmp/note.txt 的第二行，把内容发给我。';

async function run({ message, replies, tools }) {
  const agent = {};
  const events = [];
  const queue = [...replies];
  const sent = [];
  const execute = vm.runInNewContext(`${source.slice(start, end)}; runAgent`, {
    AGENT: agent, AbortController, process,
    loadConfig: () => ({ maxRounds: 50 }),
    contextMemory: {
      limits: {},
      send: async (payload) => { sent.push(String((payload && (payload.header || payload.context?.system)) || '')); return queue.shift() ?? '本轮不发'; },
    },
    outputPages: new Map(),
    hostChannel: {},
    pushLog: () => {},
    refreshHost: async () => {}, discoverDshPort: async () => 0,
    parseLooseToolCall: () => [], resolveToolName: (name) => name, TOOL_HINTS: new Map(),
    dshToolsSection: () => '', protocolProblem: () => '', parseProtocolCalls: () => [],
    parseEAgentBlocks: () => [],
    rotateWebConversation: () => {}, retireWebPage: () => {},
    agentDelay: async () => {},
    stopWebGeneration: async () => {},
  });
  await execute({ agentId: 'nudge-test', nativeTools: true, message, tools: tools ?? [{ name: 'mcp__snowluma__qq_send_message' }] }, (event) => events.push(event));
  return { events, sent };
}

test('a QQ turn that only wrote the words is pushed back once to call a send tool', async () => {
  const { events, sent } = await run({
    message: QQ_TASK,
    replies: ['qm，我看到那个征集啦，是围绕温暖过冬的五件小事，拍校园里的暖心瞬间呢。'],
  });
  assert.equal(sent.length, 2, '第一轮被判为草稿后应当再发一次');
  assert.match(sent[1], /你的文字不会自动到达 QQ/);
  assert.match(sent[1], /eagent_tool/);
  assert.ok(events.some((event) => event.type === 'protocol-error' && /发送工具/.test(event.message)));
  const last = events.at(-1);
  assert.equal(last.type, 'done');
  assert.equal(last.text, '本轮不发', '模型第二次明确说“本轮不发”时必须放行');
});

test('the push-back happens only once per turn', async () => {
  const { events, sent } = await run({
    message: QQ_TASK,
    replies: ['我还是只想聊天，不调用工具。', '我还是只想聊天，不调用工具。'],
  });
  assert.equal(sent.length, 2, '打回一次之后即使仍不调工具也必须收手，不能无限循环');
  const last = events.at(-1);
  assert.equal(last.type, 'done');
  assert.equal(last.text, '我还是只想聊天，不调用工具。');
});

test('a plain DSH task that needs no delivery is not pushed back', async () => {
  const { events, sent } = await run({
    message: PLAIN_TASK,
    replies: ['第二行是 hello。'],
  });
  assert.equal(sent.length, 1);
  assert.ok(!events.some((event) => event.type === 'protocol-error'));
  assert.equal(events.at(-1).type, 'done');
  assert.equal(events.at(-1).text, '第二行是 hello。');
});

test('a QQ turn without any send tool in the catalog is not pushed back', async () => {
  const { events, sent } = await run({
    message: QQ_TASK,
    replies: ['收到。'],
    tools: [{ name: 'ops_bash' }],
  });
  assert.equal(sent.length, 1);
  assert.equal(events.at(-1).type, 'done');
});
