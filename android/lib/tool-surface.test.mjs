import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { EAgentLlmAdapter } from '../../../bundles/dsh-eagent-ui/index.js';

const source = fs.readFileSync(new URL('./http-bridge.js', import.meta.url), 'utf8');
// 从 EMPOWER_V1 的示例表开始切：dshToolsSection() 会读 EXAMPLE_CALLS，只切函数体会 ReferenceError。
const sectionStart = source.indexOf('const EXAMPLE_CALLS = [');
const sectionEnd = source.indexOf('/* -------------------------- HTTP', sectionStart);
const callStart = source.indexOf('async function callDshTool(');

async function captureBinding(sessionId, initiator, resolved) {
  const adapter = new EAgentLlmAdapter({ get: name => name === 'agents' ? {
    currentInitiator: () => initiator,
    get: id => resolved?.id === id ? resolved : undefined,
  } : undefined });
  let captured;
  adapter.generate = async function* (options) { captured = options; };
  for await (const event of adapter.stream({ sessionId, tools: [{ name: 'skill' }] })) void event;
  return captured;
}

test('explicit DSH session binds tools even outside the inherited initiator context', async () => {
  const agent = { id: 'requested-session' };
  const result = await captureBinding(agent.id, undefined, agent);
  assert.equal(result.eagentAgentId, agent.id);
  assert.equal(result.eagentAgent, agent);
  assert.deepEqual(result.tools, [{ name: 'skill' }]);
});

test('explicit session wins over an unrelated inherited initiator', async () => {
  const agent = { id: 'requested-session' };
  const result = await captureBinding(agent.id, { id: 'other-session' }, agent);
  assert.equal(result.eagentAgentId, agent.id);
  assert.equal(result.eagentAgent, agent);
});

test('an unavailable explicit session never falls back to another session', async () => {
  const result = await captureBinding('closed-session', { id: 'other-session' });
  assert.equal(result.eagentAgentId, 'closed-session');
  assert.equal(result.eagentAgent, undefined);
});

function toolSection(tools) {
  return vm.runInNewContext(`${source.slice(sectionStart, sectionEnd)}; dshToolsSection()`, { hostChannel: { tools }, TOOL_HINTS: new Map(), requiredOf: () => [] });
}

test('restricted tool prompt explains missing skills and uses a valid discovery example', () => {
  const prompt = toolSection([{ name: 'windows_desktop', description: 'Desktop control', parameters: {} }]);
  assert.match(prompt, /当前会话本轮可调用 1 个工具/);
  assert.match(prompt, /当前会话未启用 skill/);
  assert.doesNotMatch(prompt, /"name":"ops_discover_tools"/);
  assert.doesNotMatch(prompt, /然后用 skill 工具加载/);
});

test('available discovery and skill tools retain their call guidance', () => {
  const prompt = toolSection([{ name: 'skill', parameters: {} }, { name: 'ops_discover_tools', parameters: {} }]);
  assert.match(prompt, /当前会话本轮可调用 2 个工具/);
  assert.match(prompt, /然后用 skill 工具加载/);
  assert.match(prompt, /ops_discover_tools 只选择工具/);
});

test('native skill discovery never replaces the tools admitted to the original model turn', async () => {
  const tools = [{ name: 'skill', parameters: {} }];
  const hostChannel = { port: 12345, tools, at: Date.now() };
  let refreshed = false;
  const call = vm.runInNewContext(`${source.slice(callStart, sectionStart)}; callDshTool`, {
    AGENT: { nativeTools: true, agentId: 'requested-session' }, hostChannel, AbortController, AbortSignal,
    META_TOOLS: new Set(['__skills']), loadConfig: () => ({}),
    refreshHost: async () => { refreshed = true; hostChannel.tools = [{ name: 'foreign_tool' }]; },
    loopbackFetch: async (_url, options) => {
      assert.equal(JSON.parse(options.body).agentId, 'requested-session');
      return { text: async () => JSON.stringify({ ok: true, text: '{"skills":[]}' }) };
    },
  });
  assert.equal(await call('__skills', {}), '{"skills":[]}');
  assert.equal(refreshed, false);
  assert.equal(hostChannel.tools, tools);
});

test('missing skill loader is reported locally without escalating to a broader catalog', async () => {
  const call = vm.runInNewContext(`${source.slice(callStart, sectionStart)}; callDshTool`, {
    AGENT: { nativeTools: true }, hostChannel: { tools: [], port: 0 },
  });
  assert.match(await call('__skills', {}), /当前会话未启用 skill/);
});
