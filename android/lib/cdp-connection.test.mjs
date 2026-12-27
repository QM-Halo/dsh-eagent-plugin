import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import vm from 'node:vm';
import { httpJson, CdpSession } from './cdp-bridge.js';

test('CDP page-list reads recover from transient EACCES before returning data', async () => {
  let attempts = 0;
  const result = await httpJson('http://127.0.0.1:9222/json/list', 3000, { delayMs: 0, fetcher: async () => {
    attempts += 1;
    if (attempts < 3) throw Object.assign(new Error('connect EACCES'), { code: 'EACCES' });
    return Response.json([{ id: 'existing-page' }]);
  } });
  assert.equal(attempts, 3);
  assert.equal(result[0].id, 'existing-page');
});

test('persistent connection failure is bounded and HTTP rejection is not retried', async () => {
  let attempts = 0;
  await assert.rejects(httpJson('http://127.0.0.1:9222/json/list', 3000, { delayMs: 0, fetcher: async () => {
    attempts += 1;
    throw Object.assign(new Error('connect EACCES'), { code: 'EACCES' });
  } }), { code: 'EACCES' });
  assert.equal(attempts, 6);
  attempts = 0;
  await assert.rejects(httpJson('http://127.0.0.1:9222/json/list', 3000, { delayMs: 0, fetcher: async () => {
    attempts += 1;
    return new Response('denied', { status: 403 });
  } }), /CDP HTTP 403/);
  assert.equal(attempts, 1);
});

function sockets({ failures = 0, code = 'EACCES', respond = true } = {}) {
  let connections = 0;
  const commands = [];
  const factory = () => {
    connections += 1;
    const failure = connections <= failures;
    const socket = new EventEmitter();
    socket.readyState = 0;
    socket.terminate = () => { socket.readyState = 3; setImmediate(() => socket.emit('close')); };
    socket.send = (data, callback) => {
      const command = JSON.parse(data);
      commands.push(command);
      callback();
      if (respond) setImmediate(() => socket.emit('message', JSON.stringify({ id: command.id, result: { ok: true } })));
    };
    queueMicrotask(() => {
      if (failure) socket.emit('error', Object.assign(new Error('connection failure'), { code }));
      else { socket.readyState = 1; socket.emit('open'); }
    });
    return socket;
  };
  return { factory, commands, connections: () => connections };
}

test('WebSocket handshake retries do not replay commands or retain failed connections', async () => {
  const scenario = sockets({ failures: 2 });
  const session = new CdpSession('ws://127.0.0.1:9222/test', { socketFactory: scenario.factory, retryDelayMs: 0 });
  try {
    await session.connect();
    assert.equal(scenario.connections(), 3);
    assert.equal((await session.send('Runtime.evaluate', { expression: '1' })).ok, true);
    assert.equal(scenario.commands.length, 1);
  } finally { session.close(); }
});

test('ambiguous command timeouts and non-connection failures are not retried', async () => {
  const scenario = sockets({ respond: false });
  const session = new CdpSession('ws://127.0.0.1:9222/test', { socketFactory: scenario.factory, timeoutMs: 15, retryDelayMs: 0 });
  try {
    await session.connect();
    await assert.rejects(session.send('Runtime.evaluate', { expression: 'submit()' }), /超时/);
    assert.equal(scenario.connections(), 1);
    assert.equal(scenario.commands.length, 1);
  } finally { session.close(); }
  const denied = sockets({ failures: 3, code: 'UNAUTHORIZED' });
  await assert.rejects(new CdpSession('ws://127.0.0.1:9222/test', { socketFactory: denied.factory, retryDelayMs: 0 }).connect(), { code: 'UNAUTHORIZED' });
  assert.equal(denied.connections(), 1);
});

test('connection retries recover beyond the previous three-attempt limit', async () => {
  const scenario = sockets({ failures: 4 });
  const session = new CdpSession('ws://127.0.0.1:9222/test', { socketFactory: scenario.factory, retryDelayMs: 0 });
  try { await session.connect(); assert.equal(scenario.connections(), 5); }
  finally { session.close(); }
});

