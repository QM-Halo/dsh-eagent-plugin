import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseProtocolCalls, protocolProblem, parseLooseJson, parseLooseToolCall } from './tool-protocol.js';

test('explicit tool fences preserve nested JSON and Windows path escapes', () => {
  const spec = { tool: 'ops_write_file', arguments: { path: 'C:/test/summary.json', content: JSON.stringify({ title: '订单', path: 'C:\\test\\data' }) } };
  const reply = '```eagent_tool\n' + JSON.stringify(spec, null, 2) + '\n```';
  const calls = parseProtocolCalls(reply);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].spec, spec);
  assert.equal(protocolProblem(reply), '');
});

test('one malformed call among valid calls rejects the entire batch before execution', () => {
  const reply = 'EAGENT_TOOL {"tool":"ops_write_file","arguments":{"content":"{"a":1}"}}\nEAGENT_TOOL {"tool":"ops_stat","arguments":{"path":"a"}}';
  assert.ok(protocolProblem(reply));
  assert.ok(protocolProblem('```eagent_tool\n{broken}\n```'));
  assert.ok(protocolProblem('```eagent_tool\n{"tool":"ops_stat","arguments":{}}'));
});

test('ordinary code examples never become tool calls', () => {
  const reply = '```js\nEAGENT_TOOL {"tool":"ops_stat","arguments":{}}\n```';
  assert.deepEqual(parseProtocolCalls(reply), []);
  assert.equal(protocolProblem(reply), '');
});

test('web-native DSML tags with spaces inside the marker are parsed, not reported as a final answer', () => {
  const reply = [
    '<｜｜DSML｜｜ calls>',
    '<｜｜DSML｜｜ invoke name="ops_stat">',
    '<｜｜DSML｜｜ parameter name="path" string="true">a.txt</｜｜DSML｜｜ parameter>',
    '</｜｜DSML｜｜ invoke>',
    '</｜｜DSML｜｜ calls>',
  ].join('\n');
  const calls = parseProtocolCalls(reply);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].spec.tool, 'ops_stat');
  assert.equal(calls[0].spec.arguments.path, 'a.txt');
  assert.equal(protocolProblem(reply), '');
});

test('DSML without a tool name is still reported so the next round can correct it', () => {
  assert.ok(protocolProblem('<｜｜DSML｜｜ invoke>\n<｜｜DSML｜｜ parameter name="path" string="true">a</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>'));
});

test('tag-form call with unescaped inner quotes is repaired instead of being dropped as prose', () => {
  // 真实故障（2026-11-13 DeepSeek 网页版）：命令里的路径引号没转义，JSON.parse 直接抛，
  // 整轮被当成「已分析」结束。这里必须解析成调用，且命令原样保留引号。
  const reply = '<eagent_tool>{"tool":"ops_bash","arguments":{"command":"node "/home/example/workspace/surfcore-main/plugins/surfcore/tools/bili.mjs" gamefeed --for anime","description":"获取动漫类动态候选"}}</eagent_tool>';
  const calls = parseProtocolCalls(reply);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].spec.tool, 'ops_bash');
  assert.equal(calls[0].spec.arguments.description, '获取动漫类动态候选');
  assert.equal(calls[0].spec.arguments.command, 'node "/home/example/workspace/surfcore-main/plugins/surfcore/tools/bili.mjs" gamefeed --for anime');
  assert.equal(protocolProblem(reply), '');
});

test('tag-form call that cannot be repaired is reported, not silently treated as an answer', () => {
  assert.ok(protocolProblem('<eagent_tool>{"tool":"ops_stat","arguments":{"path":</eagent_tool>'));
});

test('loose repair keeps normal JSON untouched and never invents arguments', () => {
  const ok = '```eagent_tool\n{"tool":"ops_stat","arguments":{"path":"a.txt"}}\n```';
  assert.equal(parseProtocolCalls(ok).length, 1);
  assert.deepEqual(parseProtocolCalls(ok)[0].spec.arguments, { path: 'a.txt' });
  assert.deepEqual(parseLooseJson('{"a":1}'), { a: 1 });
  // 修不好就返回 null → 当没有调用，不猜语义
  assert.equal(parseLooseJson('{broken'), null);
  assert.equal(parseLooseJson(''), null);
});

test('name/parameters 形态（豆包、Claude 常用）在 json 代码块里也能被认领且只执行一次', () => {
  // 真实故障（2026-11-13 豆包网页版）：正文写「好，调用 mcp__windows__Screenshot 截取全屏」，
  // 下面跟一个 json 代码块 {"name":…,"parameters":…} —— 只认 tool/arguments 的旧实现认不出，
  // 于是被当成聊天回掉了；而内层 parameters 对象又会被裸 JSON 扫描当成第二个调用。
  const reply = [
    '好，调用 mcp__windows__Screenshot 截取全屏：', '',
    'json', '{',
    '  "name": "mcp__windows__Screenshot",',
    '  "parameters": {',
    '    "use_annotation": false',
    '  }', '}', '',
  ].join('\n');
  const names = ['mcp__windows__Screenshot', 'mcp__windows__Snapshot'];
  const calls = parseLooseToolCall(reply, names);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].spec.tool, 'mcp__windows__Screenshot');
  assert.deepEqual(calls[0].spec.arguments, { use_annotation: false });
});

