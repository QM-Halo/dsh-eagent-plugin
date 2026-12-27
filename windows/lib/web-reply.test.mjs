import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { SITE_PRESETS } from './sites.js';

const source = fs.readFileSync(new URL('./http-bridge.js', import.meta.url), 'utf8');
const start = source.indexOf('function replyExpr(');
const end = source.indexOf('\nfunction assistantCountExpr', start);
const replyExpr = vm.runInNewContext(`${source.slice(start, end)}; replyExpr`);
const config = { replySelector: '.ds-assistant-message-main-content' };
const marker = '[EAgent request: test-current-request]';
const user = text => `<div class="ds-message user"><div>${text}</div></div>`;
const assistant = text => `<div class="ds-message"><div class="ds-assistant-message-main-content">${text}</div></div>`;

function read(html, settings = config) {
  const dom = new JSDOM(html, { runScripts: 'outside-only' });
  try { return dom.window.eval(replyExpr(settings, 0, marker)); }
  finally { dom.window.close(); }
}

test('only the reply following this request marker is eligible for tool parsing', () => {
  const result = read(user('old task') + assistant('OLD_TOOL_CALL') + user(`current task\n${marker}`) + assistant('NEW_REPLY'));
  assert.equal(result.text, 'NEW_REPLY');
});

test('historical replies loaded after an empty baseline are not a new reply', () => {
  assert.equal(read(user('old task') + assistant('OLD_TOOL_CALL')).text, '');
});

test('a missing response never falls back to a previous tool call', () => {
  assert.equal(read(user('old task') + assistant('OLD_TOOL_CALL') + user(`current task\n${marker}`)).text, '');
});

test('another user turn supersedes this request and its reply cannot execute', () => {
  const result = read(user(`current task\n${marker}`) + assistant('FIRST_REPLY') + user('manual next task') + assistant('OTHER_TOOL_CALL'));
  assert.equal(result.text, '');
  assert.equal(result.superseded, true);
});

test('thinking placeholders do not count as another user turn', () => {
  const result = read(user(`current task\n${marker}`) + '<div class="ds-message"><div>正在思考</div></div>' + assistant('NEW_REPLY'));
  assert.equal(result.text, 'NEW_REPLY');
});

test('a newer DeepSeek user turn with generated CSS classes supersedes the pending request', () => {
  const actualUser = text => `<div class="d29f3d7d ds-message _63c77b1">${text}</div>`;
  const result = read(actualUser(`task\n${marker}`) + assistant('OLD_PENDING_REPLY') + actualUser('manual next message') + assistant('NEWER_REPLY'));
  assert.equal(result.superseded, true);
  assert.equal(result.text, '');
});

test('a quoted marker inside an assistant reply cannot anchor a turn', () => {
  assert.equal(read(user('old task') + assistant(marker) + assistant('OLD_TOOL_CALL')).text, '');
});

test('code fences preserve exact tool JSON within the anchored reply', () => {
  const json = '{"tool":"read","arguments":{"path":"C:\\\\work\\\\file.txt"}}';
  const code = `<div class="md-code-block"><div class="md-code-block-banner"><span>eagent_tool</span></div><pre>${json}</pre></div>`;
  assert.equal(read(user(`current task\n${marker}`) + assistant(code)).text, `\`\`\`eagent_tool\n${json}\n\`\`\``);
});

const doubaoConfig = {
  replySelector: '[data-testid="receive_message"]',
  messageSelector: '[data-testid="send_message"],[data-testid="receive_message"]',
  userMessageSelector: '[data-testid="send_message"]',
};
const doubaoUser = text => `<div data-testid="send_message">${text}</div>`;
const doubaoAssistant = text => `<div data-testid="receive_message">${text}</div>`;

test('Doubao collapsed line breaks still bind the reply to the request suffix', () => {
  const result = read(doubaoUser(`current task ${marker}`) + doubaoAssistant('EAGENT_BRIDGE_OK'), doubaoConfig);
  assert.equal(result.requestFound, true);
  assert.equal(result.text, 'EAGENT_BRIDGE_OK');
});

test('message nodes that are themselves replies are included', () => {
  assert.equal(read(doubaoUser(`task\n${marker}`) + doubaoAssistant('REPLY'), doubaoConfig).text, 'REPLY');
});

test('a direct user node supersedes the pending request', () => {
  const result = read(doubaoUser(`task\n${marker}`) + doubaoAssistant('FIRST') + doubaoUser('manual task') + doubaoAssistant('OTHER'), doubaoConfig);
  assert.equal(result.superseded, true);
  assert.equal(result.text, '');
});

test('a direct assistant node cannot anchor a quoted request marker', () => {
  const result = read(doubaoAssistant(marker) + doubaoAssistant('OLD_TOOL_CALL'), doubaoConfig);
  assert.equal(result.requestFound, false);
  assert.equal(result.text, '');
});

test('an embedded marker with later content cannot anchor the request', () => {
  const result = read(doubaoUser(`quoted ${marker} extra text`) + doubaoAssistant('WRONG_REPLY'), doubaoConfig);
  assert.equal(result.requestFound, false);
});

test('Doubao code blocks retain the language and exact tool arguments', () => {
  const json = '{"tool":"read","arguments":{"path":"C:\\\\work\\\\file.txt"}}';
  const html = `<pre class="container-S2LAkl language-eagent_tool"><code class="language-eagent_tool">${json}\n</code></pre>`;
  const result = read(doubaoUser(`task ${marker}`) + doubaoAssistant(html), doubaoConfig);
  assert.equal(result.text, `\`\`\`eagent_tool\n${json}\n\`\`\``);
});

