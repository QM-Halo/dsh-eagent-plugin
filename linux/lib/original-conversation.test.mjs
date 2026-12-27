import test from 'node:test';
import assert from 'node:assert/strict';
import { OriginalEAgentContext as Conversation } from './original-conversation.js';
import { contextLimitError } from './web-context.js';

const user = content => ({ role: 'user', source: { kind: 'user' }, content });
const assistant = content => ({ role: 'assistant', content });
const request = (messages, extra) => ({ agentId: 'current-session', header: 'CURRENT_TOOLS', context: { system: 'HOST_SYSTEM', messages }, ...(extra || {}) });

// 换模型/换页时会附带一段「我们之前的对话要点」摘要；旧内容只允许出现在这一段里，
// 不能再以原始消息记录的形式整段回放（这正是 patch22 之前的行为）。
function outsideRecap(text) {
  const head = text.indexOf('[我们之前的对话要点]');
  if (head < 0) return text;
  const tail = text.indexOf('[本轮消息原文', head);
  return text.slice(0, head) + (tail < 0 ? '' : text.slice(tail));
}

function scenario() {
  const conversation = new Conversation({ rotateTurns: 1, rotateChars: 1000 });
  const sent = [];
  let pageId = 'current-page';
  const callbacks = {
    ensure: async () => ({ id: pageId }),
    send: async (text, images, extra) => { sent.push({ text, images, extra }); return 'ROUND_REPLY'; },
    summarize: async () => { throw new Error('Original EAgent does not synthesize task summaries'); },
    rotate: async () => { throw new Error('Original EAgent does not automatically replace the selected conversation'); },
  };
  return { conversation, sent, callbacks, replacePage: () => { pageId = 'replacement-page'; } };
}

test('a long current message reaches the website verbatim, including the middle snapshot', async () => {
  const testCase = scenario();
  const text = '角色背景\n'.repeat(900) + '【本次消息快照】\n{"messages":[{"text":"当前的问题 CURRENT_QUESTION_8147","history":false}]}\n' + '补充说明\n'.repeat(900);
  await testCase.conversation.send(request([user('UNRELATED_OLD_QUESTION'), assistant('UNRELATED_OLD_ANSWER'), user(text)]), testCase.callbacks);
  assert.ok(testCase.sent[0].text.includes(text));
  assert.ok(!outsideRecap(testCase.sent[0].text).includes('UNRELATED_OLD_ANSWER'));
  assert.ok(!outsideRecap(testCase.sent[0].text).includes('UNRELATED_OLD_QUESTION'));
  // 摘要段可以有省略标记，但本轮消息原文必须完整
  assert.ok(!testCase.sent[0].text.slice(testCase.sent[0].text.indexOf('[本轮消息原文')).includes('[中段已压缩'));
});

test('subsequent rounds forward only new content without rotating, summaries or replayed replies', async () => {
  const testCase = scenario();
  const first = user('FIRST_USER_MESSAGE');
  await testCase.conversation.send(request([first]), testCase.callbacks);
  const next = user('SECOND_USER_MESSAGE');
  await testCase.conversation.send(request([first, assistant('ROUND_REPLY'), next]), testCase.callbacks);
  assert.equal(testCase.sent.length, 2);
  assert.ok(testCase.sent[1].text.includes('SECOND_USER_MESSAGE'));
  assert.ok(!testCase.sent[1].text.includes('FIRST_USER_MESSAGE'));
  assert.ok(!testCase.sent[1].text.includes('ROUND_REPLY'));
  assert.ok(!testCase.sent[1].text.includes('CURRENT_TOOLS'));
});

test('native tool continuation preserves the complete returned text and call identity', async () => {
  const testCase = scenario();
  const task = user('Read the requested skill');
  await testCase.conversation.send(request([task]), testCase.callbacks);
  const output = 'first-line\n'.repeat(900) + 'MIDDLE_TOOL_RESULT_6392' + '\nlast-line'.repeat(900);
  const call = assistant([{ type: 'tool-call', id: 'call-one', name: 'skill', input: { name: 'example' } }]);
  const result = { role: 'tool', toolCallId: 'call-one', isError: false, content: output };
  await testCase.conversation.send(request([task, call, result]), testCase.callbacks);
  assert.ok(testCase.sent[1].text.includes(output));
  assert.ok(testCase.sent[1].text.includes('call-one'));
  assert.ok(!testCase.sent[1].text.includes(task.content));
});