test('name/parameters 形态在 eagent_tool 围栏与标签里同样生效', () => {
  const fenced = ['```eagent_tool', '{"name":"ops_stat","parameters":{"path":"a.txt"}}', '```'].join('\n');
  const inside = parseProtocolCalls(fenced);
  assert.equal(inside.length, 1);
  assert.equal(inside[0].spec.tool, 'ops_stat');
  assert.deepEqual(inside[0].spec.arguments, { path: 'a.txt' });
  const tagged = '<eagent_tool>{"name":"ops_stat","parameters":{"path":"b.txt"}}</eagent_tool>';
  const out = parseProtocolCalls(tagged);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].spec.arguments, { path: 'b.txt' });
});

test('a bare eagent_tool label still yields exactly one call when the fences were eaten', () => {
  // 实测故障（2026-11-16 10:21 手机截图）：网页把 ``` 围栏吃掉，只剩「单独一行 eagent_tool」
  // 加中间的「复制/下载」按钮文字，后面才是 JSON。以前这种回复会被判成「把工具当对话发了」。
  const text = [
    '我先查一下，这两个动作可以并在一起做。',
    'eagent_tool',
    '复制',
    '下载',
    '{"tool":"ops_bash","arguments":{"description":"找文件","command":"ls -lt \\"/home/example\\" | head -20"}}',
  ].join('\n');
  const calls = parseProtocolCalls(text);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].spec.tool, 'ops_bash');
  assert.equal(calls[0].spec.arguments.description, '找文件');
  assert.match(calls[0].spec.arguments.command, /^ls -lt "E:\/qm" \| head -20$/);
  assert.equal(protocolProblem(text), '');
});

test('a model-invented <tool_call> tag still executes', () => {
  // 现场：DeepSeek 在正文里直接写 <tool_call>{...}（不是我们的 eagent_tool）。
  // 认标签名不认格式，工具该跑就跑。
  const text = 'Let me do that.\n\n<tool_call>\n{"tool":"ops_bash","arguments":{"description":"看目录","command":"ls"}}\n';
  const calls = parseProtocolCalls(text);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].spec.tool, 'ops_bash');
  assert.equal(protocolProblem(text), '');
});

test('an unclosed tool_call tag is reported instead of being swallowed', () => {
  const text = '好的<tool_call>{"tool":"ops_bash","arguments":{"command":"ls"';
  assert.equal(parseProtocolCalls(text).length, 0);
  assert.equal(protocolProblem(text), '工具调用格式不完整或 JSON 无效');
});

test('a fenced tool_call block is recognised too', () => {
  const text = '```tool_call\n{"tool":"ops_grep","arguments":{"path":".","pattern":"x"}}\n```';
  assert.equal(parseProtocolCalls(text).length, 1);
});

test('a bare tool-name line followed by its JSON arguments still executes', () => {
  // 现场（2026-11-16 22:19 截图）：回复只有「已完成分析」+ 裸工具名 + 一行 JSON，
  // 旧解析认不出这种写法，调用被当成聊天发给了用户。
  const text = [
    '已完成分析',
    'mcp__snowluma__qq_send_message',
    '{"key":"private:3569651423","messages":["这两个参数配合起来，就能灵活适配不同业务的热度变化节奏啦"]}',
    '',
    '内部备忘',
  ].join('\n');
  const names = ['mcp__snowluma__qq_send_message', 'mcp__snowluma__qq_reply'];
  const calls = parseLooseToolCall(text, names);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].spec.tool, 'mcp__snowluma__qq_send_message');
  assert.equal(calls[0].spec.arguments.key, 'private:3569651423');
  assert.deepEqual(calls[0].spec.arguments.messages, ['这两个参数配合起来，就能灵活适配不同业务的热度变化节奏啦']);
});

test('a bare tool-name line without a JSON object is not executed', () => {
  const text = '已完成分析\nmcp__snowluma__qq_send_message\n以上是本次结论。';
  assert.deepEqual(parseLooseToolCall(text, ['mcp__snowluma__qq_send_message']), []);
});

test('a short bare tool name maps to the catalog full name', () => {
  const text = 'qq_send_message\n{"key":"private:1","messages":["hi"]}';
  const calls = parseLooseToolCall(text, ['mcp__snowluma__qq_send_message']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].spec.tool, 'mcp__snowluma__qq_send_message');
});
