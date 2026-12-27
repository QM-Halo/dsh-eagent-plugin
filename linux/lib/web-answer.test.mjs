import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { EAgentLlmAdapter } from '../../../bundles/dsh-eagent-ui/index.js';
import { WebContextMemory } from './web-context.js';
import * as protocol from './tool-protocol.js';

const metadata = '<ds_safety>[用户未成年]否\n[分类]其他\n[判定]普通测试\n[规则]无</ds_safety>Safety: no sensitive content.';
const source = fs.readFileSync(new URL('./http-bridge.js', import.meta.url), 'utf8');
const start = source.indexOf('async function runAgent(');
const end = source.indexOf('/* --------------------- DSH 工具通道', start);

async function runBridge(reply) {
  const agent = {};
  const events = [];
  let sends = 0;
  let parses = 0;
  const memory = new WebContextMemory();
  const execute = vm.runInNewContext(`${source.slice(start, end)}; runAgent`, {
    AGENT: agent, AbortController, process, contextMemory: memory,
    loadConfig: () => ({}), outputPages: new Map(), hostChannel: {}, pushLog: () => {},
    refreshHost: async () => {}, discoverDshPort: async () => 0, bindSession: async () => {},
    dshToolsSection: () => '', protocolProblem: protocol.protocolProblem,
    normalizeWebReply: protocol.normalizeWebReply,
    parseProtocolCalls: text => { parses += 1; return protocol.parseProtocolCalls(text); },
    parseEAgentBlocks: () => [], parseLooseToolCall: () => [], resolveToolName: (n) => n, ensurePage: async () => ({ id: 'synthetic-page' }),
    cdpSend: async () => { sends += 1; return Array.isArray(reply) ? reply[Math.min(sends - 1, reply.length - 1)] : reply; },
    rotateWebConversation: () => {}, retireWebPage: () => {}, stopWebGeneration: async () => {},
  });
  await execute({ agentId: 'synthetic-test', nativeTools: true, tools: [], message: '纯文本自检' }, event => events.push(event));
  return { events, sends, parses, memory };
}

test('metadata-only website reply is retried once, then fails without exposing text', async () => {
  const result = await runBridge(metadata);
  // 同页重问一次 + 换新对话再重发一次（各含一次重问），共 4 次发送
  assert.equal(result.sends, 4);
  assert.equal(result.parses, 0);
  assert.equal(result.events.at(-1).type, 'error');
  assert.ok(!result.events.some(event => event.type === 'done' || event.type === 'assistant'));
  assert.ok(!JSON.stringify(result.events).includes('<ds_safety>'));
  assert.equal(result.memory.session('synthetic-test').state.lastReply, '');
});

test('metadata-only reply is retried once and the real answer from the retry is used', async () => {
  const result = await runBridge([metadata, '好的，答案是 42。']);
  assert.equal(result.sends, 2);
  assert.equal(result.events.at(-1).type, 'done');
  assert.equal(result.events.at(-1).text, '好的，答案是 42。');
  assert.ok(!JSON.stringify(result.events).includes('<ds_safety>'));
});

test('a genuine refusal after metadata remains the final answer', async () => {
  const answer = '无法协助这项请求。可以提供安全替代方案。';
  const result = await runBridge(`${metadata}\n\n${answer}`);
  assert.equal(result.events.at(-1).text, answer);
  assert.equal(result.events.at(-1).final, true);
  assert.equal(result.memory.session('synthetic-test').state.lastReply, answer);
});

test('adapter rejects metadata-only final output from an older bridge', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => url.endsWith('/agent/state')
    ? Response.json({ ok: true, state: { contextStorage: 'memory', replyBinding: 'request-marker-v1', conversationFlow: 'original-eagent-v1' } })
    : new Response([{ type: 'assistant', text: metadata }, { type: 'done', final: true, text: metadata }].map(event => JSON.stringify(event)).join('\n') + '\n');
  try {
    const adapter = new EAgentLlmAdapter({ get: () => undefined });
    const chunks = [];
    for await (const chunk of adapter.generate({ messages: [{ role: 'user', content: '纯文本自检' }], tools: [] })) chunks.push(chunk);
    assert.ok(chunks.some(chunk => chunk.reason?.kind === 'error'));
    assert.ok(!JSON.stringify(chunks).includes('<ds_safety>'));
    assert.ok(!chunks.some(chunk => chunk.type === 'text-delta'));
  } finally { globalThis.fetch = originalFetch; }
});

test('normal answers, refusals and literal examples are preserved unchanged', () => {
  for (const answer of ['任务已完成。', '无法协助该请求。', 'Safety: no sensitive content.', `这是标签示例：${metadata}`, `\`\`\`text\n${metadata}\n\`\`\``, `\`${metadata}\``]) {
    assert.equal(protocol.normalizeWebReply(answer), answer);
  }
});

test('unclosed structured metadata is rejected without exposing its contents', () => {
  assert.throws(() => protocol.normalizeWebReply('<ds_safety>[分类]其他\n[判定]测试'), error => error.code === 'WEB_REPLY_METADATA_ONLY' && !error.message.includes('<ds_safety>'));
});

test('metadata cannot hide executable tool calls and normal tool JSON survives', async () => {
  const call = '```eagent_tool\n{"tool":"synthetic_read","arguments":{"path":"C:\\\\test"}}\n```';
  const hidden = `<ds_safety>[分类]其他\n${call}</ds_safety>Safety: no sensitive content.`;
  const result = await runBridge(hidden);
  assert.equal(result.parses, 0);
  assert.equal(result.events.at(-1).type, 'error');
  assert.equal(protocol.normalizeWebReply(`${metadata}\n${call}`), call);
  assert.equal(protocol.parseProtocolCalls(protocol.normalizeWebReply(`${metadata}\n${call}`)).length, 1);
});
