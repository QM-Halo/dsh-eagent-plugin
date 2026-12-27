import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';

const source = fs.readFileSync(new URL('../../../bundles/dsh-eagent-ui/index.js', import.meta.url), 'utf8');
const start = source.indexOf('function registerBridgeProxy(');
const end = source.indexOf('\nexport function apply', start);

async function invoke(route, method = 'POST', startupError = '') {
  const events = [];
  let handler;
  const register = vm.runInNewContext(`${source.slice(start, end)}; registerBridgeProxy`, {
    BRIDGE_PROXY_ROUTE: '/dsh-eagent-ui/bridge', BRIDGE_URL: 'http://127.0.0.1:8788',
    AbortController, Buffer, URL,
    ensureBridge: async () => { events.push('startup'); if (startupError) throw new Error(startupError); },
    fetch: async () => { events.push('forward'); return Response.json({ ok: true }); },
  });
  // 插件会注册两个 prefix：/dsh-eagent-ui/bridge（真正转发）和 /status。
  // 这里只能抓前者，否则抓到最后注册的 /status handler（它不启动桥接）。
  register({ get: () => ({ register: options => { if (options.path === '/dsh-eagent-ui/bridge') handler = options.handler; return () => {}; } }), effect: () => {} });
  const request = Readable.from(method === 'POST' ? [Buffer.from('{}')] : []);
  Object.assign(request, { url: '/dsh-eagent-ui/bridge' + route, method, headers: {} });
  const response = new EventEmitter();
  Object.assign(response, { headersSent: false, writableEnded: false, body: '', writeHead(status) { this.status = status; this.headersSent = true; }, write(chunk) { this.body += chunk.toString(); }, end(chunk = '') { this.body += chunk.toString(); this.writableEnded = true; } });
  await handler(request, response);
  return { events, response };
}

for (const route of ['/start', '/start-browser']) {
  test(`${route} starts the missing bridge before forwarding the browser request`, async () => {
    const result = await invoke(route);
    assert.deepEqual(result.events, ['startup', 'forward']);
    assert.equal(result.response.status, 200);
  });
}

test('reading configuration does not start a background process', async () => {
  assert.deepEqual((await invoke('/config', 'GET')).events, ['forward']);
});

test('startup failure is reported without forwarding an unavailable request', async () => {
  const result = await invoke('/start', 'POST', 'bridge startup failed');
  assert.deepEqual(result.events, ['startup']);
  assert.equal(result.response.status, 502);
  assert.ok(result.response.body.includes('bridge startup failed'));
});

function startupHarness(probe, spawnBridge) {
  const helperStart = source.indexOf('let bridgeStartup = null;');
  const helperEnd = source.indexOf('\n/* ---', helperStart);
  let now = 0;
  return vm.runInNewContext(`${source.slice(helperStart, helperEnd)}; ensureBridge`, {
    probe, spawnBridge, BRIDGE_PORT: 8788,
    Date: { now: () => { now += 1000; return now; } },
    setTimeout: callback => callback(),
  });
}

test('concurrent startup requests share one spawn and wait for readiness', async () => {
  let probes = 0;
  let spawns = 0;
  const ensure = startupHarness(async () => ++probes >= 3, () => { spawns++; return { started: true }; });
  await Promise.all([ensure(), ensure(), ensure()]);
  assert.equal(spawns, 1);
  assert.equal(probes, 3);
});

test('a running bridge is reused without spawning', async () => {
  let spawns = 0;
  const ensure = startupHarness(async () => true, () => { spawns++; });
  await ensure();
  assert.equal(spawns, 0);
});

test('readiness timeout is bounded and a later click can retry startup', async () => {
  let ready = false;
  let spawns = 0;
  const ensure = startupHarness(async () => ready, () => { spawns++; return { started: true }; });
  await assert.rejects(ensure(), /未就绪/);
  ready = true;
  await ensure();
  assert.equal(spawns, 1);
});

test('client keeps the host startup route when the bridge itself is offline', async () => {
  const client = fs.readFileSync(new URL('../../../bundles/dsh-eagent-ui/client.js', import.meta.url), 'utf8');
  const requests = [];
  const api = vm.runInNewContext(`${client.slice(client.indexOf('const BRIDGE_DIRECT'), client.indexOf('const draftStore'))}; api`, {
    fetch: async (url, options) => {
      requests.push(url);
      return options.method === 'GET'
        ? Response.json({ ok: false, error: 'bridge proxy failed: fetch failed' }, { status: 502 })
        : Response.json({ ok: true });
    },
  });
  await api('/start', { method: 'POST', body: {} });
  assert.equal(requests[1], '/dsh-eagent-ui/bridge/start');
});