test('reopening a page restores the active task and genuine tool results without old unrelated replies', async () => {
  const testCase = scenario();
  const current = user('CURRENT_TASK');
  const history = [user('OBSOLETE_TASK'), assistant('OBSOLETE_REPLY'), current];
  await testCase.conversation.send(request(history), testCase.callbacks);
  testCase.replacePage();
  await testCase.conversation.send(request([...history, { role: 'tool', toolCallId: 'read-one', content: 'ACTUAL_TOOL_RESULT' }]), testCase.callbacks);
  assert.ok(testCase.sent[1].text.includes('CURRENT_TASK'));
  assert.ok(testCase.sent[1].text.includes('ACTUAL_TOOL_RESULT'));
  assert.ok(!outsideRecap(testCase.sent[1].text).includes('OBSOLETE_REPLY'));
});

test('failed sends retain the same full payload for a retry', async () => {
  const testCase = scenario();
  const payloads = [];
  let failed = false;
  testCase.callbacks.send = async payload => { payloads.push(payload); if (!failed) { failed = true; throw new Error('timeout'); } return 'RECOVERED'; };
  const input = request([user('BEFORE\n'.repeat(1100) + 'MIDDLE_RETRY' + '\nAFTER'.repeat(1100))]);
  await assert.rejects(testCase.conversation.send(input, testCase.callbacks), /timeout/);
  assert.equal(await testCase.conversation.send(input, testCase.callbacks), 'RECOVERED');
  assert.equal(payloads[0], payloads[1]);
  assert.ok(payloads[1].includes(input.context.messages[0].content));
});

test('host history rewrites do not resend unrelated earlier user messages', async () => {
  const testCase = scenario();
  const first = user('CURRENT_TASK');
  await testCase.conversation.send(request([first]), testCase.callbacks);
  await testCase.conversation.send(request([user('HISTORICAL_IMPORT_DO_NOT_SEND'), first, assistant('ROUND_REPLY'), user('NEW_CURRENT_MESSAGE')]), testCase.callbacks);
  assert.ok(!testCase.sent[1].text.includes('HISTORICAL_IMPORT_DO_NOT_SEND'));
  assert.ok(testCase.sent[1].text.includes('NEW_CURRENT_MESSAGE'));
});

test('an intentional identical followup still sends once when recorded as a new message', async () => {
  const testCase = scenario();
  const first = user('SAME_WORDS');
  await testCase.conversation.send(request([first]), testCase.callbacks);
  await testCase.conversation.send(request([first, assistant('ROUND_REPLY'), user('SAME_WORDS')]), testCase.callbacks);
  assert.equal(testCase.sent.length, 2);
  assert.ok(testCase.sent[1].text.includes('SAME_WORDS'));
});

test('actual website limits are reported without generating a replacement task or page', async () => {
  const testCase = scenario();
  testCase.callbacks.send = async () => { throw contextLimitError(); };
  await assert.rejects(testCase.conversation.send(request([user('CURRENT_TASK')]), testCase.callbacks), { code: 'WEB_CONTEXT_LIMIT' });
  assert.equal(testCase.conversation.snapshot('current-session').turns, 0);
  assert.equal(testCase.conversation.snapshot('current-session').automaticRotation, false);
});

test('distinct DSH sessions preserve independent transcripts and attachments', async () => {
  const testCase = scenario();
  await testCase.conversation.send(request([user('SESSION_ONE_PRIVATE')]), testCase.callbacks);
  const image = { name: 'current-image', data: 'test-data' };
  await testCase.conversation.send({ ...request([user('SESSION_TWO_CURRENT')]), agentId: 'other-session', images: [image] }, testCase.callbacks);
  assert.ok(!testCase.sent[1].text.includes('SESSION_ONE_PRIVATE'));
  assert.deepEqual(testCase.sent[1].images, [image]);
});

