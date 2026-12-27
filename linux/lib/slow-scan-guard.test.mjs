// 整盘扫描闸（SLOW_SCAN_GUARD_V1）的回归测试。
//
// 为什么要有：2026-11-16 一次真实超时——模型为了找「C 盘那份 EAgent 说明 txt」，先
// ops_glob "C:/**/Eagent.txt"、再 find /c -maxdepth 4、再 ls /c/、再 for 循环挨目录试，
// 9 次调用之后撞上「等待网页完整回复超时」。闸门的作用不是「禁止搜索」，而是把「整卷
// 递归」这种花最多时间拿最少信息的写法，换成「已知路径直接读」。
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(path.join(here, 'http-bridge.js'), 'utf8');

function loadGuard() {
  const start = source.indexOf('const KNOWN_PATHS = [');
  const end = source.indexOf('function dshToolsSection() {');
  assert.ok(start > 0 && end > start, '在 http-bridge.js 里找不到整盘扫描闸的代码块');
  const slice = source.slice(start, end);
  const sandbox = {};
  vm.runInNewContext(`${slice}\n;globalThis.__out = { KNOWN_PATHS, isWholeDriveScan, slowScanHint };`, sandbox);
  return sandbox.__out;
}

const { KNOWN_PATHS, isWholeDriveScan, slowScanHint } = loadGuard();

test('盘符根 + 递归通配算整盘扫描', () => {
  assert.equal(isWholeDriveScan('ops_glob', { pattern: 'C:/**/Eagent.txt' }), true);
  assert.equal(isWholeDriveScan('ops_glob', { pattern: 'C:\\**\\*.txt' }), true);
  assert.equal(isWholeDriveScan('ops_glob', { pattern: 'C:**' }), true);
  assert.equal(isWholeDriveScan('ops_glob', { pattern: '/**' }), true);
});

test('pattern 是数组时任意一条命中就算', () => {
  assert.equal(isWholeDriveScan('ops_glob', { pattern: ['C://Eagent.txt', 'C:/**/*.txt'] }), true);
  assert.equal(isWholeDriveScan('ops_glob', { pattern: ['C://Eagent.txt', 'C:/tmp/*.txt'] }), false);
});

test('具体目录下的递归通配不算整盘', () => {
  assert.equal(isWholeDriveScan('ops_glob', { pattern: 'C:/Users/example/.dsh/**/*.txt' }), false);
  assert.equal(isWholeDriveScan('ops_glob', { pattern: '/home/example/workspace/**/*.md' }), false);
});

test('find /c 没写 maxdepth，或深度 >= 4，算整盘', () => {
  assert.equal(isWholeDriveScan('ops_bash', { command: 'find /c -iname "e*"' }), true);
  assert.equal(isWholeDriveScan('ops_bash', { command: 'find /c -maxdepth 4 -iname "e*"' }), true);
  assert.equal(isWholeDriveScan('ops_bash', { command: 'find "C:/" -maxdepth 6 -name x' }), true);
});

test('find 限了浅深度不拦', () => {
  assert.equal(isWholeDriveScan('ops_bash', { command: 'find /c -maxdepth 2 -iname "*.txt"' }), false);
  assert.equal(isWholeDriveScan('ops_bash', { command: 'find /c -maxdepth 1 -type d' }), false);
});

test('ls /c/ 这种浅层列举不拦，dir /s C:\\ 拦', () => {
  assert.equal(isWholeDriveScan('ops_bash', { command: 'ls /c/ 2>/dev/null; echo "----up"' }), false);
  assert.equal(isWholeDriveScan('ops_bash', { command: 'dir /s C:\\' }), true);
  assert.equal(isWholeDriveScan('ops_pwsh', { command: 'Get-ChildItem -Path C:\\ -Recurse -Filter *.txt' }), true);
});

test('无关工具与空参数不受影响', () => {
  assert.equal(isWholeDriveScan('ops_inspect_local_file', { path: 'C:/x/y.txt' }), false);
  assert.equal(isWholeDriveScan('ops_glob', {}), false);
  assert.equal(isWholeDriveScan('ops_bash', { command: 'node bili.mjs recon BV1bAWn6NEpr' }), false);
  assert.equal(slowScanHint('ops_read_files', { path: 'C:/a.txt' }), '');
});

test('拦下时给出的提示里有已知路径和更省的写法', () => {
  const hint = slowScanHint('ops_glob', { pattern: 'C:/**/Eagent.txt' });
  assert.ok(hint.includes('整盘扫描已拦下'), hint);
  assert.ok(hint.includes('EAgent_结构与原理.txt'), '要给出 EAgent 说明文件的绝对路径');
  assert.ok(hint.includes('maxdepth'), '要给出限深度的写法');
  assert.ok(hint.includes('ops_inspect_local_file'), '要提示已知路径直接读内容');
  for (const [, p] of KNOWN_PATHS) assert.ok(hint.includes(p), `提示里缺已知路径 ${p}`);
});
