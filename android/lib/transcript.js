/**
 * 从网页/终端回复里拆出「可见正文」和「工具调用」，以及 token 粗估。
 *
 * 三合一说明：原实现来自 dsh-llm-chatgpt-web/lib/transcript.js，
 * 合并进 dsh-eagent-plugin 以消除「eagent 依赖其它插件」的耦合
 * （用户硬约束：不要让 eagent 依赖任何插件）。
 * 这里只保留 opencode-adapter 用到的 parseReply + estimateTokens 及其内部依赖。
 */

export const TOOL_MARKER = '@@TOOL@@';

/**
 * 从回复里拆出「可见正文」和「工具调用」。
 * 容错：marker 不一定在行首、可能被反引号/代码围栏包住、可能跨行。
 * @returns {{ text: string, toolCalls: { name: string, arguments: string }[], malformed: number }}
 */
export function parseReply(raw) {
  const source = String(raw ?? '');
  const toolCalls = [];
  let malformed = 0;
  let text = source;

  // 1) 优先按「json 代码块」解析：```json {..} ```，一个块一个调用。
  //    只认带 json/tool 语言标记的块，避免把正文里的普通代码块误当工具调用。
  const fencePattern = /```(?:json|tool|tool_call)\s*\n([\s\S]*?)```/g;
  const spans = [];
  for (;;) {
    const match = fencePattern.exec(text);
    if (match === null) break;
    const body = match[1].trim();
    const parsed = tryParseToolCall(body);
    if (parsed !== null) {
      toolCalls.push(parsed);
      spans.push([match.index, match.index + match[0].length]);
    }
  }

  // 1b) 兜底：没有围栏标记的裸 JSON 对象（前面常带一个 "JSON" 小标题）。
  if (toolCalls.length === 0 && /["']?name["']?\s*:/.test(text)) {
    const barePattern = /\{\s*"name"\s*:[\s\S]*?\}\s*\}/g;
    for (;;) {
      const match = barePattern.exec(text);
      if (match === null) break;
      const parsed = tryParseToolCall(match[0]);
      if (parsed === null) continue;
      toolCalls.push(parsed);
      text = text.slice(0, match.index) + text.slice(match.index + match[0].length);
    }
  }

  // 2) 兼容旧协议：行内 @@TOOL@@ 加 JSON。
  let index = text.indexOf(TOOL_MARKER);
  while (index !== -1) {
    const after = text.slice(index + TOOL_MARKER.length);
    const brace = after.indexOf('{');
    if (brace === -1 || brace > 400) {
      malformed += 1;
      text = text.slice(0, index) + text.slice(index + TOOL_MARKER.length);
      index = text.indexOf(TOOL_MARKER);
      continue;
    }
    const candidate = after.slice(brace);
    const jsonEnd = findJsonEnd(candidate);
    const parsed = jsonEnd === -1 ? null : tryParseToolCall(candidate.slice(0, jsonEnd + 1));
    if (parsed !== null) {
      toolCalls.push(parsed);
      const from = index;
      const to = index + TOOL_MARKER.length + brace + jsonEnd + 1;
      text = text.slice(0, from) + text.slice(to);
    } else {
      malformed += 1;
      text = text.slice(0, index) + text.slice(index + TOOL_MARKER.length);
    }
    index = text.indexOf(TOOL_MARKER);
  }

  // 3) 把已消费的代码块从正文里摘掉（从后往前，避免下标漂移）。
  for (const [from, to] of spans.sort((a, b) => b[0] - a[0])) {
    text = text.slice(0, from) + text.slice(to);
  }

  // 4) 正文里残留的围栏标记、"""JSON" 之类前缀清理掉。
  let visible = text
    .replace(/```[a-zA-Z0-9+#._-]*/g, '')
    .replace(/^\s*(?:JSON|json)\s*:?\s*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { text: visible, toolCalls, malformed };
}

/** 尝试把一个 JSON 文本当成工具调用解析；不是合法调用就返回 null。 */
function tryParseToolCall(candidate) {
  const trimmed = String(candidate ?? '').trim();
  const start = trimmed.indexOf('{');
  if (start === -1) return null;
  const end = findJsonEnd(trimmed.slice(start));
  if (end === -1) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(trimmed.slice(start, start + end + 1));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
  if (name.length === 0) return null;
  const args = parsed.arguments ?? parsed.args ?? {};
  return { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) };
}

/** 找到第一个「配平」的 JSON 对象结尾下标；找不到返回 -1。 */
function findJsonEnd(text) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** 粗估 token（CJK 按 1 字 ≈ 1 token，其余按 4 字符 ≈ 1 token）。 */
export function estimateTokens(text) {
  const value = String(text ?? '');
  if (value.length === 0) return 0;
  let cjk = 0;
  for (const char of value) {
    if (/[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/.test(char)) cjk += 1;
  }
  const rest = value.length - cjk;
  return cjk + Math.ceil(rest / 4);
}
