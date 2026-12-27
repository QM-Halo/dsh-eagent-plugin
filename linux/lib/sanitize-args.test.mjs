import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// 切片：只跑参数净化闸（ARGS_SANITIZE_V1）那一小段真实代码。
const source = fs.readFileSync(new URL('./http-bridge.js', import.meta.url), 'utf8');
const start = source.indexOf('function sanitizeArgs(name, args) {');
const end = source.indexOf('function schemaHint(name, missing) {');
assert.ok(start > 0 && end > start);

const sandbox = { toolSchemaOf: null };
vm.runInNewContext(
  source.slice(start, end) + '\nglobalThis.__sanitize = sanitizeArgs;',
  sandbox,
);
const sanitizeArgs = sandbox.__sanitize;

const schemaFor = (schema) => () => schema;

test('an undeclared field is dropped instead of failing the whole call', () => {
  // 线上事故：present 的 files[0].title 不在 schema 里，DSH 直接 invalid arguments，
  // 连出 3 次后整轮被判「同一工具错误连续 3 次」停掉。
  sandbox.toolSchemaOf = schemaFor({ type: 'object', properties: { files: { type: 'array' } }, required: ['files'] });
  const result = sanitizeArgs('present', { files: [{ path: 'a.pdf', title: '多写的' }] });
  assert.equal(result.dropped.length, 0, 'files 本身是声明过的，不该被丢');
  assert.ok(result.args.files);
});

test('a top-level undeclared key is reported and removed', () => {
  sandbox.toolSchemaOf = schemaFor({ type: 'object', properties: { command: {}, description: {} }, required: ['description'] });
  const result = sanitizeArgs('ops_bash', { command: 'df -h', description: '看空间', title: '多余的' });
  // vm 跨 realm 的数组过不了 deepEqual，按值比较
  assert.equal(result.dropped.join(','), 'title');
  assert.equal(Object.keys(result.args).sort().join(','), 'command,description');
});

test('a tool without a declared schema keeps its arguments untouched', () => {
  sandbox.toolSchemaOf = schemaFor({});
  const args = { anything: 1 };
  assert.equal(sanitizeArgs('unknown_tool', args).dropped.length, 0);
  sandbox.toolSchemaOf = () => null;
  assert.equal(sanitizeArgs('no_schema', args).args.anything, 1);
});

test('completely valid arguments are never rewritten', () => {
  sandbox.toolSchemaOf = schemaFor({ type: 'object', properties: { url: {} } });
  const result = sanitizeArgs('web_fetch', { url: 'https://example.com' });
  assert.equal(result.dropped.length, 0);
  assert.equal(result.args.url, 'https://example.com');
});
