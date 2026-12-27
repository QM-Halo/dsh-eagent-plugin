// EMPOWER_V1：目录里的最小示例 + 工具报错→下一步提示。
// 这两块都直接教模型怎么用工具，错了比没有更糟，所以必须有断言钉住：
// 示例里的参数名必须真能调通（这里只校验形状与已知 schema 一致），
// 提示只在「像失败」时出现，正常输出一个字都不加。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('./http-bridge.js', import.meta.url), 'utf8');
const start = source.indexOf('const EXAMPLE_CALLS = [');
const end = source.indexOf('function dshToolsSection() {');
assert.ok(start > 0 && end > start, '找不到 EMPOWER_V1 代码块');

const sandbox = {};
vm.runInNewContext(
  // vm 里不能写 export：用 globalThis 挂出来再读，切片仍然是产品代码原文。
  source.slice(start, end) + '\nglobalThis.__empower = { EXAMPLE_CALLS, toolRecoveryHint, looksLikeFailure };',
  sandbox,
);
const { EXAMPLE_CALLS, toolRecoveryHint, looksLikeFailure } = sandbox.__empower;

test('missing required arguments is framed as fixable input, not a broken tool', () => {
  const hint = toolRecoveryHint('[参数不完整] 必填：command:string');
  assert.match(hint, /^\[下一步\]/);
  assert.match(hint, /参数没给全/);
  assert.doesNotMatch(hint, /坏掉|不可用|放弃/);
});

test('ops_bash argument error names both required fields', () => {
  const hint = toolRecoveryHint('Error: INVALID_BASH_ARGUMENT');
  assert.match(hint, /description/);
  assert.match(hint, /command/);
});

test('hidden windows family points at windows_desktop first', () => {
  const hint = toolRecoveryHint('"mcp__windows__Screenshot" is hidden to save context. Call windows_desktop first');
  assert.match(hint, /windows_desktop/);
});

test('approval gate is not a failure to route around', () => {
  const hint = toolRecoveryHint('Error: 这条操作需要主人在电脑上确认，已经拦下了（没有执行）。待批编号 #0e44e465');
  assert.match(hint, /批准/);
  assert.match(hint, /不要改命令绕过/);
});

test('token error points at __context instead of blind retries', () => {
  const hint = toolRecoveryHint('Error: 发送失败：reserved2 模式发送必须携带 agent token');
  assert.match(hint, /__context/);
});

test('ENOSPC and ENOENT each get a concrete next action', () => {
  assert.match(toolRecoveryHint('ENOSPC: no space left on device, write'), /清理临时文件|E: 盘/);
  assert.match(toolRecoveryHint("Error: ENOENT: no such file or directory, open 'C:/nope.txt'"), /ops_glob/);
});

test('normal output gets no extra advice', () => {
  assert.equal(toolRecoveryHint('Filesystem      Size  Used Avail Use%\nC:              201G  197G  3.2G  99%'), '');
  assert.equal(toolRecoveryHint(''), '');
  assert.equal(looksLikeFailure('total 12\ndrwxr-xr-x 1 user'), false);
});

test('every example is valid JSON with a single tool call shape', () => {
  assert.ok(EXAMPLE_CALLS.length >= 8);
  for (const [name, json] of EXAMPLE_CALLS) {
    const parsed = JSON.parse(json);
    assert.equal(typeof parsed.tool, 'string', name + ' 缺少 tool');
    assert.equal(typeof parsed.arguments, 'object', name + ' 缺少 arguments');
    assert.ok(parsed.tool === name || parsed.tool.endsWith('__' + name), name + ' 的示例工具名与键不一致');
  }
});

test('examples only name tools that exist, with the argument names the schemas require', () => {
  const byName = new Map(EXAMPLE_CALLS.map(([name, json]) => [name, JSON.parse(json).arguments]));
  // 真实 schema 里不存在的名字绝不能出现在示例中（否则等于教模型编工具）。
  assert.equal(byName.has('ops_read_files'), false);
  assert.equal(byName.has('ops_write_file'), false);
  assert.equal(byName.get('ops_bash').description.length > 0, true);
  assert.equal(byName.get('ops_bash').command.length > 0, true);
  assert.equal(byName.get('ops_glob').pattern.length > 0, true);
  assert.equal(byName.get('web_fetch').url.length > 0, true);
  assert.equal(byName.get('skill').name.length > 0, true);
  assert.equal(byName.get('qq_send_message').key.length > 0, true);
  assert.ok(Array.isArray(byName.get('qq_send_message').messages));
  // token 一律不该写进示例：桥接会自动补，写死反而会教它自己造令牌。
  for (const [, args] of byName) assert.equal('token' in args, false);
});
