import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { WebContextMemory } from './web-context.js';
import { snapshotExpression } from './web-page-context.js';
import { CdpSession, httpJson, listTargets } from './cdp-bridge.js';

const bridgeUrl = new URL('./http-bridge.js', import.meta.url);
const source = fs.readFileSync(bridgeUrl, 'utf8')
  .split("server.listen(BRIDGE_PORT, '127.0.0.1', () => {")[0]
  .replace('fileURLToPath(import.meta.url)', JSON.stringify(fileURLToPath(bridgeUrl)))
  .replace(/from '(\.\/[^']+)'/g, (_, relative) => `from '${new URL(relative, bridgeUrl).href}'`);
const bridge = await import(`data:text/javascript;base64,${Buffer.from(source + '\nexport { AGENT, loadConfig, ensurePage, cdpSend, rotateWebConversation, retireWebPage, withPage };').toString('base64')}`);
const agentId = `task-context-live-${Date.now()}`;
Object.assign(bridge.AGENT, { running: true, agentId, abort: false });
const memory = new WebContextMemory({ rotateTurns: 2 });
const pages = new Set();
const sent = [];
const disconnectRead = process.argv.includes('--disconnect-read');
const originalRead = CdpSession.prototype.evaluateRead;
let disconnected = false;
if (disconnectRead) {
  CdpSession.prototype.evaluateRead = async function (expression, options) {
    if (!disconnected) { disconnected = true; this.close(); }
    return originalRead.call(this, expression, options);
  };
}
const callbacks = {
  ensure: async () => {
    const page = await bridge.ensurePage(bridge.loadConfig());
    pages.add(page.id);
    return page;
  },
  capture: () => bridge.withPage(session => session.evaluate(snapshotExpression())),
  rotate: async () => {
    const page = await bridge.rotateWebConversation();
    pages.add(page.id);
    return page;
  },
  summarize: prompt => {
    if (process.argv.includes('--fallback-summary')) throw new Error('synthetic summary failure');
    return bridge.cdpSend(prompt, { replyTimeoutMs: 60000 });
  },
  retire: pageId => bridge.retireWebPage(pageId),
  send: async text => {
    sent.push(text.length);
    return bridge.cdpSend(text, { replyTimeoutMs: 120000 });
  },
};
const marker = 'WEB_TASK_MEMORY_1109';
const messages = [
  { role: 'user', content: '<dsh_im_files>synthetic-status.txt</dsh_im_files>' },
  { role: 'user', content: `本次纯文本测试目标是确认蓝色状态灯，校验词 ${marker}。每轮只复述测试目标、校验词和最新模拟状态，不调用工具，不操作文件。` },
  { role: 'user', source: { kind: 'compact-checkpoint' }, content: '<compacted-summary>模拟检查点：尚待模拟确认状态。</compacted-summary>' },
  ...Array.from({ length: 12 }, (_, index) => ({ role: 'tool', toolCallId: `mock-${index}`, content: '模拟历史日志，非真实执行凭据。\n'.repeat(1000) })),
  { role: 'user', content: '继续' },
];
const request = () => ({ agentId, context: { system: '本轮是纯文本记忆自检，所有工具记录均为合成数据。禁止调用工具或操作文件。', messages }, header: '', images: [] });
try {
  const first = await memory.send(request(), callbacks);
  assert.ok(first.includes(marker) && first.includes('蓝色'));
  console.log('attachment-first middle goal PASS', JSON.stringify({ sentChars: sent[0] }));
  messages.push({ role: 'assistant', content: first }, { role: 'tool', toolCallId: 'mock-confirm', content: '最新模拟状态：SIMULATED_READY。无真实工具被执行。' });
  const second = await memory.send(request(), callbacks);
  assert.ok(second.includes(marker) && second.includes('SIMULATED_READY'));
  assert.ok(sent[1] < 2500);
  console.log('incremental task reminder PASS', JSON.stringify({ sentChars: sent[1] }));
  messages.splice(0, messages.length, { role: 'user', content: '继续，请复述测试目标、校验词和最后的模拟状态。' });
  const third = await memory.send(request(), callbacks);
  assert.ok(third.includes(marker) && third.includes('SIMULATED_READY'));
  assert.equal(memory.snapshot(agentId).lastRotation.oldPageClosed, true);
  assert.equal(pages.size, 2);
  if (disconnectRead) assert.equal(disconnected, true);
  console.log('LIVE TASK CONTEXT PASS', JSON.stringify({ sentChars: sent, rotations: memory.snapshot(agentId).rotations }));
} catch (error) {
  console.error('LIVE TASK CONTEXT FAILED:', error.message);
  process.exitCode = 1;
} finally {
  CdpSession.prototype.evaluateRead = originalRead;
  bridge.AGENT.running = false;
  const port = bridge.loadConfig().cdpPort;
  const version = await httpJson(`http://127.0.0.1:${port}/json/version`);
  const browser = new CdpSession(version.webSocketDebuggerUrl);
  try {
    await browser.connect();
    const alive = await listTargets(port);
    for (const page of alive.filter(page => pages.has(page.id))) await browser.send('Target.closeTarget', { targetId: page.id });
  } finally { browser.close(); }
}
