import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('./http-bridge.js', import.meta.url), 'utf8');
const start = source.indexOf('const META_TOOLS = new Set(');
const end = source.indexOf('const outputPages = new Map();', start);
assert.ok(start > 0 && end > start, 'session env section must exist in http-bridge.js');

function load() {
  const sandbox = {};
  vm.runInNewContext(`${source.slice(start, end)}; this.SESSION_ENV = SESSION_ENV; this.capture = captureSessionEnv; this.fill = autoFillArgs; this.META = META_TOOLS;`, sandbox);
  return sandbox;
}

test('__context is a meta tool', () => {
  assert.ok(load().META.has('__context'));
});

test('a 48-hex agent token is captured whole, not truncated to 32', () => {
  const env = load();
  const token = '0123456789abcdef0123456789abcdef0123456789abcdef';
  assert.equal(token.length, 48);
  env.capture(`【会话令牌】${token}（调用二代状态/发送工具时请在参数中带上此令牌）`);
  assert.equal(env.SESSION_ENV.token, token);
});

test('a 32-hex token still works', () => {
  const env = load();
  env.capture('【会话令牌】 0123456789abcdef0123456789abcdef');
  assert.equal(env.SESSION_ENV.token, '0123456789abcdef0123456789abcdef');
});

test('session key is captured from the wake prompt', () => {
  const env = load();
  env.capture('群聊 group:123456789 来了新消息');
  assert.equal(env.SESSION_ENV.key, 'group:123456789');
  env.capture('私聊 private：987654321');
  assert.equal(env.SESSION_ENV.key, 'private:987654321');
});

test('qq tools get token and key filled in automatically', () => {
  const env = load();
  env.capture(`group:123456789 【会话令牌】0123456789abcdef0123456789abcdef0123456789abcdef`);
  const args = { message: 'hi' };
  const filled = env.fill('mcp__snowluma__qq_send_message', args);
  assert.equal(Array.from(filled).sort().join(','), 'key,token');
  assert.equal(args.token, env.SESSION_ENV.token);
  assert.equal(args.key, 'group:123456789');
});

test('an explicit token from the model is never overwritten', () => {
  const env = load();
  env.capture(`【会话令牌】${'a'.repeat(48)}`);
  const args = { token: 'b'.repeat(48) };
  assert.equal(env.fill('mcp__snowluma__qq_send_private_message', args).length, 0);
  assert.equal(args.token, 'b'.repeat(48));
});

test('without a session token nothing is invented', () => {
  const env = load();
  const args = { userId: '987654321', message: 'hi' };
  assert.equal(env.fill('mcp__snowluma__qq_send_private_message', args).length, 0);
  assert.equal(args.token, undefined);
  assert.equal(args.key, undefined);
});

test('non-snowluma tools are left untouched', () => {
  const env = load();
  env.capture(`group:123456789 【会话令牌】${'a'.repeat(48)}`);
  const args = { path: 'x' };
  assert.equal(env.fill('ops_bash', args).length, 0);
  assert.equal(args.path, 'x');
  assert.equal(args.token, undefined);
});