test('a short continuation restores the complete preceding task on a new page', async () => {
  const testCase = scenario();
  const task = 'prefix\n'.repeat(1000) + 'KEEP_TASK_MIDDLE' + '\ntail'.repeat(1000);
  await testCase.conversation.send(request([user(task), assistant('OLD_FINAL_DO_NOT_REPLAY'), user('继续')]), testCase.callbacks);
  assert.ok(testCase.sent[0].text.includes(task));
  assert.ok(!outsideRecap(testCase.sent[0].text).includes('OLD_FINAL_DO_NOT_REPLAY'));
});

// 百宝箱（keepsConversation=false）的编辑页记不住上一轮：每轮都必须补一份对话要点，
// 否则它只看得到最后一句，用户会以为它「看不到 DSH 上下文」。
test('a site that does not keep its own conversation receives the recap every round', async () => {
  const testCase = scenario();
  const first = user('FIRST_TBOX_TASK');
  await testCase.conversation.send(request([first], { retainRecap: true }), testCase.callbacks);
  const next = user('SECOND_TBOX_TASK');
  await testCase.conversation.send(request([first, assistant('ROUND_REPLY'), next], { retainRecap: true }), testCase.callbacks);
  assert.equal(testCase.sent.length, 2);
  assert.ok(testCase.sent[1].text.includes('[我们之前的对话要点]'));
  assert.ok(testCase.sent[1].text.includes('SECOND_TBOX_TASK'));
});

test('a site that keeps its own conversation does not resend the recap every round', async () => {
  const testCase = scenario();
  const first = user('FIRST_WEB_TASK');
  await testCase.conversation.send(request([first]), testCase.callbacks);
  const next = user('SECOND_WEB_TASK');
  await testCase.conversation.send(request([first, assistant('ROUND_REPLY'), next]), testCase.callbacks);
  assert.ok(!testCase.sent[1].text.includes('[我们之前的对话要点]'));
  assert.ok(testCase.sent[1].text.includes('SECOND_WEB_TASK'));
});

test('stateless bridge requests keep earlier user prompts and task progress when dialog moves out of view', async () => {
  const testCase = scenario();
  const earlier = user('EARLIER_USER_CONSTRAINT_731: 必须保留 README 和测试');
  const history = [earlier, assistant('EARLY_REPLY_OMITTED_FROM_DIALOG')];
  for (let i = 0; i < 9; i += 1) {
    history.push(assistant([{ type: 'tool-call', id: `old-call-${i}`, name: 'bash', input: { command: `echo ${i}` } }]));
  }
  const current = user('CURRENT_TASK_982');
  const call = assistant([{ type: 'tool-call', id: 'progress-call-1', name: 'bash', input: { command: 'ninja' } }]);
  const result = { role: 'tool', toolCallId: 'progress-call-1', isError: false, content: 'PROGRESS_TOOL_RESULT_555' };
  await testCase.conversation.send(request([...history, current, call, result], { stateless: true, nativeMessages: true }), testCase.callbacks);
  const { text, extra } = testCase.sent[0];
  assert.ok(!outsideRecap(text).includes('EARLIER_USER_CONSTRAINT_731'));
  assert.ok(text.includes('[先前的用户提示词'));
  assert.ok(text.includes('EARLIER_USER_CONSTRAINT_731'));
  assert.ok(text.includes('[任务进展：最近执行记录'));
  assert.ok(text.includes('PROGRESS_TOOL_RESULT_555'));
  const system = extra.nativeMessages.find(message => message.role === 'system').content;
  assert.ok(system.includes('账号池/出口池独立请求说明'));
  assert.ok(system.includes('[先前的用户提示词'));
  assert.ok(system.includes('EARLIER_USER_CONSTRAINT_731'));
  assert.ok(system.includes('[任务进展：最近执行记录'));
  assert.ok(system.includes('PROGRESS_TOOL_RESULT_555'));
  assert.ok(system.includes('CURRENT_TASK_982'));
});
