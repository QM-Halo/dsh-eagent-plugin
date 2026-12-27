import test from 'node:test';
import assert from 'node:assert/strict';
import * as sites from './sites.js';
import { EAgentLlmAdapter } from '../../../bundles/dsh-eagent-ui/index.js';

const { WebSiteAdapter } = await import('../../dsh-llm-web-providers/lib/adapter.js');
const ctx = { get: name => name === 'agents' ? { currentInitiator: () => ({ id: 'active-agent' }) } : undefined };

for (const site of ['deepseek', 'doubao', 'chatgpt', 'claude', 'gemini']) {
  test(`${site} uses the original EAgent adapter and unchanged capabilities`, async () => {
    const adapter = new WebSiteAdapter({ site, provider: `${site}-web`, displayName: site }, {}, ctx);
    assert.ok(adapter instanceof EAgentLlmAdapter);
    const model = await adapter.resolveModel(`${site}-web`, `${site}-web`);
    const original = await new EAgentLlmAdapter(ctx).resolveModel('eagent', 'eagent-web');
    assert.deepEqual(model.context, original.context);
    assert.equal(model.defaultMaxTokens, original.defaultMaxTokens);
    assert.deepEqual(model.inputModalities, original.inputModalities);
  });
}

test('web forwarding preserves messages, tools, attachments, cancellation and current agent', async () => {
  const adapter = new WebSiteAdapter({ site: 'doubao', provider: 'doubao-web' }, {}, ctx);
  let received;
  adapter.generate = async function* (options) { received = options; yield { type: 'text-delta', delta: 'reply' }; };
  const options = { model: 'doubao-web-think', messages: [{ role: 'user', content: 'long message'.repeat(10000) }], tools: [{ name: 'skill' }], signal: new AbortController().signal };
  for await (const event of adapter.stream(options)) assert.equal(event.delta, 'reply');
  assert.equal(received.eagentSiteId, 'doubao');
  assert.equal(received.eagentAgentId, 'active-agent');
  assert.equal(received.messages, options.messages);
  assert.equal(received.tools, options.tools);
  assert.equal(received.signal, options.signal);
});

test('request site selection preserves original transport and custom selectors', () => {
  assert.equal(typeof sites.selectRequestSite, 'function');
  const original = sites.normalizeConfig({ cdpPort: 9222, bridgeUrl: 'http://127.0.0.1:8788', replyTimeoutMs: 120000, activeSite: 'deepseek', sites: [{ id: 'deepseek' }, { id: 'doubao', inputSelector: '#custom-composer' }] });
  const result = sites.selectRequestSite(original, 'doubao');
  assert.equal(result.activeSite, 'doubao');
  assert.equal(result.inputSelector, '#custom-composer');
  assert.equal(result.cdpPort, original.cdpPort);
  assert.equal(result.replyTimeoutMs, original.replyTimeoutMs);
  assert.equal(original.activeSite, 'deepseek');
  assert.throws(() => sites.selectRequestSite(original, 'unknown-site'), /站点/);
});

test('cached pages must belong to the requested site origin', () => {
  assert.equal(typeof sites.pageMatchesSite, 'function');
  assert.equal(sites.pageMatchesSite({ url: 'https://chat.deepseek.com/a/chat/1' }, sites.SITE_PRESETS.doubao), false);
  assert.equal(sites.pageMatchesSite({ url: 'https://www.doubao.com/chat/1' }, sites.SITE_PRESETS.doubao), true);
  assert.equal(sites.pageMatchesSite({ url: 'https://www.doubao.com.evil.test/chat/' }, sites.SITE_PRESETS.doubao), false);
});
