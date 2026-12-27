import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('./http-bridge.js', import.meta.url), 'utf8');
const start = source.indexOf('async function newPage(');
const end = source.indexOf('\nasync function ensurePage', start);
let implementation;
try { implementation = await import('./web-page-lifecycle.js'); }
catch (error) { if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error; }

function harness({ acceptedTimeout = false, noTarget = false, unavailable = false } = {}) {
  const calls = [];
  const targets = [{ id: 'unrelated', url: 'https://chat.deepseek.com/a/chat/s/user-history', webSocketDebuggerUrl: 'ws://unrelated' }];
  const dependencies = {
    version: async () => { if (unavailable) throw Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' }); return { webSocketDebuggerUrl: 'ws://browser' }; },
    targets: async () => targets,
    delay: async () => {},
    session: address => ({
      connect: async () => {}, close: () => {},
      send: async (method, params) => {
        calls.push({ method, params, address });
        if (method === 'Target.createTarget') {
          if (!noTarget) targets.push({ id: 'owned', url: params.url, webSocketDebuggerUrl: 'ws://owned' });
          if (acceptedTimeout || noTarget) throw new Error('create timed out');
          return { targetId: 'owned' };
        }
        return {};
      },
    }),
  };
  const create = vm.runInNewContext(`${source.slice(start, end)}; newPage`, {
    loopbackFetch: async () => ({ ok: false, status: 500 }), AbortSignal,
    ownedPageIds: new Set(),
    // newPage 建完会先认领归属（sessionPages）再回收同站点残留页，这两个符号现在被引用
    AGENT: { agentId: '', running: false }, sessionPages: new Map(),
    // PAGE_REAP_V1：newPage 建完会 touchPage(page.id)，回收时用 protectedLivePages() 判断谁还在用
    touchPage: () => {}, protectedLivePages: () => new Set(),
    reapSitePages: () => {},
    createOwnedPage: (port, url) => implementation.createOwnedPage(port, url, dependencies),
  });
  return { create, calls };
}

test('creates its own marked target and navigates only that target', async () => {
  const scenario = harness();
  const page = await scenario.create(9222, 'https://chat.deepseek.com');
  assert.equal(page?.id, 'owned');
  assert.ok(scenario.calls[0].params.url.startsWith('about:blank#eagent-'));
  assert.equal(scenario.calls[0].params.background, true);
  assert.equal(scenario.calls.at(-1).address, 'ws://owned');
  assert.equal(scenario.calls.at(-1).params.url, 'https://chat.deepseek.com');
});

test('an accepted creation with a lost reply is recovered without creating another tab', async () => {
  const scenario = harness({ acceptedTimeout: true });
  assert.equal((await scenario.create(9222, 'https://chat.deepseek.com'))?.id, 'owned');
  assert.equal(scenario.calls.filter(call => call.method === 'Target.createTarget').length, 1);
});

test('creation failure exposes the cause and never reuses unrelated conversations', async () => {
  const scenario = harness({ noTarget: true });
  await assert.rejects(scenario.create(9222, 'https://chat.deepseek.com'), /create timed out/);
  assert.equal(scenario.calls.filter(call => call.method === 'Page.navigate').length, 0);
});

test('browser connection failures keep their diagnostic code', async () => {
  const scenario = harness({ unavailable: true });
  await assert.rejects(scenario.create(9222, 'https://chat.deepseek.com'), /ECONNREFUSED/);
  assert.equal(scenario.calls.length, 0);
});
