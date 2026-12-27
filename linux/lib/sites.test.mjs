import test from 'node:test';
import assert from 'node:assert/strict';
import { SITE_FIELDS, SITE_PRESETS, activeSite, legacySite, normalizeConfig, normalizeSite, removeSite, upsertSite } from './sites.js';

test('presets cover every supported web model', () => {
  assert.deepEqual(Object.keys(SITE_PRESETS).sort(), ['chatgpt', 'claude', 'deepseek', 'doubao', 'gemini', 'opencode', 'tbox']);
  assert.ok(SITE_FIELDS.includes('userMessageSelector'));
});

test('tbox preset points at the coding chat and uses the antd sender', () => {
  const t = SITE_PRESETS.tbox;
  assert.equal(t.pageKeyword, 'b.tbox.cn');
  assert.match(t.inputSelector, /contenteditable/);
  assert.equal(t.sendVia, 'button');
  assert.match(t.sendButtonSelector, /ant-btn-circle/);
  assert.match(t.replySelector, /agentMessage/);
  assert.match(t.messageSelector, /userMessage/);
});

test('normalizeSite defaults', () => {
  const s = normalizeSite({ id: 'x', url: 'https://chatgpt.com' });
  assert.equal(s.sendVia, 'enter');
  assert.equal(s.enabled, true);
  assert.equal(s.pageKeyword, 'chatgpt.com');
});

test('normalizeSite uses preset', () => {
  const s = normalizeSite({ id: 'claude' });
  assert.equal(s.url, SITE_PRESETS.claude.url);
});

test('doubao preset targets its contenteditable editor', () => {
  assert.match(SITE_PRESETS.doubao.inputSelector, /contenteditable/);
  assert.equal(normalizeSite({ id: 'doubao' }).inputSelector, SITE_PRESETS.doubao.inputSelector);
});

test('doubao submits with its actual enabled send button', () => {
  assert.equal(SITE_PRESETS.doubao.sendVia, 'button');
  assert.equal(SITE_PRESETS.doubao.sendButtonSelector, '[data-testid="chat_input_send_button"]');
});

test('saved legacy Doubao wrapper selectors migrate to message text selectors', () => {
  const site = normalizeSite({ id: 'doubao', replySelector: '[data-testid="receive_message"]', messageSelector: '[data-testid="send_message"],[data-testid="receive_message"]', userMessageSelector: '[data-testid="send_message"]' });
  for (const key of ['replySelector', 'messageSelector', 'userMessageSelector']) assert.equal(site[key], SITE_PRESETS.doubao[key]);
});

test('Doubao selector migration preserves custom selector configurations', () => {
  const site = normalizeSite({ id: 'doubao', replySelector: '#custom-answer', messageSelector: '[data-testid="send_message"],[data-testid="receive_message"]', userMessageSelector: '[data-testid="send_message"]' });
  assert.equal(site.replySelector, '#custom-answer');
  assert.equal(site.messageSelector, '[data-testid="send_message"],[data-testid="receive_message"]');
});

test('legacySite migrates flat config', () => {
  const s = legacySite({ deepseekUrl: 'https://example.com/chat', inputSelector: '#q' });
  assert.equal(s.url, 'https://example.com/chat');
  assert.equal(s.inputSelector, '#q');
});

test('normalizeConfig backfills flat keys', () => {
  const cfg = normalizeConfig({ sites: [{ id: 'chatgpt' }], activeSite: 'chatgpt' });
  assert.equal(cfg.sites.length, 1);
  assert.equal(cfg.deepseekUrl, SITE_PRESETS.chatgpt.url);
});

test('normalizeConfig falls back on unknown activeSite', () => {
  const cfg = normalizeConfig({ sites: [{ id: 'deepseek' }, { id: 'gemini' }], activeSite: 'nope' });
  assert.equal(cfg.activeSite, 'deepseek');
});

test('normalizeConfig exposes the selected bridge adapter aliases', () => {
  const cfg = normalizeConfig({ sites: [{ id: 'doubao' }], activeAdapter: 'doubao' });
  assert.equal(cfg.activeSite, 'doubao');
  assert.equal(cfg.activeAdapter, 'doubao');
  assert.equal(cfg.bridgeAdapter, 'doubao');
});

test('activeSite works on raw and normalized config', () => {
  assert.equal(activeSite({ sites: [{ id: 'gemini' }], activeSite: 'gemini' }).id, 'gemini');
});

test('upsertSite appends then updates in place', () => {
  const base = { sites: [{ id: 'deepseek' }], activeSite: 'deepseek' };
  const added = upsertSite(base, { id: 'chatgpt', name: 'GPT' });
  assert.equal(added.sites.length, 2);
  assert.equal(added.sites[1].id, 'chatgpt');
  const updated = upsertSite(added, { id: 'deepseek', name: 'DS2' });
  assert.equal(updated.sites.length, 2);
  assert.equal(updated.sites[0].name, 'DS2');
});

test('upsertSite starts from legacy flat config', () => {
  const next = upsertSite({ deepseekUrl: 'https://chat.deepseek.com' }, { id: 'gemini' });
  assert.equal(next.sites.length, 2);
  assert.equal(next.sites[0].id, 'default');
});

test('removeSite reassigns active and keeps last site', () => {
  const cfg = { sites: [{ id: 'deepseek' }, { id: 'claude' }], activeSite: 'deepseek' };
  const next = removeSite(cfg, 'deepseek');
  assert.equal(next.sites.length, 1);
  assert.equal(next.activeSite, 'claude');
  const refused = removeSite({ sites: [{ id: 'claude' }], activeSite: 'claude' }, 'claude');
  assert.equal(refused.sites.length, 1);
  assert.ok(refused.error);
});
