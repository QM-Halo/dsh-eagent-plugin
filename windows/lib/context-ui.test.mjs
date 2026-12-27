import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const source = fs.readFileSync(new URL('../../../bundles/dsh-eagent-ui/client.js', import.meta.url), 'utf8');
let plugin;
vm.runInNewContext(source, { window: { __ModuleLoader__: { load: definition => { plugin = definition.factory(() => ({})); } } } });

test('context meter separates unlimited continuation from bounded page usage', () => {
  const view = plugin.contextView({ chars: 45000, pendingChars: 0, charLimit: 90000, turns: 9, turnLimit: 10 });
  assert.equal(view.percent, 50);
  assert.match(view.detail, /45,000.*90,000/);
  assert.equal(view.continuity, '∞ 接续');
  assert.match(view.detail, /换页后重新计数/);
  assert.ok(!view.detail.includes('轮'));
  assert.match(view.detail, /估算/);
});

test('context meter handles pending input and clamps the progress value', () => {
  assert.equal(plugin.contextView({ chars: 80000, pendingChars: 20000, charLimit: 90000, turns: 2, turnLimit: 10 }).percent, 100);
  assert.equal(plugin.contextView(null).percent, null);
});

test('original EAgent mode reports transmitted characters without claiming unlimited continuation', () => {
  const view = plugin.contextView({ conversationFlow: 'original-eagent-v1', chars: 14000, pendingChars: 2000 });
  assert.equal(view.percent, null);
  assert.equal(view.continuity, '原版连续对话');
  assert.match(view.detail, /16,000/);
  assert.ok(!view.detail.includes('换页后'));
});

test('rotation notices ignore initial history and are isolated and deduplicated by session', () => {
  const seen = new Map();
  assert.equal(plugin.rotationNotice(seen, 'first', { lastRotation: { id: 'old' } }), null);
  const notice = plugin.rotationNotice(seen, 'first', { lastRotation: { id: 'new', oldPageClosed: true } });
  assert.match(notice, /已创建新会话/);
  assert.match(notice, /旧标签页已关闭/);
  assert.equal(plugin.rotationNotice(seen, 'first', { lastRotation: { id: 'new' } }), null);
  assert.equal(plugin.rotationNotice(seen, 'second', { lastRotation: { id: 'different' } }), null);
});

test('web context uses the native meter position and restores it on unmount', () => {
  const dom = new JSDOM('<div data-composer-dock><span class="native-meter"><button aria-label="上下文已用 14%"><svg><circle></circle></svg></button></span></div>');
  const root = dom.window.document.querySelector('.native-meter');
  const mount = plugin.mountContextMeter(dom.window.document);
  assert.equal(root.style.display, 'none');
  assert.equal(mount.element.className, 'native-meter');
  assert.equal(mount.element.nextSibling, root);
  mount.dispose();
  assert.equal(root.style.display, '');
  assert.equal(dom.window.document.querySelector('[data-eagent-context-mount]'), null);
  dom.window.close();
});

test('a late native meter is replaced without leaving duplicate percentages', () => {
  const dom = new JSDOM('<div data-composer-dock></div>');
  const mount = plugin.mountContextMeter(dom.window.document);
  dom.window.document.querySelector('[data-composer-dock]').insertAdjacentHTML('beforeend', '<span class="native-meter"><button aria-label="上下文已用 14%"><svg><circle></circle></svg></button></span>');
  mount.sync();
  assert.equal(dom.window.document.querySelector('.native-meter:not([data-eagent-context-mount])').style.display, 'none');
  mount.dispose();
  dom.window.close();
});
