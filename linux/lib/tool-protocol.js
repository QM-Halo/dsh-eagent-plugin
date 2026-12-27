import { swallow } from './swallow.js';
const BARE_SAFETY_LABEL = /^(?:safe|unsafe|safety|safe\s*[:：]\s*no sensitive content|安全|不安全)[\s.。!！]*$/i;
const SAFETY_AUDIT_HEAD = /^(?:<ds_safety>|<\/ds_safety>|\[(?:规则|分类|判定|用户未成年|未成年|safety)\])/i;

export function normalizeWebReply(text) {
  const original = String(text || '');
  const invalidReply = () => Object.assign(new Error('网页仅返回了内部标记，没有可用的任务答复；本轮未据此执行工具，也不能据此判定任务完成。请检查网页回复后再继续。'), { code: 'WEB_REPLY_METADATA_ONLY' });
  // 网页只回了一个安全标签（如 "Safe"）时没有正文，不能当答复
  if (BARE_SAFETY_LABEL.test(original.trim())) throw invalidReply();
  let visible = original.trimStart();
  // 只在回复“以审核残留开头”时清理；正文里引用这些标签（示例、代码块）原样保留
  if (!SAFETY_AUDIT_HEAD.test(visible)) {
    // 正文后面紧跟一行 Safe 也剥掉（豆包会在真答复末尾附安全标签）
    const cleaned = visible.replace(/\n\s*(?:safe|safe\.)[ \t]*$/i, '').trim();
    return cleaned === visible.trim() ? original : cleaned;
  }
  let removed = false;
  for (let guard = 0; guard < 400; guard += 1) {
    visible = visible.trimStart();
    if (!visible) break;
    const block = /^<ds_safety>[\s\S]*?<\/ds_safety>/i.exec(visible);
    if (block) { visible = visible.slice(block[0].length); removed = true; continue; }
    if (/^<ds_safety>/i.test(visible)) throw invalidReply(); // 未闭合
    if (/^<\/ds_safety>/i.test(visible)) { visible = visible.replace(/^<\/ds_safety>/i, ''); removed = true; continue; }
    if (/^\[(?:规则|分类|判定|用户未成年|未成年|safety)\][^\n]*(?:\r?\n|$)/i.test(visible)) { visible = visible.replace(/^\[[^\n]*\][^\n]*(?:\r?\n|$)/i, ''); removed = true; continue; }
    if (/^Safety:[ \t]*no sensitive content\.?[ \t]*(?:\r?\n|$)/i.test(visible)) { visible = visible.replace(/^Safety:[ \t]*no sensitive content\.?[ \t]*(?:\r?\n|$)/i, ''); removed = true; continue; }
    break;
  }
  if (removed && !visible.trim()) throw invalidReply();
  const trimmed = visible.replace(/\n\s*(?:safe|safe\.)[ \t]*$/i, '').trim();
  return removed ? trimmed : (trimmed === visible.trim() ? original : trimmed);
}

