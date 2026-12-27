import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('./http-bridge.js', import.meta.url), 'utf8');
const start = source.indexOf('async function runAgent(');
const end = source.indexOf('/* --------------------- DSH 工具通道', start);

async function run(abortAt = 0) {
  const agent = {};
  const events = [];
  let replies = 0;
  const execute = vm.runInNewContext(`${source.slice(start, end)}; runAgent`, {
    AGENT: agent, AbortController, process,
    loadConfig: () => ({ maxRounds: 50 }),
    contextMemory: { limits: {}, send: async () => { replies += 1; return replies <= 55 ? 'ac' : 'complete'; } },
    outputPages: new Map(), hostChannel: {}, pushLog: () => {},
    refreshHost: async () => {}, discoverDshPort: async () => 0,
    parseLooseToolCall: () => [], resolveToolName: name => name, TOOL_HINTS: new Map(),
    dshToolsSection: () => '', protocolProblem: () => '', parseProtocolCalls: () => [],
    parseEAgentBlocks: reply => reply === 'ac' ? [{ tool: 'ac', raw: 'ac' }] : [],
    rotateWebConversation: () => {}, retireWebPage: () => {},
    agentDelay: async () => { if (replies === abortAt) agent.abort = true; },
    stopWebGeneration: async () => {},
  });
  await execute({ agentId: 'test', nativeTools: true, message: 'task' }, event => events.push(event));
  return { events, replies, agent };
}

test('agent continues beyond 50 rounds until task completion', async () => {
  const result = await run();
  assert.equal(result.replies, 56);
  assert.equal(result.events.at(-1).final, true);
  assert.equal(result.events[0].maxRounds, undefined);
});

test('unlimited agent still stops on manual abort', async () => {
  const result = await run(3);
  assert.equal(result.replies, 3);
  assert.equal(result.events.at(-1).reason, 'aborted');
  assert.equal(result.agent.running, false);
});
