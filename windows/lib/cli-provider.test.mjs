import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSite } from './sites.js';
import { isCliSite } from './cli-provider.js';
import { OriginalEAgentContext } from './original-conversation.js';

test('opencode 站点是 cli 型，网页站点不是', () => {
  const cli = normalizeSite({ id: 'opencode' });
  assert.equal(cli.kind, 'cli');
  assert.equal(cli.provider, 'opencode');
  assert.equal(isCliSite(cli), true);
  assert.equal(isCliSite(normalizeSite({ id: 'doubao' })), false);
  assert.equal(isCliSite(null), false);
});

test('百宝箱不保留对话记忆，普通网页站点保留', () => {
  assert.equal(normalizeSite({ id: 'tbox' }).keepsConversation, false);
  assert.equal(normalizeSite({ id: 'deepseek' }).keepsConversation, true);
  assert.equal(normalizeSite({ id: 'doubao' }).visibleInSelector, true);
});

test('retainRecap 每轮都补上下文摘要（页面记不住时）', async () => {
  const memory = new OriginalEAgentContext();
  const sent = [];
  const context = {
    system: '',
    messages: [
      { role: 'user', content: '第一件事：把 A 改成 B' },
      { role: 'assistant', content: '好的，A 已改成 B' },
      { role: 'user', content: '现在做第二件事' },
    ],
  };
  const callbacks = {
    ensure: async () => ({ id: 'page-1' }),
    send: async (payload) => { sent.push(payload); return '收到'; },
    shouldAbort: () => false,
  };
  await memory.send({ agentId: 'recap', context, retainRecap: true }, callbacks);
  context.messages.push({ role: 'assistant', content: '第二件事做好了' });
  context.messages.push({ role: 'user', content: '再做第三件事' });
  await memory.send({ agentId: 'recap', context, retainRecap: true }, callbacks);
  assert.equal(sent.length, 2);
  assert.match(sent[1], /我们之前的对话要点/);
  assert.match(sent[1], /把 A 改成 B/);
});
