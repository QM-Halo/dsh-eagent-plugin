import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('./http-bridge.js', import.meta.url), 'utf8');
const start = source.indexOf('const SITE_SELECTOR_KEYS');
const end = source.indexOf('async function cdpSend(');
assert.ok(start > 0 && end > start, '找不到 SITE_SELF_HEAL 段');
const slice = source.slice(start, end);

const logs = [];
const sandbox = {
  URL,
  console,
  pushLog: (line) => logs.push(line),
  activeSite: (cfg) => {
    const sites = Object.values(cfg.sites || {});
    return sites.find(site => site && site.id === cfg.activeSite) || sites[0] || null;
  },
};
vm.createContext(sandbox);
vm.runInContext(
  slice + '\nthis.__api = { healSiteMismatch, siteHostOf, sameHost };',
  sandbox,
);
const { healSiteMismatch, siteHostOf } = sandbox.__api;

// 真实 config.json 的顶层选择器始终跟随 activeSite，这里照抄豆包那一份。
const config = () => ({
  activeSite: 'doubao',
  replySelector: '[data-testid="receive_message"]',
  messageSelector: '[data-testid="send_message"]',
  inputSelector: '#doubao-input',
  sites: {
    0: { id: 'deepseek', url: 'https://chat.deepseek.com', replySelector: '.ds-assistant-message-main-content', messageSelector: '.ds-message', inputSelector: '#ds-input' },
    4: { id: 'doubao', url: 'https://www.doubao.com/chat/', replySelector: '[data-testid="receive_message"]', messageSelector: '[data-testid="send_message"]', inputSelector: '#doubao-input' },
  },
});

test('a page on another site swaps in that site\'s selectors', () => {
  const cfg = config();
  const switched = healSiteMismatch('https://chat.deepseek.com/a/chat/s/abc', cfg, { done: false });
  assert.equal(switched, 'deepseek');
  assert.equal(cfg.replySelector, '.ds-assistant-message-main-content');
  assert.equal(cfg.inputSelector, '#ds-input');
  assert.equal(cfg.activeSite, 'deepseek');
  assert.ok(logs.some(line => line.includes('页面在 chat.deepseek.com')), '应记录切换日志');
});

test('a matching page leaves the config untouched', () => {
  const cfg = config();
  assert.equal(healSiteMismatch('https://www.doubao.com/chat/123', cfg, { done: false }), null);
  assert.equal(cfg.replySelector, '[data-testid="receive_message"]');
  assert.equal(cfg.activeSite, 'doubao');
});

test('an unknown host never rewrites selectors', () => {
  const cfg = config();
  assert.equal(healSiteMismatch('https://example.com/x', cfg, { done: false }), null);
  assert.equal(cfg.replySelector, '[data-testid="receive_message"]');
});

test('healing happens once per run so a flip-flop cannot thrash', () => {
  const cfg = config();
  const state = { done: false };
  assert.equal(healSiteMismatch('https://chat.deepseek.com/a/chat/s/abc', cfg, state), 'deepseek');
  assert.equal(healSiteMismatch('https://www.doubao.com/chat/', cfg, state), null);
  assert.equal(cfg.replySelector, '.ds-assistant-message-main-content');
});

test('siteHostOf strips www and survives junk urls', () => {
  assert.equal(siteHostOf('https://www.doubao.com/chat/'), 'doubao.com');
  assert.equal(siteHostOf('not a url'), '');
  assert.equal(siteHostOf(''), '');
});
