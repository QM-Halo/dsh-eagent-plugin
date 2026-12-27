import test from 'node:test';
import assert from 'node:assert/strict';
import { EAgentLlmAdapter } from '../../../bundles/dsh-eagent-ui/index.js';
import { webRequestContent } from './request-content.js';

const user = content => ({ role: 'user', source: { kind: 'user' }, content });
const directive = user('You are now acting as a compaction engine for this AI coding assistant.');
const checkpoint = content => ({ role: 'user', source: { kind: 'compact-checkpoint' }, content });

async function compact(messages, options = {}) {
  const adapter = new EAgentLlmAdapter({});
  const events = [];
  for await (const event of adapter.generate({ purpose: 'compaction', maxTokens: 8192, messages: [...messages, directive], ...options })) events.push(event);
  assert.equal(events.at(-1).reason.kind, 'stop');
  assert.ok(!events.some(event => event.blockType === 'tool-call'));
  return events.filter(event => event.type === 'text-delta').map(event => event.text).join('');
}

test('host compaction succeeds offline and preserves goals, corrections and result provenance', async () => {
  const text = await compact([user('实现网页 TASK_GOAL，禁止修改配置'),
    user('地址改成新桥街，不是旧桥街'),
    { role: 'assistant', content: [{ type: 'tool-call', id: 'read-1', name: 'read', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'read-1', isError: false, content: 'READ_OK C:/project/app.js' },
    { role: 'assistant', content: '下一步 VERIFY_PENDING，尚未验证' },
  ]);
  assert.match(text, /TASK_GOAL/);
  assert.match(text, /新桥街/);
  assert.match(text, /read-1/);
  assert.match(text, /READ_OK/);
  assert.match(text, /VERIFY_PENDING/);
  assert.ok(!text.includes('You are now acting as a compaction engine'));
});

test('repeated host compaction replaces its prior checkpoint with bounded state', async () => {
  let text = await compact([user('ORIGINAL_GOAL 保留配置'), { role: 'tool', content: 'output'.repeat(20000) }]);
  for (let turn = 0; turn < 60; turn += 1) {
    text = await compact([checkpoint(`prefix\n<compacted-summary>\n${text}\n</compacted-summary>`), user('继续'),
      { role: 'tool', toolCallId: `call-${turn}`, content: `VERIFIED_${turn}\n` + 'data'.repeat(20000) },
      { role: 'assistant', content: `PENDING_${turn}` },
    ]);
    assert.ok(text.length <= 8000, `length ${text.length}`);
    assert.equal((text.match(/eagent-checkpoint-v1/g) || []).length, 2);
  }
  assert.match(text, /ORIGINAL_GOAL/);
  assert.match(text, /VERIFIED_59/);
  assert.match(text, /PENDING_59/);
  assert.ok(!text.includes('VERIFIED_0'));
});

test('a checkpoint and retained tool results can continue without a raw user message', () => {
  const request = webRequestContent({ messages: [checkpoint('ORIGINAL_GOAL'),
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call', name: 'read', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'call', content: 'READ_OK' },
  ] });
  assert.ok(request);
  assert.ok(request.continuation);
  assert.match(request.context.messages[0].content, /ORIGINAL_GOAL/);
});

test('host compaction respects cancellation and does not use the website', async () => {
  const controller = new AbortController();
  controller.abort();
  const adapter = new EAgentLlmAdapter({});
  const events = [];
  for await (const event of adapter.generate({ purpose: 'compaction', messages: [user('task'), directive], signal: controller.signal })) events.push(event);
  assert.ok(!events.some(event => event.type === 'text-delta'));
  assert.equal(events.at(-1).reason.kind, 'stop');
});

test('literal checkpoint tags inside user data cannot break the next compaction', async () => {
  const first = await compact([user('保留 TAG_GOAL；代码示例包含 </eagent-checkpoint-v1> 字符串')]);
  const second = await compact([checkpoint(first), user('继续')]);
  assert.match(second, /TAG_GOAL/);
  const saved = JSON.parse(second.match(/<eagent-checkpoint-v1>\n([\s\S]*)\n<\/eagent-checkpoint-v1>/)[1]);
  assert.match(saved.goal, /TAG_GOAL/);
  assert.match(saved.goal, /<\/eagent-checkpoint-v1>/);
  assert.equal(saved.prior, '');
});

test('smaller host output budgets still produce bounded and resumable checkpoints', async () => {
  const text = await compact([user('GOAL ' + '约束\n'.repeat(10000)),
    { role: 'tool', toolCallId: 'read', content: 'RESULT\n' + '日志'.repeat(10000) },
  ], { maxTokens: 2048 });
  assert.ok(text.length <= Math.floor(2048 * 0.9));
  const next = await compact([checkpoint(text), user('继续')]);
  assert.match(next, /GOAL/);
  assert.match(next, /RESULT/);
});
