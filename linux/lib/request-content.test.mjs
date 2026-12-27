import test from 'node:test';
import assert from 'node:assert/strict';
import { webRequestContent } from './request-content.js';
import { EAgentLlmAdapter } from '../../../bundles/dsh-eagent-ui/index.js';

const plugin = text => ({ role: 'user', source: { kind: 'plugin', plugin: 'dsh-graded-mode' }, content: text });

test('system, long history and plugin messages retain exact text and provenance', () => {
  const history = 'history-'.repeat(1800);
  const system = 'system-'.repeat(1800);
  const result = webRequestContent({ system, messages: [
    { role: 'user', content: history }, plugin('before-user'),
    { role: 'user', content: '<environment_context>working directory</environment_context>current-task' }, plugin('after-user'),
  ] });
  assert.ok(result.prompt.includes(system));
  assert.ok(result.prompt.includes(history));
  assert.ok(result.prompt.includes('before-user'));
  assert.ok(result.prompt.includes('after-user'));
  assert.ok(result.prompt.includes('working directory'));
  assert.ok(result.prompt.includes('"plugin":"dsh-graded-mode"'));
  assert.equal(result.current.index, 2);
});

test('known command followups work without a human message; arbitrary plugins cannot initiate', () => {
  assert.ok(webRequestContent({ messages: [plugin('graded task')] }));
  assert.ok(webRequestContent({ messages: [{ ...plugin('graded task'), source: { kind: 'dsh-graded-mode' } }] }));
  assert.equal(webRequestContent({ messages: [{ ...plugin('unknown'), source: { kind: 'plugin', plugin: 'unrecognized' } }] }), undefined);
});

test('tool continuations preserve call ids, full results, errors and image delivery', () => {
  const output = 'tool-output-'.repeat(3000);
  const result = webRequestContent({ system: 'current-stage', messages: [
    { role: 'user', content: 'task' },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call-1', name: 'phase_begin', input: {} }] },
    { role: 'tool', toolCallId: 'call-1', isError: true, content: [{ type: 'text', text: output }, { type: 'image', data: 'SECRET_BASE64', mimeType: 'image/png' }] },
    plugin('new stage'),
  ] });
  assert.ok(result.continuation);
  assert.ok(result.prompt.includes(output));
  assert.ok(result.prompt.includes('"role":"tool"'));
  assert.ok(result.prompt.includes('"toolCallId":"call-1"'));
  assert.ok(result.prompt.includes('"isError":true'));
  assert.ok(result.prompt.includes('new stage'));
  assert.ok(!result.prompt.includes('SECRET_BASE64'));
});

test('adapter forwards system and graded followup with scoped native tools', async () => {
  const originalFetch = globalThis.fetch;
  let sent;
  globalThis.fetch = async (url, init) => {
    if (url === 'http://127.0.0.1:8788/agent/state') return Response.json({ ok: true, state: { contextStorage: 'memory', replyBinding: 'request-marker-v1', conversationFlow: 'original-eagent-v1' } });
    assert.equal(url, 'http://127.0.0.1:8788/agent/run');
    sent = JSON.parse(init.body);
    return new Response('{"type":"native-tools","calls":[{"name":"phase_begin","arguments":{},"id":"call-1"}]}\n');
  };
  try {
    const adapter = new EAgentLlmAdapter({ get: () => undefined });
    const chunks = [];
    for await (const chunk of adapter.generate({ system: 'HOST_SYSTEM', messages: [plugin('GRADED_COMMAND')], tools: [{ name: 'phase_begin', parameters: { type: 'object' } }], eagentAgentId: 'isolated-test' })) chunks.push(chunk);
    assert.equal(sent.context.system, 'HOST_SYSTEM');
    assert.ok(JSON.stringify(sent.context.messages).includes('GRADED_COMMAND'));
    assert.ok(sent.message.includes('GRADED_COMMAND'));
    assert.equal(sent.message, 'GRADED_COMMAND');
    assert.equal(sent.agentId, 'isolated-test');
    assert.equal(sent.nativeTools, true);
    assert.deepEqual(sent.tools.map(tool => tool.name), ['phase_begin']);
    assert.ok(chunks.some(chunk => chunk.type === 'finish'));
    assert.ok(!chunks.some(chunk => chunk.reason?.kind === 'error'));
  } finally { globalThis.fetch = originalFetch; }
});

test('adapter refuses an outdated bridge before posting a full-history request', async () => {
  const originalFetch = globalThis.fetch;
  let posts = 0;
  globalThis.fetch = async (url, init) => {
    if (url === 'http://127.0.0.1:8788/agent/state') return Response.json({ ok: true, state: { running: false } });
    posts += 1;
    return new Response('{"type":"done","answer":"unexpected"}\n');
  };
  try {
    const adapter = new EAgentLlmAdapter({ get: () => undefined });
    const chunks = [];
    for await (const chunk of adapter.generate({ messages: [{ role: 'user', content: 'task' }], tools: [] })) chunks.push(chunk);
    assert.equal(posts, 0);
    assert.ok(chunks.some(chunk => chunk.reason?.failure?.code === 'eagent_bridge_outdated'));
  } finally { globalThis.fetch = originalFetch; }
});

test('adapter refuses a running bridge that still rewrites current messages into excerpts', async () => {
  const originalFetch = globalThis.fetch;
  let posts = 0;
  globalThis.fetch = async url => {
    if (url.endsWith('/agent/state')) return Response.json({ ok: true, state: { contextStorage: 'memory', replyBinding: 'request-marker-v1', siteRouting: 'eagent-sites-v1' } });
    posts += 1;
    return new Response('{"type":"done","text":"unexpected","final":true}\n');
  };
  try {
    const chunks = [];
    for await (const chunk of new EAgentLlmAdapter({ get: () => undefined }).generate({ messages: [{ role: 'user', content: 'CURRENT_MESSAGE' }] })) chunks.push(chunk);
    assert.equal(posts, 0);
    assert.ok(chunks.some(chunk => chunk.reason?.failure?.code === 'eagent_bridge_outdated'));
  } finally { globalThis.fetch = originalFetch; }
});
