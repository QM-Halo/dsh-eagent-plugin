import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { CdpSession } from './cdp-bridge.js';

// 假 socket：respondDelay 毫秒后回一条结果（respondDelay=null 表示永不回）
function fakeSocket({ respondDelay = 0 } = {}) {
  const socket = new EventEmitter();
  socket.readyState = 0;
  socket.terminate = () => { socket.readyState = 3; setImmediate(() => socket.emit('close')); };
  socket.send = (data, callback) => {
    const command = JSON.parse(data);
    callback();
    if (respondDelay === null) return;
    setTimeout(() => {
      socket.emit('message', JSON.stringify({ id: command.id, result: { result: { value: 'ok' } } }));
    }, respondDelay);
  };
  queueMicrotask(() => { socket.readyState = 1; socket.emit('open'); });
  return socket;
}

function session(options, socketOptions) {
  const created = new CdpSession('ws://127.0.0.1:9222/test', {
    socketFactory: () => fakeSocket(socketOptions),
    retryDelayMs: 0,
    ...options,
  });
  return created;
}

test('a single CDP command can override the session timeout', async () => {
  const cdp = session({ timeoutMs: 60000 }, { respondDelay: null });
  await cdp.connect();
  const started = Date.now();
  await assert.rejects(cdp.send('Runtime.evaluate', {}, 40), { code: 'CDP_COMMAND_TIMEOUT' });
  assert.ok(Date.now() - started < 5000, 'per-call timeout must win over the 60s default');
  cdp.close();
});

test('state reads give the page a much longer deadline than other commands', async () => {
  const cdp = session({ timeoutMs: 10 }, { respondDelay: 60 });
  await cdp.connect();
  // 普通命令用会话级 10ms：页面 60ms 才回就一定超时。
  await assert.rejects(cdp.evaluate('1'), { code: 'CDP_COMMAND_TIMEOUT' });
  // evaluateRead 默认至少 20 秒，同样 60ms 的页面应当读得到。
  assert.equal(await cdp.evaluateRead('1'), 'ok');
  cdp.close();
});

test('an explicit read timeout still applies when the caller passes one', async () => {
  const cdp = session({ timeoutMs: 60000 }, { respondDelay: null });
  await cdp.connect();
  await assert.rejects(cdp.evaluateRead('1', { timeoutMs: 30 }), { code: 'CDP_COMMAND_TIMEOUT' });
  cdp.close();
});