export function protocolProblem(text) {
  if (/<system_warning>[\s\S]*?<\/system_warning>/i.test(text) || /当前请求包含至少一个无效或缺失的工具调用/.test(text)) return '网页拒绝了工具调用格式';
  let remaining = normalizeMarks(text);
  for (const call of parseProtocolCalls(remaining).reverse()) {
    remaining = remaining.slice(0, call.index) + ' '.repeat(call.raw.length) + remaining.slice(call.index + call.raw.length);
  }
  if (/```eagent_tool\b/i.test(remaining)) return '工具调用格式不完整或 JSON 无效';
  // 标签形式没被解析掉（多半是内层 JSON 有未转义引号/被截断）：不能当普通回复咽下去，
  // 否则模型以为「发出去了」、宿主以为「它不想调」，整轮就停在「已分析」上。
  if (/<\s*\/?\s*eagent[_-]?tool/i.test(remaining)) return '工具调用格式不完整或 JSON 无效';
  if (/<\s*\/?\s*tool[_-]?call/i.test(remaining)) return '工具调用格式不完整或 JSON 无效';
  // 裸 eagent_tool / tool_call 标记「行」残留 = 模型想调工具但后面没跟任何 JSON（真·空工具块）。
  // 只有「标记后面到文本结束都没有 {」才判定空工具块打回；只要后面出现过 {（哪怕是非法 JSON），
  // 就说明模型确实尝试输出工具块了，交给 parseProtocolCalls 的结果决定，不在这一层误伤正常调用。
  for (const bareMark of remaining.matchAll(/^[ \t]*<?(?:eagent(?:_tool)?|tool[_-]?call)>?[ \t:：]*\r?\n/gim)) {
    if (!/\{/.test(remaining.slice(bareMark.index + bareMark[0].length))) return '工具调用格式不完整或 JSON 无效';
  }
  // 裸 JSON 不完整：模型写了 {"tool":"xxx" 但 arguments 没写完 / 大括号没闭合。
  // 这种残段不会被 parseProtocolCalls / parseLooseToolCall 认领（它们都要求完整 JSON），
  // 也不能当正文咽下去，否则工具「只说没做」。打回让模型补全。
  for (const m of remaining.matchAll(/\{\s*"(?:tool|name|function|toolName|tool_name|function_name)"\s*:/g)) {
    if (!balancedObject(remaining, m.index)) return '工具调用 JSON 不完整（缺 arguments 或大括号没闭合），请把 eagent_tool 代码块里的 JSON 补全后重新输出';
  }
  remaining = remaining.replace(/```[^\n]*\n[\s\S]*?(?:```|$)/g, '');
  if (/<[^>\r\n]*DSML[^>\r\n]*(?:invoke|parameter)\b/i.test(remaining)) return '网页原生工具标签不能作为普通回复';
  if (/^\s*EAGENT_(?:TOOL|CMD|TOOL_BEGIN)\b/m.test(remaining)) return '工具调用格式不完整或 JSON 无效';
  return '';
}

/** 网页会把 <|DSML|> 之类渲染成全角 ＜｜｜DSML｜｜，逐字符等长归一，索引不变。 */
export function normalizeMarks(text) {
  return String(text || '')
    .replace(/\uFF1C/g, '<')
    .replace(/\uFF1E/g, '>')
    .replace(/\uFF5C/g, '|')
    .replace(/\uFF3C/g, '\\');
}

/**
 * 网页模型写的「几乎合法」JSON 也要读进来。
 *
 * 为什么必须宽容：DeepSeek 网页会把命令里的路径引号原样抄出来却不转义，
 * 例如 {"command":"node "E:/x/y.mjs" gamefeed"} —— JSON.parse 直接抛，
 * 一次本可以执行的调用就被当成普通聊天丢掉，用户看到的现象是「只说没做」。
 * 这里只做一件事：把字符串内部「明显不是结束符」的引号补上转义（以及全角引号归一），
 * 结果仍交给 JSON.parse 判定；修不好就返回 null，当没有调用 —— 不猜语义、不猜参数。
 */
export function parseLooseJson(raw) {
  let text = String(raw ?? '').trim();
  if (!text) return null;
  // GLM_NUMBER_PREFIX_FIX：智谱清言会把工具调用当有序列表编号，在 JSON 前多写一个序号
  // 「1\n{json}」「1. {json}」「1、{json}」。剥掉前导数字序号再解析，工具块照常执行。
  const numPrefix = /^(?:[0-9]{1,3})[\s.)、]*(?=[\[{])/.exec(text);
  if (numPrefix) text = text.slice(numPrefix[0].length);
  try { return JSON.parse(text); } catch {}
  const fixed = text.replace(/[\u201C\u201D]/g, '"').replace(/[\u2018\u2019]/g, "'");
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < fixed.length; i += 1) {
    const ch = fixed[i];
    if (esc) { out += ch; esc = false; continue; }
    if (ch === '\\') { out += ch; esc = true; continue; }
    if (ch !== '"') { out += ch; continue; }
    if (!inStr) { inStr = true; out += ch; continue; }
    // 字符串里遇到引号：只有紧跟 , } ] : 或到结尾才是真正的收尾，其余补转义
    let j = i + 1;
    while (j < fixed.length && /\s/.test(fixed[j])) j += 1;
    const next = fixed[j] ?? '';
    if (next === '' || ',}]:'.includes(next)) { inStr = false; out += ch; continue; }
    out += '\\"';
  }
  if (inStr) return null;
  try { return JSON.parse(out); } catch {}
  return null;
}

/**
 * 同一个调用，网页模型有几种写法（都要认）：
 *   {"tool":"x","arguments":{…}}      本桥接的规范形态
 *   {"name":"x","parameters":{…}}     Anthropic / OpenAI function-call 形态（豆包、Claude 常用）
 *   {"function":"x","args":{…}}       某些网站的简化形态
 * 只认 key，不猜语义：name 缺失 → null（由调用方决定是提示补全还是忽略）。
 */
export function callSpecOf(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const nameKey = ['tool', 'name', 'toolName', 'tool_name', 'function', 'function_name'].find((key) => typeof input[key] === 'string' && input[key].trim());
  if (!nameKey) return null;
  const name = String(input[nameKey]).trim();
  const argsKey = ['arguments', 'args', 'parameters', 'params', 'input'].find((key) => input[key] && typeof input[key] === 'object' && !Array.isArray(input[key]));
  return { name, args: argsKey ? input[argsKey] : {} };
}

// 从一个 `{` 开始做括号配对，取出完整的对象字面量（感知字符串与转义）。
// 为什么需要：网页经常把 ``` 围栏吃掉，只留下「单独一行 eagent_tool + 后面一段 JSON」。
// 这段 JSON 里还有嵌套对象（arguments），用正则截不住，必须按括号深度走。
export function balancedObject(text, start) {
  const source = String(text || '');
  if (source[start] !== '{') return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) return { text: source.slice(start, i + 1), end: i + 1 };
    }
  }
  return null;
}

export function parseProtocolCalls(text) {
  if (typeof text !== 'string') return [];
  text = normalizeMarks(text);
  const calls = [];
  const occupied = [];
  const reserve = (match) => occupied.push([match.index, match.index + match[0].length]);
  const overlaps = (match) => occupied.some(([start, end]) => match.index < end && match.index + match[0].length > start);
  const add = (match, name, args, command) => {
    if (typeof name !== 'string' || !name.trim() || !args || typeof args !== 'object' || Array.isArray(args)) return;
    const tool = ['ps', 'powershell'].includes(name) ? 'ps' : 'dsh';
    const spec = { tool: name, arguments: args };
    const body = tool === 'ps' ? String(command ?? args.command ?? args.script ?? '').replace(/§/g, '$') : JSON.stringify(spec);
    calls.push({ tool, body, lines: body.split('\n'), headIdx: -1, raw: match[0], plain: true, spec, index: match.index });
  };
  for (const match of text.matchAll(/```([^\n]*)\n([\s\S]*?)```/g)) {
    reserve(match);
    const fenceLang = match[1].trim().toLowerCase();
    if (!['eagent_tool', 'tool_call', 'tool-call'].includes(fenceLang)) continue;
    try {
      const spec = parseLooseJson(match[2]);
      const call = callSpecOf(spec);
      if (call) {
        // 模型常把标记双写：`eagent_tool\n\n```eagent_tool\n{json}\n````。
        // 围栏分支正确解析了 JSON，但前置的裸标记「eagent_tool」会残留在 remaining 里，
        // 被 protocolProblem 的保守版检测误判成空工具块。这里把「围栏前紧邻的裸标记行」并入 raw，让挖空一起挖掉。
        const prefixRe = /[ \t]*<?(?:eagent(?:_tool)?|tool[_-]?call)>?[ \t:：]*\r?\n[ \t\r\n]*$/;
        const before = text.slice(0, match.index);
        const pm = before.match(prefixRe);
        const rawStart = pm ? match.index - pm[0].length : match.index;
        const rawText = text.slice(rawStart, match.index + match[0].length);
        add({ ...match, index: rawStart, 0: rawText }, call.name, call.args);
      }
    } catch (e) { swallow(e, 'lib/tool-protocol.js:186'); }
  }
  // UNCLOSED_FENCE_RESCUE_V1（2026-12-03）：模型写 ```eagent_tool 忘了收尾（围栏一直开到文末，
  // 没有闭合的 ```）。旧代码 require 成对围栏，这种直接丢弃 -> 里面本来合法的工具 JSON 不执行，
  // protocolProblem 又检测到残留 ```eagent_tool 把整轮合法调用连坐打回（用户看到的「这仨都没触发」）。
  // 这里从围栏体里抢救第一个合法工具 JSON，只认领到 JSON 结束处为止，不吞掉围栏后面可能还有的其它调用。
  // SPEC_RESCUE_ONE_V1（m15797）：下面两个分支（围栏没收尾 / 光秃秃的标记行）原本是逐字相同的
  // 十五行，抽出 rescueSpec 只写一遍。
  const rescueSpec = (match) => {
    const markerEnd = match.index + match[0].length;
    const open = text.indexOf('{', markerEnd);
    if (open < 0) return;
    const span = balancedObject(text, open);
    if (!span) return;
    const region = { index: match.index, 0: text.slice(match.index, span.end) };
    if (overlaps(region)) return;
    reserve(region);
    try {
      const spec = parseLooseJson(span.text);
      const call = callSpecOf(spec);
      if (call) add(region, call.name, call.args);
    } catch (e) { swallow(e, 'lib/tool-protocol.js:207'); }
  };
  for (const match of text.matchAll(/```[ \t]*(eagent_tool|tool_call|tool-call)\b[^\n]*\n/g)) {
    if (overlaps(match)) continue;
    rescueSpec(match);
  }
  const multiline = /^[ \t]*(EAGENT_TOOL_BEGIN|EAGENT_CMD)(?:[ \t]+([\w.:-]+))?[ \t]*\r?\n([\s\S]*?)^[ \t]*(EAGENT_TOOL_END|EAGENT_CMD_END)[ \t]*\r?$/gm;
  for (const match of text.matchAll(multiline)) {
    if (overlaps(match)) continue;
    reserve(match);
    if ((match[1] === 'EAGENT_CMD') !== (match[4] === 'EAGENT_CMD_END')) continue;
    const name = match[2] || 'ps';
    if (['ps', 'powershell'].includes(name)) add(match, name, {}, match[3].trimEnd());
    else {
      try { const parsed = parseLooseJson(match[3]); if (parsed) add(match, name, parsed); } catch {}
    }
  }
  for (const match of text.matchAll(/^[ \t]*(?:EAGENT_TOOL_BEGIN|EAGENT_CMD)(?:[ \t]+[^\n]*)?\r?\n[\s\S]*$/gm)) {
    if (!overlaps(match)) reserve(match);
  }
  // 围栏丢失的写法：单独一行 `eagent_tool`，后面直接跟 JSON（中间常夹着网页的「复制/下载」按钮文字）。
  // 以前这种回复会被判成「只说不做」或干脆当普通文本，因为围栏分支要求成对的 ```。
  // 也认 <tool_call> 这种模型自创的标签（2026-11-16 现场：DeepSeek 直接写 <tool_call>{...}）。
  // 真实用户只关心工具跑没跑，标签叫什么不该决定成败。
  for (const match of text.matchAll(/^[ \t]*<?(?:eagent(?:_tool)?|tool[_-]?call)>?[ \t:：]*\r?\n/gim)) {
    rescueSpec(match);
  }
  // 标记里可能夹空格：网页会把 <||DSML||invoke 渲染/复制成 < | | DSML | | invoke，
  // 分词也会插空格。只放宽标记内部的 \s*，不动正文，索引仍然有效。
  const invoke = /<\s*\|{1,2}\s*DSML\s*\|{1,2}\s*invoke\s+name="([^"]+)"\s*>([\s\S]*?)<\/\s*\|{1,2}\s*DSML\s*\|{1,2}\s*invoke\s*>/g;
  for (const match of text.matchAll(invoke)) {
    if (overlaps(match)) continue;
    reserve(match);
    const args = Object.create(null);
    let valid = true;
    for (const param of match[2].matchAll(/<\s*\|{1,2}\s*DSML\s*\|{1,2}\s*parameter\s+name="([^"]+)"([^>]*)>([\s\S]*?)<\/\s*\|{1,2}\s*DSML\s*\|{1,2}\s*parameter\s*>/g)) {
      try { args[param[1]] = /string="false"/.test(param[2]) ? JSON.parse(param[3]) : param[3]; } catch { valid = false; }
    }
    if (valid) {
      const rawName = match[1];
      if (/^e?agent[_-]?(?:dsh|tool)$/i.test(rawName)) {
        // 网页把 DSH 原生工具标签套在桥接调用外面：真正内容在 arguments 参数里
        const inner = args.arguments ?? args.args ?? args.body ?? args.code;
        let spec = null;
        try { spec = typeof inner === 'string' ? parseLooseJson(inner) : inner; } catch (e) { swallow(e, 'lib/tool-protocol.js:251'); }
        const innerCall = callSpecOf(spec);
        const hasOwnTool = !!(innerCall && innerCall.name);
        const explicit = hasOwnTool ? innerCall.name : (typeof args.tool === 'string' && args.tool.trim() ? args.tool.trim() : (typeof args.name === 'string' && args.name.trim() ? args.name.trim() : ''));
        if (explicit) {
          const argObj = hasOwnTool ? innerCall.args : (spec && typeof spec === 'object' && !Array.isArray(spec) ? spec : {});
          add(match, explicit, argObj);
          continue;
        }
        // 只有参数、没有工具名：标成待补全，让下一轮精准要求补上 tool
        if (spec && typeof spec === 'object' && !Array.isArray(spec) && Object.keys(spec).length) {
          add(match, '__missing_tool__', spec);
          continue;
        }
      }
      add(match, rawName, args);
    }
  }
  for (const match of text.matchAll(/<eagent[_-]?tool(?:\s[^>]*)?>([\s\S]*?)<\/eagent[_-]?tool\s*>/gi)) {
    if (overlaps(match)) continue;
    reserve(match);
    try {
      const inner = match[1].trim().replace(/^```[^\n]*\n/, '').replace(/\n```$/, '').trim();
      const spec = parseLooseJson(inner);
      const call = callSpecOf(spec);
      if (call) add(match, call.name, call.args);
    } catch (e) { swallow(e, 'lib/tool-protocol.js:277'); }
  }
  for (const match of text.matchAll(/^[ \t]*EAGENT_TOOL[ \t]*[:：]?[ \t]*([^\r\n]+)[ \t]*$/gm)) {
    if (overlaps(match)) continue;
    const content = match[1].trim();
    if (!content) continue;
    try {
      const spec = parseLooseJson(content);
      const call = callSpecOf(spec);
      if (call) { add(match, call.name, call.args); continue; }
    } catch (e) { swallow(e, 'lib/tool-protocol.js:287'); }
    // EAGENT_TOOL_CALLABLE_V1：大写 EAGENT_TOOL 后面跟的不是 JSON（纯命令）时，当作 shell 命令执行
    // （模型把 EAGENT_TOOL 当 EAGENT_CMD 用）。不识别会残留触发 protocolProblem 打回矫正，浪费时间。
    if (!/^[{[]/.test(content)) add(match, 'ps', {}, content);
  }
  // EAGENT_TOOL_CALLABLE_V1：大写 EAGENT_TOOL 独占一行，下面跟纯命令（多行形态，命令到空行/下一个 EAGENT 标记/文末为止）。
  for (const match of text.matchAll(/^[ \t]*EAGENT_TOOL[ \t]*[:：]?[ \t]*\r?\n/gm)) {
    if (overlaps(match)) continue;
    const markerEnd = match.index + match[0].length;
    const rest = text.slice(markerEnd);
    const nextMark = rest.search(/^[ \t]*(?:EAGENT_|<?eagent(?:_tool)?>?|tool[_-]?call)\b/gm);
    const blankEnd = rest.search(/\r?\n[ \t]*\r?\n/);
    let stop = nextMark >= 0 ? nextMark : rest.length;
    if (blankEnd >= 0) stop = Math.min(stop, blankEnd);
    const command = rest.slice(0, stop).trim();
    if (command && !/[\{\[]/.test(command)) {
      const region = { index: match.index, 0: text.slice(match.index, markerEnd + stop) };
      if (!overlaps(region)) { reserve(region); add(region, 'ps', {}, command); }
    }
  }
  return calls.sort((left, right) => left.index - right.index);
}

/**
 * 网页模型有时不用 eagent_tool，而是把调用写成 ```json 代码块：
 *   {"tool":"qq_send_message","arguments":{...}}   ← 完整形态，可直接认领
 *   {"user_id":"123","message":"hi"}               ← 只有参数，需靠上下文点名的工具名认领
 * 只在解析不到任何规范调用时作为兜底使用。
 */
/** 扫描文本里所有平衡的 JSON 对象（含字符串转义处理），用于识别没有任何围栏的裸 JSON。 */
function scanJsonObjects(text) {
  const out = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '{') continue;
    let depth = 0, inStr = false, esc = false, end = -1;
    for (let j = i; j < text.length; j += 1) {
      const ch = text[j];
      if (inStr) {
        if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') depth += 1;
      else if (ch === '}') { depth -= 1; if (depth === 0) { end = j; break; } }
    }
    if (end > i && end - i < 20000) out.push({ index: i, raw: text.slice(i, end + 1) });
  }
  return out;
}

/** mcp__snowluma__qq_send_message → qq_send_message */
export function shortToolName(name) {
  return String(name || '').replace(/^mcp__[A-Za-z0-9_]+__/i, '');
}

/** 网页模型习惯写短名（qq_send_message），目录里是全名（mcp__snowluma__qq_send_message）：按末段唯一匹配。 */
export function resolveToolName(name, knownNames = []) {
  const raw = String(name || '').trim();
  if (!raw) return '';
  const list = (Array.isArray(knownNames) ? knownNames : []).map((item) => String(item || '').trim()).filter(Boolean);
  if (!list.length) return raw;
  if (list.includes(raw)) return raw;
  const lower = raw.toLowerCase();
  const exactLower = list.find((item) => item.toLowerCase() === lower);
  if (exactLower) return exactLower;
  const suffix = list.filter((item) => {
    const parts = item.split('__');
    return parts.length > 1 && parts[parts.length - 1].toLowerCase() === lower;
  });
  return suffix.length === 1 ? suffix[0] : raw;
}

/** 解析 工具名(参数="值", 其它=1) 这种内联写法。 */
function parseInlineCalls(text, names, toFull) {
  const calls = [];
  if (!names.length) return calls;
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const alternation = names.slice().sort((a, b) => b.length - a.length).map(escape).join('|');
  const pattern = new RegExp('(?:^|\\n)[ \\t]*(' + alternation + ')[ \\t]*\\(([^()\\n]{0,2000})\\)[ \\t]*(?=\\n|$)', 'gi');
  for (const match of text.matchAll(pattern)) {
    const args = {};
    let ok = 0;
    for (const pair of match[2].matchAll(/([A-Za-z_][\w.]*)\s*[=:]\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^,]+))/g)) {
      const raw = pair[2] !== undefined ? pair[2] : (pair[3] !== undefined ? pair[3] : pair[4]);
      let value = raw;
      if (pair[2] !== undefined || pair[3] !== undefined) {
        try { value = JSON.parse('"' + String(raw).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'); } catch { value = raw; }
      } else {
        const plain = String(raw).trim();
        value = /^(true|false)$/i.test(plain) ? /^true$/i.test(plain) : (/^-?\d+(\.\d+)?$/.test(plain) ? Number(plain) : plain);
      }
      args[pair[1]] = value;
      ok += 1;
    }
    if (!ok) continue;
    const offset = match[0].startsWith('\n') ? match.index + 1 : match.index;
    calls.push({ index: offset, name: toFull(match[1]), args, raw: match[0].replace(/^\n/, '') });
  }
  return calls;
}

/**
 * 统一兜底：网页模型可能把调用写成
 *   A. ```json {"tool":…,"arguments":…} ```（完整形态）
 *   B. ```json {"key":…,"token":…} ``` + 正文「调用 qq_send_message」（只有参数）
 *   C. 没有任何围栏的裸 JSON
 *   D. 内联 qq_mark_read(token="…")
 * 工具名允许短名，自动映射到目录里的全名。
 */
export function parseLooseToolCall(text, knownNames = []) {
  if (typeof text !== 'string') return [];
  text = normalizeMarks(text);
  const base = (Array.isArray(knownNames) ? knownNames : []).map((name) => String(name || '')).filter((name) => name.length >= 4);
  const nameMap = new Map();
  for (const full of base) {
    nameMap.set(full.toLowerCase(), full);
    const short = shortToolName(full);
    if (short.length >= 4 && !nameMap.has(short.toLowerCase())) nameMap.set(short.toLowerCase(), full);
  }
  const names = [...nameMap.keys()];
  const toFull = (value) => nameMap.get(String(value || '').trim().toLowerCase()) || String(value || '').trim();
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const closestCue = (head, tail) => {
    let best = '';
    let bestDistance = Infinity;
    for (const candidate of names) {
      const cue = new RegExp('(?:调用|执行|使用|改用|用)\\s*[:：]?\\s*[`"]?' + escape(candidate), 'i');
      const headFound = cue.exec(head);
      if (headFound) {
        const distance = head.length - headFound.index;
        if (distance < bestDistance) { bestDistance = distance; best = candidate; }
      }
      const tailFound = cue.exec(tail);
      if (tailFound) {
        const distance = 400 + tailFound.index;
        if (distance < bestDistance) { bestDistance = distance; best = candidate; }
      }
    }
    return best;
  };
  const calls = [];
  const push = (index, name, args, raw) => {
    calls.push({ index, name: toFull(name), args, raw });
  };

  // 形态 A / B：代码围栏（语言标记不限，eagent_tool 已由 parseProtocolCalls 处理）
  for (const match of text.matchAll(/```([^\n]*)\n([\s\S]*?)(```|$)/g)) {
    const lang = String(match[1] || '').trim().toLowerCase();
    if (lang === 'eagent_tool') continue;
    if (match[3] !== '```') continue;
    let spec = null;
    try { spec = parseLooseJson(match[2]); if (!spec) continue; } catch { continue; }
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) continue;
    const keys = Object.keys(spec);
    if (!keys.length || keys.length > 14) continue;
    const call = callSpecOf(spec);
    if (call && Object.keys(spec).length <= 2) { push(match.index, call.name, call.args, match[0]); continue; }
    if (call && call.name) { push(match.index, call.name, call.args, match[0]); continue; }
    if (!names.length) continue;
    const head = text.slice(Math.max(0, match.index - 400), match.index);
    const tail = text.slice(match.index + match[0].length, match.index + match[0].length + 400);
    const name = closestCue(head, tail);
    if (name) push(match.index, name, spec, match[0]);
  }

  // 形态 C：裸 JSON
  const fencedRanges = [];
  // 已经认领过的 JSON 区间：同一个调用里嵌着的小对象（参数本身）不能再当成第二个调用，
  // 否则「{"name":"x","parameters":{…}}」会执行两次。
  const claimedRanges = [];
  // 形态 E：工具名独占一行，紧跟参数 JSON。现场（2026-11-16）：网页模型只写了
  // 「已完成分析 / mcp__snowluma__qq_send_message / JSON」，既不匹配任何标签写法，
  // 正文里也没有「调用 xxx」这类提示词，最后整轮被当成终稿交付，调用一次都没执行。
  // 只认目录里真实存在的工具名，普通回答里恰好写出同名行的不会被执行。
  for (const match of text.matchAll(/^[ \t]*`?([A-Za-z_][\w.:-]*)`?[ \t]*\r?\n/gm)) {
    const candidate = nameMap.get(match[1].toLowerCase());
    if (!candidate) continue;
    let pos = match.index + match[0].length;
    while (pos < text.length && /\s/.test(text[pos])) pos += 1;
    if (text[pos] !== '{') continue;
    const span = balancedObject(text, pos);
    if (!span) continue;
    let spec = null;
    try { spec = parseLooseJson(span.text); } catch { continue; }
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) continue;
    const start = match.index + (match[0].length - match[0].replace(/^[ \t]*/, '').length);
    push(start, candidate, spec, text.slice(start, span.end));
    claimedRanges.push([start, span.end]);
  }
  // UNCLOSED_FENCE_RESCUE_V1（2026-12-03）：fencedRanges 以前用 (?:```|$) 匹配未闭合围栏时会一直吞到
  // 文末，把围栏「后面」的合法裸 JSON 也圈进去跳过（连坐）。改成：只圈已闭合围栏；未闭合围栏只圈到
  // 第一个合法工具 JSON 结束处（没有合法 JSON 才圈到文末），围栏外的调用照常认领。
  for (const match of text.matchAll(/```[^\n]*\n[\s\S]*?```/g)) fencedRanges.push([match.index, match.index + match[0].length]);
  for (const match of text.matchAll(/```[ \t]*(eagent_tool|tool_call|tool-call)\b[^\n]*\n/g)) {
    if (fencedRanges.some(([start, end]) => match.index >= start && match.index < end)) continue;
    const markerEnd = match.index + match[0].length;
    const open = text.indexOf('{', markerEnd);
    if (open < 0) { fencedRanges.push([match.index, text.length]); continue; }
    const span = balancedObject(text, open);
    if (!span) { fencedRanges.push([match.index, text.length]); continue; }
    fencedRanges.push([match.index, span.end]);
  }
  for (const object of scanJsonObjects(text)) {
    if (fencedRanges.some(([start, end]) => object.index >= start && object.index < end)) continue;
    if (claimedRanges.some(([start, end]) => object.index > start && object.index < end)) continue;
    let spec = null;
    try { spec = parseLooseJson(object.raw); if (!spec) continue; } catch { continue; }
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) continue;
    const keys = Object.keys(spec);
    if (!keys.length || keys.length > 14) continue;
    const call = callSpecOf(spec);
    if (call && call.name) { push(object.index, call.name, call.args, object.raw); claimedRanges.push([object.index, object.index + object.raw.length]); continue; }
    // 裸 JSON 没写工具名 key：按 JSON 字段特征推断，避免被当成普通对话文本丢弃。
    // 例如 {"key":"...","messages":[...]} → qq_send_message，{"groupId":"...","message":"..."} → qq_send_group_message。
    if (!call || !call.name) {
      const k = Object.keys(spec).map((key) => key.toLowerCase());
      let inferred = '';
      if (k.includes('key') && k.includes('messages')) inferred = 'qq_send_message';
      else if (k.includes('groupid') && k.includes('message')) inferred = 'qq_send_group_message';
      else if (k.includes('userid') && k.includes('message')) inferred = 'qq_send_private_message';
      else if (k.includes('key') && k.includes('messageid')) inferred = 'qq_mark_read';
      else if (k.includes('key') && k.includes('stickerid')) inferred = 'qq_send_sticker';
      if (inferred) {
        const full = toFull(inferred);
        push(object.index, full, spec, object.raw);
        claimedRanges.push([object.index, object.index + object.raw.length]);
        continue;
      }
    }
    if (!names.length) continue;
    const head = text.slice(Math.max(0, object.index - 400), object.index);
    const tail = text.slice(object.index + object.raw.length, object.index + object.raw.length + 400);
    const name = closestCue(head, tail);
    if (name) { push(object.index, name, spec, object.raw); claimedRanges.push([object.index, object.index + object.raw.length]); }
  }

  // 形态 D：内联 func(k="v")
  calls.push(...parseInlineCalls(text, names, toFull));

  if (!calls.length) return [];
  const seen = new Set();
  return calls
    .sort((left, right) => left.index - right.index)
    .filter((call) => {
      const key = call.index + '|' + call.name;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((call) => {
      const spec = { tool: call.name, arguments: call.args };
      const body = JSON.stringify(spec);
      return { tool: 'dsh', body, lines: body.split('\n'), headIdx: -1, raw: call.raw, plain: true, spec, index: call.index, rescued: true };
    });
}
