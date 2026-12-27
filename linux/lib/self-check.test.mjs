// SELF_CHECK_V1：任务类请求收尾前的自检回合。
//
// 这里测的是「接线正确」，不是模型行为：
// 自检多花一轮网页生成，所以四个跳过条件任何一个写错，都会变成每轮都白跑 6~10 秒；
// 而少写一条，就会出现「发完 QQ 消息又自检一遍」或者「纯问答也被拉去复核」。
// runAgent 是个巨大的闭包，没法单独调，所以这里直接钉源码里的判定表达式。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('./http-bridge.js', import.meta.url), 'utf8');

function selfCheckGuard() {
  const start = source.indexOf('// 自检回合（SELF_CHECK_V1）');
  assert.ok(start > 0, '找不到自检回合的代码块');
  const end = source.indexOf("emit({ type: 'done', rounds: round, final: true, text: reply });", start);
  assert.ok(end > start, '找不到自检回合的结束位置');
  return source.slice(start, end);
}

test('self-check runs at most once per request', () => {
  assert.match(selfCheckGuard(), /selfChecked/);
  assert.match(source, /let selfChecked = false;/);
});

test('self-check is skipped when nothing ran, or when the delivery was a QQ message', () => {
  const guard = selfCheckGuard();
  assert.match(guard, /toolsExecuted > 0/);
  assert.match(guard, /!qqDeliveryUsed/);
  const delivery = source.indexOf('qqDeliveryUsed = true');
  assert.ok(delivery > 0, '缺少 QQ 发送标记，自检会对发消息类任务重复触发');
});

test('self-check asks for read-only verification and a machine-checkable marker', () => {
  const guard = selfCheckGuard();
  assert.match(guard, /只读/);
  assert.match(guard, /不要改动任何东西/);
  assert.match(guard, /SELF_CHECK_OK/);
  assert.match(guard, /复核不通过就直接说明哪里不符/);
});

test('only task-like requests are self-checked, plain questions are not', () => {
  const start = source.indexOf('const TASK_REQUEST_RE = ');
  assert.ok(start > 0, '找不到 TASK_REQUEST_RE');
  const line = source.slice(start, source.indexOf('\n', start));
  for (const verb of ['写入', '删除', '安装', '部署', '生成', '修复', '清理']) {
    assert.ok(line.includes(verb), '任务动词缺少：' + verb);
  }
  // 「你好」「在吗」「谢谢」这类招呼不该命中任何任务动词。
  const body = line.slice(line.indexOf('/') + 1, line.lastIndexOf('/'));
  const re = new RegExp(body);
  for (const chat of ['你好', '在吗', '谢谢', '晚安']) {
    assert.equal(re.test(chat), false, '日常寒暄被误判成任务：' + chat);
  }
});
