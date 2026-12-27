import test from 'node:test';
import assert from 'node:assert/strict';
import { waitForWebReply } from './web-reply-wait.js';

function scenario(snapshot, options = {}) {
  let clock = 0;
  let reads = 0;
  const notices = [];
  return {
    run: () => waitForWebReply({ read: async () => { reads++; return snapshot(clock); }, now: () => clock, sleep: async duration => { clock += duration; }, pollIntervalMs: 1000, onWait: notice => notices.push(notice), ...options }),
    elapsed: () => clock, reads: () => reads, notices,
  };
}

test('active generation continues beyond the previous three-minute cutoff', async () => {
  const run = scenario(clock => ({ state: { generating: clock < 240000 }, reply: { text: clock < 240000 ? `partial-${clock}` : 'COMPLETE_REPLY' } }));
  assert.equal(await run.run(), 'COMPLETE_REPLY');
  assert.ok(run.elapsed() > 180000 && run.elapsed() < 250000);
  assert.ok(run.notices.length >= 1);
});

test('long thinking with no visible answer continues while the page is generating', async () => {
  const run = scenario(clock => ({ state: { generating: clock < 240000 }, reply: { text: clock < 240000 ? '' : 'FINAL_AFTER_THINKING' } }));
  assert.equal(await run.run(), 'FINAL_AFTER_THINKING');
  assert.ok(run.elapsed() >= 240000);
});

test('stalled generation is bounded and never returns a partial answer', async () => {
  const run = scenario(() => ({ state: { generating: true }, reply: { text: 'PARTIAL_TOOL' } }), { idleTimeoutMs: 3000, maxWaitMs: 10000 });
  await assert.rejects(run.run(), { code: 'WEB_REPLY_TIMEOUT' });
  assert.equal(run.elapsed(), 10000);
});

test('an idle page without a reply stops at the inactivity deadline', async () => {
  const run = scenario(() => ({ state: { generating: false }, reply: { text: '' } }), { idleTimeoutMs: 3000, maxWaitMs: 10000 });
  await assert.rejects(run.run(), { code: 'WEB_REPLY_TIMEOUT' });
  assert.equal(run.elapsed(), 3000);
});

test('partial tool JSON cannot be returned even when the generation indicator disappears', async () => {
  const run = scenario(() => ({ state: { generating: false }, reply: { text: '```eagent_tool\n{"tool":"read"' } }), { idleTimeoutMs: 5000, maxWaitMs: 10000 });
  await assert.rejects(run.run(), { code: 'WEB_REPLY_TIMEOUT' });
});

test('a superseded marker no longer aborts the turn; real context limits still do', async () => {
  // 页面结构会误报“用户插话了”，直接中止会让用户看到莫名其妙的「本轮运行失败」。
  // 现在只当观察记录，回复照样读出来。
  const superseded = scenario(() => ({ reply: { superseded: true, text: 'OTHER_REPLY' } }));
  const text = await superseded.run();
  assert.equal(text, 'OTHER_REPLY');
  const limit = scenario(() => ({ limit: true }));
  await assert.rejects(limit.run(), { code: 'WEB_CONTEXT_LIMIT' });
});

test('manual stop during reading takes priority over returning the answer', async () => {
  let stopped = false;
  const run = scenario(() => { stopped = true; return { reply: { text: 'COMPLETE' } }; }, { shouldAbort: () => stopped });
  await assert.rejects(run.run(), { code: 'ABORTED' });
  assert.equal(run.reads(), 1);
});

test('a finished reply is held until its final text settles', async () => {
  const run = scenario(clock => ({ state: { generating: clock < 2000 }, reply: { text: clock < 4000 ? 'EARLY_TEXT' : 'ACTUAL_FINAL' } }));
  assert.equal(await run.run(), 'ACTUAL_FINAL');
  assert.ok(run.elapsed() >= 5500);
});

test('timeout distinguishes an unconfirmed send from an accepted request without a reply', async () => {
  const unconfirmed = scenario(() => ({ state: { generating: false, inputLen: 1200 }, reply: { requestFound: false, text: '' } }), { idleTimeoutMs: 2000 });
  await assert.rejects(unconfirmed.run(), error => error.code === 'WEB_REPLY_TIMEOUT' && /未确认发送/.test(error.message) && error.diagnostics.inputChars === 1200);
  const accepted = scenario(() => ({ state: { generating: false, inputLen: 0 }, reply: { requestFound: true, text: '' } }), { idleTimeoutMs: 2000 });
  await assert.rejects(accepted.run(), error => error.code === 'WEB_REPLY_TIMEOUT' && /已确认接收/.test(error.message) && error.diagnostics.requestFound === true);
});

test('an unconfirmed send fails fast instead of burning the whole wait budget', async () => {
  // 实测故障：网页压根没收到消息时，旧实现会等到 maxWait（4 分 39 秒）才报超时。
  // 现在 15 秒内没有本轮请求标记就抛 WEB_REQUEST_NOT_CONFIRMED，调用方可以同页重发。
  const run = scenario(() => ({ state: { generating: false }, reply: { text: '', requestFound: false } }), { maxWaitMs: 300000, idleTimeoutMs: 180000, confirmGraceMs: 15000 });
  await assert.rejects(run.run(), { code: 'WEB_REQUEST_NOT_CONFIRMED' });
  assert.ok(run.elapsed() <= 20000, '应在确认宽限附近失败，实际 ' + run.elapsed() + 'ms');
});

test('a send that the page confirms is not treated as unconfirmed', async () => {
  const run = scenario(clock => ({ state: { generating: clock < 3000 }, reply: { text: clock < 3000 ? '' : 'CONFIRMED_REPLY', requestFound: true } }), { confirmGraceMs: 15000 });
  assert.equal(await run.run(), 'CONFIRMED_REPLY');
});

test('a confirmed request that never grows a reply bubble fails fast instead of idling for minutes', async () => {
  // 真实现场：DeepSeek 收了 3.4 万字符的请求，页面上只有用户气泡，没有回答、没有生成按钮，
  // 以前一直等到 idleTimeout（180 秒）才报「已确认接收，但未读取到回复」。
  const run = scenario(() => ({ state: { generating: false, busy: false, inputLen: 0 }, reply: { text: '', requestFound: true, afterCount: 0 } }), { noReplyGraceMs: 5000, idleTimeoutMs: 180000 });
  await assert.rejects(run.run(), { code: 'WEB_NO_REPLY_BUBBLE' });
  assert.ok(run.elapsed() >= 5000 && run.elapsed() < 15000, `elapsed=${run.elapsed()}`);
});

test('a page that is still thinking is not treated as a dead page', async () => {
  const run = scenario(clock => ({
    state: { generating: false, busy: clock < 60000 },
    reply: { text: clock < 60000 ? '' : 'LATE_ANSWER', requestFound: true, afterCount: clock < 60000 ? 0 : 1 },
  }), { noReplyGraceMs: 5000 });
  assert.equal(await run.run(), 'LATE_ANSWER');
});
