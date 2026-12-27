// TOOL_CATALOG_FULL_NATIVE_V1 回归测试。
// 背景（2026-11-18 手机截图）：网页模型想用 see_now 看屏幕，但 dshToolsSection() 的工具目录
// 按 4200 字符截断、排序把原生工具挤到 mcp__ 族后面，see_now 根本没印出来。模型只好自己编名字
// （see_watch），调不到又一次次重试，最后在聊天里宣布「这个工具不存在」。
// 这里锁三件事：①原生工具一定全部印出 ②瞎编的名字能拿到最像的真名 ③目录里明确警告
// ops_discover_tools 不是工具清单本身。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, 'http-bridge.js'), 'utf8');

function sliceFrom(startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  assert.ok(start >= 0, `源码里找不到 ${startNeedle}`);
  const end = source.indexOf(endNeedle, start);
  assert.ok(end > start, `源码里找不到 ${endNeedle}`);
  return source.slice(start, end);
}

// 取一段顶层函数：从 name( 起到下一个顶层 function 之前
function sliceFunction(name) {
  const head = `function ${name}(`;
  const start = source.indexOf(head);
  assert.ok(start >= 0, `源码里找不到 ${head}`);
  const next = source.indexOf('\nfunction ', start + head.length);
  return source.slice(start, next > start ? next : undefined);
}

const bigToolList = () => {
  const names = ['see_now', 'skill', 'web_fetch', 'read_image', 'present', 'generate_image', 'ops_bash', 'ops_grep', 'dev_inject_plugin', 'qwen_generate_image', 'hindsight_search_pages'];
  for (let i = 0; i < 120; i += 1) names.push(`mcp__snowluma__qq_tool_${i}`);
  for (let i = 0; i < 200; i += 1) names.push(`mcp__windows__W${i}`);
  for (let i = 0; i < 140; i += 1) names.push(`mcp__rea__R${i}`);
  return names.map((name) => ({ name, description: `说明 ${name}` }));
};

function buildSection(tools) {
  const body = sliceFunction('dshToolsSection');
  // eslint-disable-next-line no-new-func
  const fn = new Function('hostChannel', 'requiredOf', 'TOOL_HINTS', 'EXAMPLE_CALLS', `${body}; return dshToolsSection();`);
  return fn({ tools }, () => [], new Map(), []);
}

const suggest = (() => {
  const body = sliceFunction('suggestToolNames');
  // eslint-disable-next-line no-new-func
  return new Function(`${body}; return suggestToolNames;`)();
})();

test('工具目录把原生工具全部印出来（不被 mcp 族挤掉）', () => {
  const tools = bigToolList();
  const section = buildSection(tools);
  for (const name of ['see_now', 'skill', 'web_fetch', 'read_image', 'present', 'generate_image', 'ops_bash', 'hindsight_search_pages']) {
    assert.ok(section.includes(name), `目录里应该出现 ${name}`);
  }
  // mcp 族仍然允许裁剪，但必须给出「还有多少个没展开」的说法
  assert.match(section, /另有 \d+ 个没展开/);
  // 总量仍然控制在可接受范围，别把整条消息撑到几万字符
  assert.ok(section.length < 12000, `目录太长了：${section.length}`);
});

test('目录里明确说明 ops_discover_tools 不是工具清单', () => {
  const section = buildSection(bigToolList());
  assert.match(section, /ops_discover_tools 只管/);
  assert.match(section, /查工具名永远用 __tools/);
});

test('瞎编的工具名能拿到最像的真名', () => {
  const names = ['see_now', 'skill', 'web_fetch', 'ops_bash', 'mcp__windows__Screenshot'];
  assert.deepEqual(suggest('see_watch', names), ['see_now']);
  assert.deepEqual(suggest('see-now', names).slice(0, 1), ['see_now']);
  assert.ok(suggest('web_featch', names).includes('web_fetch'));
  assert.deepEqual(suggest('完全不相干的东西', names), []);
});