test('read reconnect resumes the same target without resubmitting the message', async () => {
  const addresses = [];
  const commands = [];
  let dropped = false;
  let restored = 0;
  const socketFactory = address => {
    addresses.push(address);
    const socket = new EventEmitter();
    socket.readyState = 0;
    socket.terminate = () => { socket.readyState = 3; queueMicrotask(() => socket.emit('close')); };
    socket.send = (data, callback) => {
      const command = JSON.parse(data);
      commands.push(command.params.expression);
      callback();
      if (command.params.expression === 'read-pending-request' && !dropped) {
        dropped = true;
        socket.terminate();
      } else queueMicrotask(() => socket.emit('message', JSON.stringify({ id: command.id, result: { result: { value: 'same-request-reply' } } })));
    };
    queueMicrotask(() => { socket.readyState = 1; socket.emit('open'); });
    return socket;
  };
  const session = new CdpSession('ws://127.0.0.1:9222/devtools/page/original', { socketFactory, retryDelayMs: 0 });
  try {
    await session.connect();
    await session.evaluate('submit-once');
    const reply = await session.evaluateRead('read-pending-request', { onReconnect: () => { restored++; } });
    assert.equal(reply, 'same-request-reply');
    assert.deepEqual(commands, ['submit-once', 'read-pending-request', 'read-pending-request']);
    assert.equal(restored, 1);
    assert.equal(new Set(addresses).size, 1);
  } finally { session.close(); }
});

test('read reconnect respects manual stop and does not retry script errors', async () => {
  const session = new CdpSession('ws://127.0.0.1:9222/test');
  let reconnects = 0;
  session.connect = async () => { reconnects++; return session; };
  await assert.rejects(session.evaluateRead('read', { shouldAbort: () => true }), { code: 'ABORTED' });
  session.evaluate = async () => { throw new Error('page script failed'); };
  await assert.rejects(session.evaluateRead('read'), /page script failed/);
  assert.equal(reconnects, 0);
});

test('preparing a background page uses emulation without activating its window', async () => {
  const source = fs.readFileSync(new URL('./http-bridge.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function ensurePageVisible(');
  const end = source.indexOf('async function cdpSend(', start);
  const prepare = vm.runInNewContext(`${source.slice(start, end)}; ensurePageVisible`);
  const calls = [];
  await prepare({ send: async (method, params) => calls.push({ method, params }), evaluate: async () => ({ width: 1280, height: 800 }) });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'Emulation.setFocusEmulationEnabled');
  assert.equal(calls[0].params.enabled, true);
  assert.ok(!source.slice(start, end).includes('Page.bringToFront'));
  assert.ok(!source.slice(start, end).includes('/json/activate/'));
});

test('a minimized zero-size viewport gets background dimensions without window activation', async () => {
  const source = fs.readFileSync(new URL('./http-bridge.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function ensurePageVisible(');
  const end = source.indexOf('async function cdpSend(', start);
  const prepare = vm.runInNewContext(`${source.slice(start, end)}; ensurePageVisible`);
  const calls = [];
  await prepare({ send: async (method, params) => calls.push({ method, params }), evaluate: async () => ({ width: 0, height: 0 }) });
  const viewport = calls.find(call => call.method === 'Emulation.setDeviceMetricsOverride');
  assert.ok(viewport);
  assert.ok(viewport.params.width >= 1024 && viewport.params.height >= 700);
  assert.ok(!calls.some(call => /activate|bringToFront|setWindowBounds/i.test(call.method)));
});

for (const condition of ['connected', 'ECONNREFUSED', 'EACCES']) {
  test(`browser startup only opens a window when no browser is listening: ${condition}`, async () => {
    const source = fs.readFileSync(new URL('./http-bridge.js', import.meta.url), 'utf8');
    const start = source.indexOf('async function startEAgent(');
    const end = source.indexOf('function stopEAgent(', start);
    let launches = 0;
    const startup = vm.runInNewContext(`${source.slice(start, end)}; startEAgent`, {
      loadConfig: () => ({ cdpPort: 9222 }), lastError: '',
      listTargets: async () => { if (condition !== 'connected') throw Object.assign(new Error(condition), { code: condition }); return []; },
      startBrowser: () => { launches++; return 'chrome'; },
    });
    const mode = await startup({});
    assert.equal(launches, condition === 'ECONNREFUSED' ? 1 : 0);
    assert.equal(mode, condition === 'EACCES' ? null : 'browser');
  });
}
