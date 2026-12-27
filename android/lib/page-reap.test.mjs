import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('./http-bridge.js', import.meta.url), 'utf8');
const start = source.indexOf('const PAGE_TOUCH_TTL_MS');
const fnAt = source.indexOf('function protectedLivePages');
const end = fnAt > 0 ? source.indexOf('\n}\n', fnAt) + 3 : -1;
assert.ok(start > 0 && end > start, '找不到 PAGE_REAP 段');
const slice = source.slice(start, end);

const sandbox = { console };
sandbox.__stubs = '';
vm.createContext(sandbox);
vm.runInContext(
  'let pinnedTargetId = "";\nconst sessionPages = new Map();\nconst sitePages = new Map();\n' + slice + '\nthis.__api = { touchPage, protectedLivePages, pageTouchedAt, PAGE_TOUCH_TTL_MS, sessionPages, sitePages, setPinned: (id) => { pinnedTargetId = id; } };',
  sandbox,
);
const api = sandbox.__api;

test('刚碰过的页面会被保护', () => {
  api.touchPage('PAGE_A');
  assert.equal(api.protectedLivePages().has('PAGE_A'), true);
});

test('超过 TTL 的页面不再保护（标签页才收得掉）', () => {
  api.pageTouchedAt.set('PAGE_OLD', Date.now() - api.PAGE_TOUCH_TTL_MS - 1000);
  assert.equal(api.protectedLivePages().has('PAGE_OLD'), false);
});

test('当前 pinned 页面始终保护', () => {
  api.setPinned('PAGE_PIN');
  assert.equal(api.protectedLivePages().has('PAGE_PIN'), true);
});

test('sessionPages 里指向已消失页面的条目会被清掉（Map 不无限长）', () => {
  api.sessionPages.set('agent-dead', 'PAGE_GONE');
  api.sessionPages.set('agent-live', 'PAGE_A');
  api.protectedLivePages();
  assert.equal(api.sessionPages.has('agent-dead'), false);
  assert.equal(api.sessionPages.has('agent-live'), true);
});

test('touchPage 会裁掉过期记录，避免 Map 膨胀', () => {
  for (let i = 0; i < 210; i += 1) api.pageTouchedAt.set('STALE_' + i, Date.now() - api.PAGE_TOUCH_TTL_MS - 5000);
  api.touchPage('PAGE_NEW');
  assert.ok(api.pageTouchedAt.size < 210, '过期记录应被裁掉');
});

// SITE_ISOLATION_V1：别的站点正在用的对话页不能被本站点的回收顺手关掉，
// 否则 A 站聊到一半切去 B 站，A 的对话就没了。
test('别的站点绑定的页面同样受保护', () => {
  api.sitePages.set('doubao', 'PAGE_DOUBAO');
  api.sitePages.set('tbox', 'PAGE_TBOX');
  const live = api.protectedLivePages();
  assert.equal(live.has('PAGE_DOUBAO'), true);
  assert.equal(live.has('PAGE_TBOX'), true);
});

// SITE_ISOLATION_V2：同一个站点上两个 DSH 会话各占一页，两页都不能被回收。
test('同一站点不同会话绑定的页面各占一页，都受保护', () => {
  api.sitePages.set('tbox::agent-1', 'PAGE_TBOX_1');
  api.sitePages.set('tbox::agent-2', 'PAGE_TBOX_2');
  const live = api.protectedLivePages();
  assert.equal(live.has('PAGE_TBOX_1'), true);
  assert.equal(live.has('PAGE_TBOX_2'), true);
});
