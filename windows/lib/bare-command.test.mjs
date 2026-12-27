import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 只把 runAgent 内部那两段纯函数切出来跑，不需要整套桥接。
// 背景：网页模型会「把命令贴在 ```plaintext 代码块里」当执行，桥接必须认出来并要求它改成 ops_bash 调用；
// 又不能把正经贴出的示例代码（多行脚本、JSON、Python 片段）当成命令打回。
const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, 'http-bridge.js'), 'utf8');

function loadHelpers() {
  const start = source.indexOf('const bareCommandBlock = (text) => {');
  const end = source.indexOf('// 本轮真正派发出去的工具次数');
  assert.ok(start > 0 && end > start, '找不到 bareCommandBlock 切片');
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(`${source.slice(start, end)}\nthis.bareCommandBlock = bareCommandBlock;`, sandbox);
  return sandbox.bareCommandBlock;
}

const bareCommandBlock = loadHelpers();
const fence = (lang, body) => '```' + lang + '\n' + body + '\n```';

test('plaintext 代码块里的单条命令会被认出来', () => {
  const reply = '执行命令：\n' + fence('plaintext', 'node "E:\\qm\\deep seek workspace\\surfcore-main\\plugins\\surfcore\\tools\\bili.mjs" gamefeed --for gaming') + '\n等拿到候选之后我再挑选。';
  const found = bareCommandBlock(reply);
  assert.match(found, /^node "E:/);
});

test('无语言标记的命令块同样认出', () => {
  const found = bareCommandBlock(fence('', 'git status'));
  assert.equal(found, 'git status');
});

test('盘符路径开头的命令也认', () => {
  const found = bareCommandBlock(fence('cmd', 'D:\\tools\\run.bat --now'));
  assert.equal(found, 'D:\\tools\\run.bat --now');
});

test('多行脚本不当成待执行命令', () => {
  assert.equal(bareCommandBlock(fence('bash', 'npm install\nnpm run build\nnpm test\nnpm publish')), '');
});

test('JSON 与 Python 片段不当成待执行命令', () => {
  assert.equal(bareCommandBlock(fence('json', '{"a":1}')), '');
  assert.equal(bareCommandBlock(fence('python', 'print(1)')), '');
});

test('普通讲解性回复不触发', () => {
  assert.equal(bareCommandBlock('这段代码用 bash 跑就行，命令是 npm test。'), '');
});
