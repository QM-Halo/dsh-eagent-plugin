// DEAD_CHAT_V1：页面最后一条消息是用户消息、且页面空闲 → 这个对话再发也是石沉大海。
// 真要命中的现场：DeepSeek 收了 3 万字符的请求后既不动也不报错，页面上只剩用户气泡，
// 旧代码会在这里空等 idleTimeout（180 秒）才判死。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('./http-bridge.js', import.meta.url), 'utf8');
const start = source.indexOf('function deadChatExpr(cfg)');
const end = source.indexOf('async function cdpSend(', start);
assert.ok(start > 0 && end > start, '找不到 deadChatExpr 段');

const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(`${source.slice(start, end)}\nglobalThis.__dead = deadChatExpr;`, sandbox);
const deadChatExpr = sandbox.__dead;

const CFG = {
  messageSelector: '.ds-message',
  replySelector: '.ds-assistant-message-main-content',
  generatingSelector: '.ds-button--primary.ds-button--circle',
  generatingDoneClass: 'ds-button--disabled',
  inputSelector: 'textarea',
};

// 最小 DOM：messages 里每条只要回答「里面有没有助手正文」，另外给生成按钮和输入框。
function page({ messages, idle = true, typed = '' }) {
  const btn = { className: idle ? 'ds-button ds-button--primary ds-button--disabled' : 'ds-button ds-button--primary' };
  const input = { value: typed };
  const document = {
    querySelectorAll: sel => (sel === CFG.messageSelector ? messages : []),
    querySelector: sel => (sel === CFG.generatingSelector ? btn : sel === CFG.inputSelector ? input : null),
  };
  return { document, Node: {}, Array, String };
}

const userMsg = { querySelector: sel => (sel === CFG.replySelector ? null : null) };
const assMsg = { querySelector: sel => (sel === CFG.replySelector ? { ok: true } : null) };

const evaluate = ctx => vm.runInNewContext(deadChatExpr(CFG), ctx);

test('最后一条是用户消息且页面空闲：判成死对话', () => {
  assert.equal(evaluate(page({ messages: [assMsg, userMsg] })), true);
});

test('最后一条已经有助手回复：不是死对话', () => {
  assert.equal(evaluate(page({ messages: [userMsg, assMsg] })), false);
});

test('页面还在生成时不判死（宁可等，也不打断真在写的回复）', () => {
  assert.equal(evaluate(page({ messages: [assMsg, userMsg], idle: false })), false);
});

test('输入框里有半截内容时不判死（那是用户自己没发出去的草稿）', () => {
  assert.equal(evaluate(page({ messages: [assMsg, userMsg], typed: '还没发的话' })), false);
});

test('空对话不判死', () => {
  assert.equal(evaluate(page({ messages: [] })), false);
});

// 豆包的 messageSelector 收发同一选择器族：最后一条消息本身可能就是回答节点，
// 只查后代会把「已经答过」误判成没答过，白白换掉一个带着工具目录的对话。
test('最后一条本身就命中回答选择器（豆包形态）：不判死', () => {
  const replyNode = { querySelector: () => null, matches: sel => sel === CFG.replySelector };
  assert.equal(evaluate(page({ messages: [userMsg, replyNode] })), false);
});

// 站点没配 generatingDoneClass 时 includes('') 恒为 true，不能拿它当「空闲」的证据。
test('站点没配完成 class 时不判死（fail-closed，宁可等）', () => {
  const cfg = { ...CFG, generatingDoneClass: '' };
  const btn = { className: 'btn' };
  const document = {
    querySelectorAll: sel => (sel === cfg.messageSelector ? [assMsg, userMsg] : []),
    querySelector: sel => (sel === cfg.generatingSelector ? btn : sel === cfg.inputSelector ? { value: '' } : null),
  };
  assert.equal(vm.runInNewContext(deadChatExpr(cfg), { document, Node: {}, Array, String }), false);
});
