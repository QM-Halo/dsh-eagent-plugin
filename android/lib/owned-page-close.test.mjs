import test from 'node:test';
import assert from 'node:assert/strict';
import * as lifecycle from './web-page-lifecycle.js';
import { JSDOM } from 'jsdom';

function harness({ draft = '', generating = false, staysOpen = false } = {}) {
  const calls = [];
  let closed = false;
  return { calls, dependencies: {
    targets: async () => closed && !staysOpen ? [] : [{ id: 'old', type: 'page', url: 'https://chat.deepseek.com/a/chat/s/old', webSocketDebuggerUrl: 'ws://old' }],
    version: async () => ({ webSocketDebuggerUrl: 'ws://browser' }),
    delay: async () => {},
    session: address => ({ connect: async () => {}, close: () => {}, evaluate: async () => ({ draft, generating }), send: async (method, params) => { calls.push({ address, method, params }); closed = true; return { success: true }; } }),
  } };
}

test('cleanup closes only owned retired page, not current or unrelated tabs', async () => {
  const scenario = harness();
  const scope = { ownedIds: new Set(['old']), protectedIds: new Set(['current']) };
  assert.equal(await lifecycle.closeOwnedPage(9222, 'unrelated', scope, scenario.dependencies), false);
  assert.equal(await lifecycle.closeOwnedPage(9222, 'current', scope, scenario.dependencies), false);
  assert.equal(await lifecycle.closeOwnedPage(9222, 'old', scope, scenario.dependencies), true);
  assert.equal(scenario.calls.length, 1);
  assert.deepEqual(scenario.calls[0].params, { targetId: 'old' });
});

test('cleanup retains pages with drafts or active generation', async () => {
  for (const state of [{ draft: 'unsent text' }, { generating: true }]) {
    const scenario = harness(state);
    assert.equal(await lifecycle.closeOwnedPage(9222, 'old', { ownedIds: new Set(['old']), protectedIds: new Set() }, scenario.dependencies), false);
    assert.equal(scenario.calls.length, 0);
  }
});

test('closure acknowledgement alone does not claim the old tab has disappeared', async () => {
  const scenario = harness({ staysOpen: true });
  assert.equal(await lifecycle.closeOwnedPage(9222, 'old', { ownedIds: new Set(['old']), protectedIds: new Set() }, scenario.dependencies), false);
});

test('retired rich editor pages keep unsent drafts', async () => {
  const scenario = harness();
  const dom = new JSDOM('<div contenteditable="true">Unsent user draft</div>', { runScripts: 'outside-only' });
  const session = scenario.dependencies.session;
  scenario.dependencies.session = address => ({ ...session(address), evaluate: async expression => dom.window.eval(expression) });
  try {
    const closed = await lifecycle.closeOwnedPage(9222, 'old', { ownedIds: new Set(['old']), protectedIds: new Set() }, scenario.dependencies, { inputSelector: '[contenteditable]' });
    assert.equal(closed, false);
    assert.equal(scenario.calls.length, 0);
  } finally { dom.window.close(); }
});
