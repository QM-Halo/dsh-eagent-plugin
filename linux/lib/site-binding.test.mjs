import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// SITE_ISOLATION_V2：页面绑定必须区分「同一个站点上的不同 DSH 会话」。
// 只按 siteId 记的时候，两个 DSH 会话都选同一个站点会共用一个标签页，
// 后开的会话把页占了，前一个会话再问就"不认识上下文了"。
const source = fs.readFileSync(new URL('./http-bridge.js', import.meta.url), 'utf8');
const start = source.indexOf('function sitePageKey(');
const end = source.indexOf('function bindSitePage(');
assert.ok(start > 0 && end > start, '找不到 sitePageKey / siteOfKey 段');
const slice = source.slice(start, end);

const sandbox = { console, AGENT: { agentId: '' } };
vm.createContext(sandbox);
vm.runInContext(slice + '\nthis.__api = { sitePageKey, siteOfKey };', sandbox);
const api = sandbox.__api;

test('同一个站点的不同会话得到不同的绑定 key', () => {
  assert.equal(api.sitePageKey('tbox', 'agent-1'), 'tbox::agent-1');
  assert.equal(api.sitePageKey('tbox', 'agent-2'), 'tbox::agent-2');
  assert.notEqual(api.sitePageKey('tbox', 'agent-1'), api.sitePageKey('tbox', 'agent-2'));
});

test('没有会话 id 时退回站点级 key', () => {
  assert.equal(api.sitePageKey('tbox', ''), 'tbox');
  assert.equal(api.sitePageKey('', 'agent-1'), '');
});

test('siteOfKey 能拆回站点 id（换页时按站点判断归属）', () => {
  assert.equal(api.siteOfKey('tbox::agent-1'), 'tbox');
  assert.equal(api.siteOfKey('tbox'), 'tbox');
  assert.equal(api.siteOfKey(''), '');
});
