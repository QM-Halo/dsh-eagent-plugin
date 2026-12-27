import test from 'node:test';
import assert from 'node:assert/strict';
import * as lifecycle from './web-page-lifecycle.js';
import { SITE_PRESETS } from './sites.js';

for (const site of Object.values(SITE_PRESETS)) {
  test(`${site.id} shortcut opens the website without waiting for its remote content`, async () => {
    const calls = [];
    const result = await lifecycle.openSiteShortcut(9222, site, {
      targets: async () => [],
      version: async () => ({ webSocketDebuggerUrl: 'ws://browser' }),
      session: address => ({ connect: async () => {}, close: () => {}, send: async (method, params) => {
        calls.push({ address, method, params });
        return { targetId: 'shortcut' };
      } }),
    });
    assert.equal(result.id, 'shortcut');
    assert.deepEqual(calls, [{ address: 'ws://browser', method: 'Target.createTarget', params: { url: site.url, background: false } }]);
  });
}

test('a shortcut activates the existing site tab without changing its draft or navigating', async () => {
  const calls = [];
  const page = { id: 'existing', type: 'page', url: 'https://www.doubao.com/chat/42', webSocketDebuggerUrl: 'ws://page' };
  const result = await lifecycle.openSiteShortcut(9222, SITE_PRESETS.doubao, {
    targets: async () => [page],
    session: address => ({ connect: async () => {}, close: () => {}, send: async (method, params) => { calls.push({ address, method, params }); } }),
  });
  assert.equal(result.id, page.id);
  assert.deepEqual(calls.map(call => call.method), ['Page.bringToFront']);
});
