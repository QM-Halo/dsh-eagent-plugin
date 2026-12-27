/**
 * 设置页「网页端桥接适配器」的契约测试。
 *
 * 契约（2026-11-13 起，用户明确要求）：
 *   1. 不再提供内置站点卡片（deepseek/doubao/chatgpt/claude/gemini），也没有「打开网页」按钮 ——
 *      那个按钮每次都 `POST /start-browser` + `POST /site/open`，连点就堆出一串页面，
 *      用户的原话是「点一下就会出现很多个页面，关掉之后又刷新」。
 *   2. 只保留自定义网页：站点下拉 + 删除当前 + 「新增网页」+ 逐字段编辑。
 *   3. 新增网页必须一次 `POST /config`，body 里 `siteOp:'upsert'`、`activeSite` 指向新 id、
 *      `site.preset === 'custom'`（内置预设仍由桥接侧 lib/sites.js 提供默认值，不在这里挑）。
 *
 * 为什么用 vm 切片而不是 import：这个文件是给 DSH Web 前端直接加载的纯 ESM，
 * 没有导出、也没有构建步骤，只能把 SiteSection 相关片段切出来单独跑。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../../bundles/dsh-eagent-ui/client.js', import.meta.url), 'utf8');
const start = source.indexOf('    const SITE_PRESETS_UI =');
const end = source.indexOf('    // ANCHOR_SITES', start);
const code = source.slice(start, end) + ';SiteSection';

const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat() });

function collect(tree, type) {
  const found = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === type) found.push(node);
    node.children?.forEach(visit);
  };
  visit(tree);
  return found;
}

function texts(tree) {
  const out = [];
  const visit = (node) => {
    if (typeof node === 'string') { out.push(node); return; }
    if (!node || typeof node !== 'object') return;
    node.children?.forEach(visit);
  };
  visit(tree);
  return out;
}

/** 挂载 SiteSection；useState 用外部 values 数组持久化，rerender() 才能拿到输入框的新值。 */
function mount(config, api) {
  const values = [];
  const notifications = [];
  let tree;
  const build = () => {
    let index = 0;
    const useState = (initial) => {
      if (!(index in values)) values[index] = initial;
      const at = index++;
      return [values[at], (next) => { values[at] = next; }];
    };
    const component = vm.runInNewContext(code, { api, h, useState, ui: {}, Field: () => {} });
    tree = component({ cfg: config, onCfg: () => {}, onMsg: (text) => notifications.push(text) });
  };
  build();
  return {
    get tree() { return tree; },
    notifications,
    rerender: build,
    button(label) {
      const found = collect(tree, 'button').find((node) => node.children[0] === label);
      assert.ok(found, '找不到按钮：' + label);
      return found;
    },
    input() {
      const found = collect(tree, 'input')[0];
      assert.ok(found, '找不到输入框');
      return found;
    },
  };
}

test('设置页不再有内置站点卡片和「打开网页」按钮', () => {
  const calls = [];
  const view = mount({ sites: [{ id: 'deepseek' }], activeSite: 'deepseek' }, async (path, options) => {
    calls.push({ path, body: options.body });
    return { ok: true, data: {} };
  });

  const labels = collect(view.tree, 'button').map((node) => String(node.children[0] || ''));
  assert.equal(labels.filter((label) => label === '打开网页').length, 0, '不应再有「打开网页」按钮');
  const aria = collect(view.tree, 'button').map((node) => String(node.props['aria-label'] || ''));
  assert.equal(aria.filter((label) => label.startsWith('打开 ')).length, 0, '不应再有站点快捷打开按钮');
  assert.ok(labels.includes('删除当前'), '仍应保留「删除当前」');
  assert.ok(labels.includes('新增网页'), '应提供「新增网页」');
  assert.ok(texts(view.tree).some((text) => text === '自定义网页'), '标题应为「自定义网页」');
  assert.equal(calls.length, 0, '渲染过程中不应发起任何请求');
});

test('新增网页走一次 /config，preset 固定为 custom 并激活新站点', async () => {
  const calls = [];
  const view = mount({ sites: [{ id: 'deepseek' }], activeSite: 'deepseek' }, async (path, options) => {
    calls.push({ path, body: options.body });
    return { ok: true, data: { config: { sites: [{ id: 'my-site' }], activeSite: 'my-site' } } };
  });

  view.input().props.onChange({ target: { value: 'my-site' } });
  view.rerender();
  view.button('新增网页').props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(calls.length, 1, '只应发一次请求');
  assert.equal(calls[0].path, '/config');
  assert.equal(calls[0].body.siteOp, 'upsert');
  assert.equal(calls[0].body.activeSite, 'my-site');
  assert.equal(calls[0].body.site.id, 'my-site');
  assert.equal(calls[0].body.site.preset, 'custom');
});

test('保存失败时把桥接的错误原文透出来', async () => {
  const view = mount({ sites: [{ id: 'deepseek' }] }, async () => ({ ok: false, error: '当前任务正在使用网页' }));

  view.input().props.onChange({ target: { value: 'busy-site' } });
  view.rerender();
  view.button('新增网页').props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.match(view.notifications.at(-1), /保存失败/);
  assert.match(view.notifications.at(-1), /当前任务正在使用网页/);
});

test('站点 id 为空或重名时不发请求，只提示', async () => {
  const calls = [];
  const view = mount({ sites: [{ id: 'dup' }], activeSite: 'dup' }, async (path, options) => {
    calls.push({ path, body: options.body });
    return { ok: true, data: {} };
  });

  view.button('新增网页').props.onClick();
  assert.match(view.notifications.at(-1), /请先输入站点 id/);

  view.input().props.onChange({ target: { value: 'dup' } });
  view.rerender();
  view.button('新增网页').props.onClick();
  assert.match(view.notifications.at(-1), /站点已存在/);
  assert.equal(calls.length, 0);
});