test('generic pre blocks preserve multiline code and their language attribute', () => {
  const html = '<pre data-language="eagent_tool"><code>{\n  "tool": "probe",\n  "arguments": {}\n}</code></pre>';
  const result = read(user(`task\n${marker}`) + assistant(html));
  assert.equal(result.text, '```eagent_tool\n{\n  "tool": "probe",\n  "arguments": {}\n}\n```');
});

test('an empty rich editor with a placeholder newline does not hide active generation', () => {
  const stateStart = source.indexOf('function genStateExpr(');
  const stateEnd = source.indexOf('\nasync function ensurePageVisible', stateStart);
  const stateExpr = vm.runInNewContext(source.slice(stateStart, stateEnd) + ';genStateExpr');
  const dom = new JSDOM('<div contenteditable="true">\n</div><button class="stop"></button>', { runScripts: 'outside-only' });
  try {
    const result = dom.window.eval(stateExpr({ inputSelector: '[contenteditable]', generatingSelector: '.stop', generatingDoneClass: '' }));
    assert.equal(result.generating, true);
    assert.equal(result.inputLen, 0);
  } finally { dom.window.close(); }
});

const signedInUser = text => `<div data-testid="send_message"><div data-testid="message_content"><div data-testid="message_text_content">${text}</div></div><div data-testid="message_action_bar">今天 14:05</div></div>`;
const signedInReply = text => `<div data-testid="receive_message"><div data-testid="message_content"><div data-testid="message_text_content">${text}</div></div><div data-testid="message_action_bar">免费 今天 14:05</div><div class="suggestions">推荐问题</div></div>`;

test('signed-in Doubao timestamps do not prevent binding an accepted request', () => {
  const result = read(signedInUser(`task ${marker}`) + signedInReply('BRIDGE_OK'), SITE_PRESETS.doubao);
  assert.equal(result.requestFound, true);
  assert.equal(result.text, 'BRIDGE_OK');
});

test('Doubao tool replies exclude timestamps and suggested follow-up questions', () => {
  const json = '{"tool":"bridge_probe","arguments":{"text":"OK"}}';
  const result = read(signedInUser(`task ${marker}`) + signedInReply(`<pre><code class="language-eagent_tool">${json}</code></pre>`), SITE_PRESETS.doubao);
  assert.equal(result.text, `\`\`\`eagent_tool\n${json}\n\`\`\``);
});

test('signed-in Doubao still rejects a newer user turn after the anchored request', () => {
  const result = read(signedInUser(`task ${marker}`) + signedInReply('OLD') + signedInUser('new task') + signedInReply('NEW'), SITE_PRESETS.doubao);
  assert.equal(result.superseded, true);
  assert.equal(result.text, '');
});

test('Doubao collapsed prompt controls are outside the request text', () => {
  const prompt = `<div data-testid="send_message"><div data-testid="message_content"><div data-testid="message_text_content">task ${marker}</div><button>展开全部</button></div><div data-testid="message_action_bar">今天 14:15</div></div>`;
  const result = read(prompt + signedInReply('COMPLETE'), SITE_PRESETS.doubao);
  assert.equal(result.requestFound, true);
  assert.equal(result.text, 'COMPLETE');
});

// THINK_SPLIT_V1：思考面板的内容不算正文，但里面的工具调用要抢救回来
const thinkBox = inner => `<div class="ds-think-content">${inner}</div>`;

test('reasoning inside the thinking panel never becomes the reply text', () => {
  const html = user(`go\n${marker}`) + assistant(thinkBox('Now regenerate docx without --toc. Let me do that.') + '实际结论：已生成。');
  const result = read(html);
  assert.equal(result.text, '实际结论：已生成。');
  assert.ok(!/Let me do that/.test(result.text));
});

test('a tool call written only inside the thinking panel is salvaged', () => {
  const call = '{"tool":"ops_bash","arguments":{"description":"看目录","command":"ls"}}';
  const html = user(`go\n${marker}`) + assistant(thinkBox('Let me do that.\n<tool_call>\n' + call));
  const result = read(html);
  assert.ok(/ops_bash/.test(result.text));
  assert.ok(!/Let me do that/.test(result.text));
});

test('a thinking panel without a tool call leaves the reply text empty', () => {
  const html = user(`go\n${marker}`) + assistant(thinkBox('纯推理独白，不该出现。'));
  const result = read(html);
  assert.equal(result.text, '');
});

// THINK_HEADER_V1：DeepSeek 会把「已思考（用时 N 秒）」+ 推理渲染成一个独立块，
// 它不是模型正文；真正的回答永远在另一个节点里。
test('a rendered thinking block with its header never becomes the reply', () => {
  const html = user(`go\n${marker}`)
    + assistant('已思考（用时 3 秒）\n\nThe user wants a one-sentence answer about the page title. Let me check the page.')
    + assistant('我这边看不到你的浏览器标签页标题。');
  const result = read(html);
  assert.equal(result.text, '我这边看不到你的浏览器标签页标题。');
});

test('when the header block is the only node its header is still stripped', () => {
  const html = user(`go\n${marker}`) + assistant('已思考（用时 2 秒）\n\n只有这一句答案。');
  const result = read(html);
  assert.equal(result.text, '只有这一句答案。');
});

// UI_NOISE_V1：有的站点把工具栏文字塞进助手消息节点（百宝箱会先来一行「生成完成」），
// 那不是模型说的话，不能混进回答里。
test('a toolbar label rendered inside the reply node is dropped', () => {
  const html = user(`go\n${marker}`) + assistant('生成完成\n\n我是百宝箱平台的智能编码助手。');
  const result = read(html);
  assert.equal(result.text, '我是百宝箱平台的智能编码助手。');
});

test('a label-only reply keeps something instead of becoming empty', () => {
  const html = user(`go\n${marker}`) + assistant('生成完成');
  assert.equal(read(html).text, '生成完成');
});
