import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CdpSession } from './cdp-bridge.js';

const bridgeUrl = new URL('./http-bridge.js', import.meta.url);
const source = fs.readFileSync(bridgeUrl, 'utf8')
  .split("server.listen(BRIDGE_PORT, '127.0.0.1', () => {")[0]
  .replace('fileURLToPath(import.meta.url)', JSON.stringify(fileURLToPath(bridgeUrl)))
  .replace(/from '(\.\/[^']+)'/g, (_, relative) => `from '${new URL(relative, bridgeUrl).href}'`);
const bridge = await import(`data:text/javascript;base64,${Buffer.from(source + '\nexport { AGENT, ensurePage, loadConfig, cdpSend, pendingWebRequests };').toString('base64')}`);
const originalRead = CdpSession.prototype.evaluateRead;
let interrupted = false;
let polls = 0;
CdpSession.prototype.evaluateRead = async function (...args) {
  const snapshot = await originalRead.apply(this, args);
  if (++polls <= 3) console.log('READ_STATE', JSON.stringify({ requestFound: snapshot.reply?.requestFound, chars: snapshot.reply?.len, state: snapshot.state }));
  if (!interrupted) {
    interrupted = true;
    throw Object.assign(new Error('synthetic read timeout'), { code: 'WEB_REPLY_TIMEOUT' });
  }
  return snapshot;
};
const agentId = `resume-live-${Date.now()}`;
Object.assign(bridge.AGENT, { running: true, agentId, abort: false });
let page;
let sends = 0;
let resumes = 0;
const prompt = '纯文本连接测试，不使用工具或执行操作。只回复 EAGENT_RESUME_OK。';
try {
  page = await bridge.ensurePage(bridge.loadConfig());
  console.log('TEST_PAGE', page.id);
  const options = { replyTimeoutMs: 60000, onSend: () => sends++, onResume: () => resumes++ };
  await assert.rejects(bridge.cdpSend(prompt, options), { code: 'WEB_REPLY_TIMEOUT' });
  const answer = await bridge.cdpSend(prompt, options);
  assert.ok(answer.includes('EAGENT_RESUME_OK'));
  const session = await new CdpSession(page.webSocketDebuggerUrl).connect();
  let userMessages;
  try {
    userMessages = await session.evaluate(`Array.from(document.querySelectorAll('.ds-message')).filter(element => !element.querySelector('.ds-assistant-message-main-content') && (element.textContent || '').includes('[EAgent request:')).length`);
  } finally { session.close(); }
  assert.equal(userMessages, 1);
  assert.equal(sends, 1);
  assert.equal(resumes, 1);
  console.log('LIVE RESUME PASS', JSON.stringify({ userMessages, sends, resumes }));
} catch (error) {
  console.error('LIVE RESUME FAILED', error.message, JSON.stringify(error.diagnostics || {}));
  if (page) {
    const session = await new CdpSession(page.webSocketDebuggerUrl).connect();
    try {
      console.log('FAILED_TEST_PAGE', JSON.stringify(await session.evaluate(`({ url: location.href, input: document.querySelector('textarea')?.value, messages: Array.from(document.querySelectorAll('.ds-message')).slice(-2).map(element => ({ class: element.className, text: (element.innerText || element.textContent || '').slice(-600) })), bodyEnd: document.body.innerText.slice(-400) })`)));
      console.log('PENDING_TEST_REQUEST', JSON.stringify(bridge.pendingWebRequests.get(agentId)));
    } finally { session.close(); }
  }
  process.exitCode = 1;
} finally {
  CdpSession.prototype.evaluateRead = originalRead;
  if (page) await fetch(`http://127.0.0.1:${bridge.loadConfig().cdpPort}/json/close/${page.id}`);
  bridge.AGENT.running = false;
}
