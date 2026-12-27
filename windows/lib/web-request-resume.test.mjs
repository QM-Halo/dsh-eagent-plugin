import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createHash, randomUUID } from 'node:crypto';
const srhBody = "function stripReplyHeader(input) {\n  let t = String(input == null ? '' : input);\n  const SITE = /(ChatGPT|Claude|Gemini|DeepSeek|Doubao|\\u8c46\\u5305|Kimi|Qwen|\\u5343\\u95ee|Copilot|Grok|Perplexity|\\u6587\\u5fc3|ERNIE|GLM|\\u667a\\u8c31)/i;\n  for (let i = 0; i < 3; i += 1) {\n    const head = /^[ \\t\\n]*(?:#{1,6}[ \\t]*)?([^\\n]{0,60}?)[ \\t]*\\u8bf4\\uff1a[ \\t]*([^\\n]{0,60})?[ \\t]*\\n+/.exec(t);\n    if (head) { t = t.slice(head[0].length); continue; }\n    const only = /^[ \\t\\n]*#{1,6}[ \\t]*([^\\n]{1,30})[ \\t]*\\n+/.exec(t);\n    if (only && SITE.test(only[1])) { t = t.slice(only[0].length); continue; }\n    break;\n  }\n  // HEADER_MID_STRIP_V1：正文中间（译文/原文分段时）也会再冒出一行「X 说：Y」，\n  // 原来只剪开头三行，中间那句就留在正文里被 DSH 又包一层前缀。按行清掉。\n  t = t.replace(/^[ \\t]*(?:#{1,6}[ \\t]*)?([^\\n]{0,30}?)[ \\t]*\\u8bf4\\uff1a[ \\t]*([^\\n]{0,30})?[ \\t]*$/gm, (line, left, right) => {\n    const l = String(left || '').trim();\n    const r = String(right || '').trim();\n    if (SITE.test(l) || SITE.test(r)) return '';\n    return line;\n  });\n  t = t.replace(/^[ \\t]*#{1,6}[ \\t]*([^\\n]{1,30})[ \\t]*$/gm, (line, title) => (SITE.test(String(title || '').trim()) ? '' : line));\n  t = t.replace(/\\n{3,}/g, '\\n\\n');\n\n  return t.replace(/^\\s+/, '');\n}";

const source = fs.readFileSync(new URL('./http-bridge.js', import.meta.url), 'utf8');
const start = source.indexOf('async function cdpSend(');
const end = source.indexOf('\nasync function rotateWebConversation', start);

function scenario() {
  let writes = 0;
  let submissions = 0;
  let waits = 0;
  let fail = true;
  const markers = [];
  const budgets = [];
  let clock = Date.now();
  const agent = { agentId: 'first' };
  const session = {
    wsUrl: 'ws://same-target',
    async evaluate(expression) {
      if (expression === 'LIMIT') return false;
      if (expression.startsWith('WRITE:')) { writes++; return expression.slice(6); }
      if (String(expression).includes('.length : -1')) return 0;
      return true;
    },
    async send(method, params) {
      assert.equal(method, 'Input.dispatchKeyEvent');
      if (params.type === 'keyDown' && params.key === 'Enter') submissions++;
    },
    async evaluateRead(expression) { markers.push(expression); return { reply: { text: 'COMPLETE' } }; },
  };

  const send = vm.runInNewContext(srhBody + String.fromCharCode(10) + source.slice(start, end) + '; cdpSend', {
    AGENT: agent, pendingWebRequests: new Map(), createHash, randomUUID,
    withPage: callback => callback(session, { inputSelector: 'textarea' }),
    limitExpression: () => 'LIMIT', ensurePageVisible: async () => {}, uploadImages: async () => {},
    SET_VALUE: (_selector, text) => 'WRITE:' + text,
    genStateExpr: () => '({})', replyExpr: (_config, _index, marker) => JSON.stringify(marker),
    setTimeout: callback => callback(), Date: { now: () => clock },
    pushLog: () => {},
    waitForWebReply: async options => {
      budgets.push(options.maxWaitMs);
      waits++;
      await options.read();
      if (fail) { fail = false; throw Object.assign(new Error('timeout'), { code: 'WEB_REPLY_TIMEOUT' }); }
      return 'COMPLETE';
    },
  });
  return { send, agent, markers, budgets, advance: duration => { clock += duration; }, writes: () => writes, submissions: () => submissions, waits: () => waits };
}

test('host retry after a reply timeout resends instead of waiting on the stale request', async () => {
  // 旧行为（复用 pending、只读不回发包）会让页面上的旧标记被当成新请求的锚点，
  // 结果空等到 180 秒超时；现在一律丢弃旧 pending，宁可重发也不空等。
  const run = scenario();
  await assert.rejects(run.send('TASK'), { code: 'WEB_REPLY_TIMEOUT' });
  let resumed = false;
  assert.equal(await run.send('TASK', { onResume: () => { resumed = true; } }), 'COMPLETE');
  assert.equal(run.writes(), 2);
  assert.equal(run.submissions(), 2);
  assert.notEqual(run.markers[0], run.markers[1]);
  assert.equal(resumed, false);
});

test('a later intentional identical message after success is a new request', async () => {
  const run = scenario();
  await assert.rejects(run.send('TASK'));
  await run.send('TASK');
  await run.send('TASK');
  assert.equal(run.submissions(), 3);
  assert.notEqual(run.markers[1], run.markers[2]);
});

test('changed input and different sessions do not resume an unrelated request', async () => {
  const changed = scenario();
  await assert.rejects(changed.send('TASK'));
  await changed.send('UPDATED TASK');
  assert.equal(changed.submissions(), 2);
  const isolated = scenario();
  await assert.rejects(isolated.send('TASK'));
  isolated.agent.agentId = 'second';
  await isolated.send('TASK');
  assert.equal(isolated.submissions(), 2);
});

test('a resend gets a fresh waiting deadline', async () => {
  const run = scenario();
  await assert.rejects(run.send('TASK'));
  run.advance(180000);
  await run.send('TASK');
  assert.deepEqual(run.budgets, [900000, 900000]);
});
