import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { WebContextMemory } from './web-context.js';
import { snapshotExpression } from './web-page-context.js';
import { listTargets } from './cdp-bridge.js';

const bridgeUrl = new URL('./http-bridge.js', import.meta.url);
const source = fs.readFileSync(bridgeUrl, 'utf8')
  .split("server.listen(BRIDGE_PORT, '127.0.0.1', () => {")[0]
  .replace('fileURLToPath(import.meta.url)', JSON.stringify(fileURLToPath(bridgeUrl)))
  .replace(/from '(\.\/[^']+)'/g, (_, relative) => `from '${new URL(relative, bridgeUrl).href}'`);
const bridge = await import(`data:text/javascript;base64,${Buffer.from(source + '\nexport { AGENT, loadConfig, ensurePage, cdpSend, rotateWebConversation, retireWebPage, withPage };').toString('base64')}`);
const agentId = `context-live-${Date.now()}`;
Object.assign(bridge.AGENT, { running: true, agentId, abort: false });
const memory = new WebContextMemory({ rotateTurns: 1 });
const sent = [];
const pages = new Set();
const phases = [];
const callbacks = {
  ensure: async () => {
    const page = await bridge.ensurePage(bridge.loadConfig());
    pages.add(page.id);
    return page;
  },
  capture: () => bridge.withPage(session => session.evaluate(snapshotExpression())),
  rotate: async () => {
    assert.ok(memory.session(agentId).handoff.includes('CONTEXT_MEMORY_OK_1109'));
    const page = await bridge.rotateWebConversation();
    pages.add(page.id);
    return page;
  },
  summarize: prompt => bridge.cdpSend(prompt, { replyTimeoutMs: 60000 }),
  retire: pageId => bridge.retireWebPage(pageId),
  send: async text => {
    sent.push(text.length);
    return bridge.cdpSend(text, { replyTimeoutMs: 120000 });
  },
  emit: event => { if (event.type === 'context') { phases.push(event.phase); console.log('context phase:', event.phase); } },
};
const marker = 'CONTEXT_MEMORY_OK_1109';
const initial = '这是纯文本连接自检，不调用任何工具。阅读说明后只回复 ACK。\n' + '无关重复背景。\n'.repeat(20000) + `\n必须记住校验词 ${marker}；禁止修改任何文件。\n` + '无关重复背景。\n'.repeat(20000);
const messages = [{ role: 'user', source: { kind: 'user' }, content: initial }];
const request = () => ({ agentId, context: { system: '本轮仅验证文本压缩与跨网页交接。不要调用工具。', messages }, header: '', images: [] });
try {
  const first = await memory.send(request(), callbacks);
  assert.ok(first.includes('ACK'));
  console.log('first page PASS; input chars:', initial.length, 'web chars:', sent[0]);
  assert.ok(sent[0] < initial.length / 5);
  messages.push({ role: 'assistant', content: first });
  messages.push({ role: 'user', source: { kind: 'user' }, content: '请回复交接中的校验词，并简短说明禁止的操作。不要调用工具。' });
  const second = await memory.send(request(), callbacks);
  assert.ok(second.includes(marker));
  assert.ok(second.includes('文件'));
  assert.equal(pages.size, 2);
  assert.equal(memory.session(agentId).state.rotations, 1);
  assert.ok(phases.includes('resumed'));
  assert.equal(memory.snapshot(agentId).lastRotation.oldPageClosed, true);
  const alive = await listTargets(bridge.loadConfig().cdpPort);
  assert.equal(alive.filter(page => pages.has(page.id)).length, 1);
  console.log('LIVE MEMORY HANDOFF PASS', JSON.stringify({ sentChars: sent, pages: pages.size, summaryMethod: memory.session(agentId).summaryMethod }));
} catch (error) {
  console.error('LIVE MEMORY HANDOFF FAILED:', error.message);
  process.exitCode = 1;
} finally {
  bridge.AGENT.running = false;
}
