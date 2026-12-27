import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { JSDOM } from 'jsdom';

const M_PREFIX = '[EAgent request: input-test]\n\n';
const source = fs.readFileSync(new URL('./http-bridge.js', import.meta.url), 'utf8');
const setterSource = source.slice(source.indexOf('const SET_VALUE ='), source.indexOf('\nasync function cdpWriteInput'));
const senderSource = source.slice(source.indexOf('async function cdpSend('), source.indexOf('\nasync function rotateWebConversation'));

async function prepare(message, { truncate = false, missing = false, contenteditable = false, prosemirror = false, insertUnavailable = false } = {}) {
  const inputSelector = contenteditable ? '[contenteditable="true"]' : 'textarea';
  const markup = contenteditable ? '<div contenteditable="true"><p><br></p></div>' : '<textarea></textarea>';
  const dom = new JSDOM(missing ? '' : markup, { runScripts: 'outside-only' });
  const input = dom.window.document.querySelector(inputSelector);
  if (prosemirror && input) {
    input.classList.add('ProseMirror');
    Object.defineProperty(input, 'innerText', { get() { return Array.from(input.children).map(paragraph => paragraph.textContent).join('\n\n'); } });
    dom.window.document.execCommand = (_command, _show, text) => {
      if (insertUnavailable) return false;
      input.replaceChildren(...text.split('\n').map(line => {
        const paragraph = dom.window.document.createElement('p');
        paragraph.textContent = line;
        if (!line) {
          const trailing = dom.window.document.createElement('br');
          trailing.className = 'ProseMirror-trailingBreak';
          paragraph.append(trailing);
        }
        return paragraph;
      }));
      return true;
    };
    input.addEventListener('input', () => {
      for (const paragraph of input.children) {
        if (paragraph.textContent.includes('\n')) paragraph.textContent = paragraph.textContent.replaceAll('\n', ' ');
      }
    });
  }
  if (truncate) input.addEventListener('input', () => { input.value = input.value.slice(0, -1); });
  const reachedSend = new Error('ready to send');
  let sentChars;
  const send = vm.runInNewContext(`${setterSource}\n${senderSource}\ncdpSend`, {
    AGENT: { agentId: 'input-test' }, pendingWebRequests: new Map(), createHash,
    withPage: callback => callback({ evaluate: expression => dom.window.eval(expression) }, { inputSelector }),
    limitExpression: () => 'false',
    ensurePageVisible: async () => {},
    uploadImages: async () => {},
    randomUUID: () => 'input-test',
    pushLog: () => {},
    setTimeout: callback => { callback(); },
  });
  try {
    await send(message, { onSend: chars => { sentChars = chars; throw reachedSend; } });
    assert.fail('sender did not reach the send boundary');
  } catch (error) {
    if (error !== reachedSend) throw error;
    return { value: prosemirror ? Array.from(input.children).map(paragraph => paragraph.textContent).join('\n') : contenteditable ? (input.innerText || input.textContent || '') : input.value, sentChars };
  } finally {
    dom.window.close();
  }
}

for (const [label, message] of [
  ['Windows CRLF tool output', '工具执行结果：\r\n第一行\r\n第二行'],
  ['mixed CR and LF', '第一行\r第二行\r\n第三行\n第四行'],
  ['long Windows output', '工具输出\r\n'.repeat(10000)],
  ['literal code and whitespace', '```json\n{"path":"C:\\\\work","escape":"\\r\\n"}\n```\n  尾部空格  \n'],
]) {
  test(`input validation accepts ${label} without losing content`, async () => {
    // 本轮请求标记已移到消息开头（尾部会被页面截断或折叠），期望值同步成前缀形式
    const expected = `${M_PREFIX}${message}`.replace(/\r\n?/g, '\n');
    const result = await prepare(message);
    assert.equal(result.value, expected);
    assert.equal(result.sentChars, expected.length);
  });
}

test('actual input truncation still blocks sending', async () => {
  await assert.rejects(prepare('完整消息\r\n下一行', { truncate: true }), /网页输入内容不完整/);
});

test('missing input still blocks sending', async () => {
  await assert.rejects(prepare('消息', { missing: true }), /找不到网页输入框/);
});

test('contenteditable input accepts multiline messages without losing content', async () => {
  const expected = `${M_PREFIX}第一行\n第二行`;
  const result = await prepare('第一行\r\n第二行', { contenteditable: true });
  assert.equal(result.value, expected);
  assert.equal(result.sentChars, expected.length);
});

test('ProseMirror paragraph spacing does not trigger destructive input replacement', async () => {
  const message = '第一行\n第二行\n\n```eagent_tool\n{"tool":"probe","arguments":{"path":"C:\\\\work"}}\n```\n  尾部空格  \n';
  const expected = `${M_PREFIX}${message}`;
  const result = await prepare(message, { contenteditable: true, prosemirror: true });
  assert.equal(result.value, expected);
  assert.equal(result.sentChars, expected.length);
});

test('a page that keeps the whole message in the input is not resubmitted', async () => {
  // 真实故障：长文渲染时输入框清空滞后，旧代码在这里引用了不存在的 payload，ReferenceError 把整轮打死。
  // 这里锁住「只是清空滞后 → 只按一次、不补发、不报错」。
  const dom = new JSDOM('<div contenteditable="true"></div>', { runScripts: 'outside-only' });
  const input = dom.window.document.querySelector('[contenteditable="true"]');
  const submitted = [];
  const logs = [];
  const send = vm.runInNewContext(setterSource + '\n' + senderSource + '\ncdpSend', {
    AGENT: { agentId: 'input-test', abort: false, controller: new AbortController() },
    pendingWebRequests: new Map(), createHash,
    withPage: callback => callback({
      evaluate: expression => {
        if (expression.includes('el.focus(); return true;')) return true;
        return dom.window.eval(expression);
      },
      evaluateRead: async () => ({ state: {}, reply: {} }),
      send: async (method, params) => { if (method === 'Input.dispatchKeyEvent' && params.type === 'keyDown') submitted.push(1); },
      wsUrl: 'ws://stub',
    }, { inputSelector: '[contenteditable="true"]', sendVia: 'enter' }),
    limitExpression: () => 'false',
    ensurePageVisible: async () => {},
    uploadImages: async () => {},
    randomUUID: () => 'input-test',
    pushLog: line => { logs.push(String(line)); },
    setTimeout: callback => { callback(); return 0; },
    waitForWebReply: async () => ({ text: 'ok', count: 1 }),
    abortError: () => new Error('aborted'),
    genStateExpr: () => '({})',
    replyExpr: () => '({})',
    idleTimeoutMs: 1000,
    stableMs: 100,
    settleMs: 100,
  });
  const reply = await send('长'.repeat(400), {});
  assert.equal(reply.text, 'ok');
  assert.equal(submitted.length, 1, '只允许按一次回车');
  assert.ok(String(input.textContent).includes('长'.repeat(400)), '输入框内容保持原样（模拟清空滞后）');
  assert.ok(logs.some(line => line.includes('不再重复发送') || line.includes('忽略不再补发')), '应记录“不再重复发送”');
});

test('ProseMirror fallback creates separate paragraphs instead of collapsed literal newlines', async () => {
  const message = '第一行\n\n第三行\n';
  const result = await prepare(message, { contenteditable: true, prosemirror: true, insertUnavailable: true });
  assert.equal(result.value, `${M_PREFIX}${message}`);
});
