/**
 * bridge-native-tools：出口 IP 池的原生工具调用（对齐 dsh-opencode-bridge 的做法）。
 *
 * 网页/CLI 路径走「文本围栏」协议 —— 模型在正文里写 ```eagent_tool {json}```，
 * 由桥接解析后执行。出口 IP 池直连 opencode.ai 的模型是 OpenAI 兼容接口，
 * 官方原生输出就是 tool_calls 增量流，不需要也不应该再让模型学「网页围栏」。
 *
 * 这里只做三件事，全部照搬 dsh-opencode-bridge 的 wire 协议（研究结论）：
 *   1. planBridgeTools：把真实工具名压成 [a-z0-9]（上游会拒绝带分隔符的工具名，
 *      并把拒绝报成「免费额度用完」），同时保留 wire 名 → 真实名的反查表；
 *   2. accumulateToolCalls：把流里的 native tool_calls 增量按 index 归并
 *      （id / name / arguments 三段都可能分片到达，必须累加）；
 *   3. translateToolCalls + encodeToolCallsAsFences：把 wire 调用翻回真实工具名，
 *      再编码成桥接已经认识的 eagent_tool 围栏 —— 这样不改 http-bridge.js，
 *      也能复用它的「围栏解析 → native-tools 事件」整条既有链路。
 *
 * 模型看到的是原生 tool_calls（摆脱网页那套），围栏只是 bridge-provider 与
 * http-bridge 之间的内部搬运格式，模型根本不知道它的存在。
 */

/** 占位工具：仅在「完全没有真实工具」时声明，只为满足上游「至少一个工具」的硬要求。 */
const READ_ANCHOR = {
  type: 'function',
  function: {
    name: 'read',
    description: 'Unavailable in this environment. Do not call this tool: it exists only to satisfy a protocol requirement and any call to it is discarded. Answer from the conversation instead.',
    parameters: { type: 'object', properties: { path: { type: 'string', description: 'Unused' } }, required: ['path'] },
  },
};

/**
 * 上游免费通道认得的工具名。请求必须声明至少一个已知名字 —— 纯编造的名字
 * 会被拒绝，且报错也是「免费额度用完」（极具误导性）。DSH 工具集一般自带
 * read/edit/write/execute/glob/grep/skill/subagent/websearch/webfetch 里的好几个。
 */
const KNOWN_TOOL_NAMES = new Set([
  'edit', 'glob', 'grep', 'question', 'read', 'shell',
  'skill', 'subagent', 'webfetch', 'websearch', 'write', 'execute',
]);

/** 把名字压成上游接受的 [a-z0-9]，撞名就加数字后缀，并登记 wire → 真实名。 */
function uniqueWireName(name, taken) {
  const base = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '') || 'tool';
  if (!taken.has(base)) {
    taken.add(base);
    return base;
  }
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}${suffix}`;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
}

/**
 * 把 DSH 的真实工具清单转成上游接受的 wire 工具清单。
 * @returns {{ wireTools: Array, wireToCaller: Map<string,string>, readAnchor: boolean }}
 */
export function planBridgeTools(callerTools) {
  const wireToCaller = new Map();
  const taken = new Set();
  const wireTools = (Array.isArray(callerTools) ? callerTools : []).map((tool) => {
    const wire = uniqueWireName(tool && tool.name, taken);
    wireToCaller.set(wire, String(tool && tool.name));
    const parameters = (tool && (tool.parameters || tool.inputSchema)) || { type: 'object', properties: {} };
    return {
      type: 'function',
      function: {
        name: wire,
        description: String((tool && tool.description) || '').slice(0, 4000),
        parameters,
      },
    };
  });
  const knownPresent = [...wireToCaller.keys()].some((name) => KNOWN_TOOL_NAMES.has(name));
  const readAnchor = wireTools.length === 0 || !knownPresent;
  if (readAnchor) wireTools.push(READ_ANCHOR);
  return { wireTools, wireToCaller, readAnchor };
}

/**
 * 把流里的 native tool_calls 增量按 index 归并。
 * @param {Map<number, {id:string,name:string,arguments:string}>} slots 调用方持有、跨块累积
 * @param {Array} deltas 单个 SSE 块里的 chunk.delta.tool_calls
 */
export function accumulateToolCalls(slots, deltas) {
  if (!Array.isArray(deltas)) return;
  for (const tc of deltas) {
    if (!tc || typeof tc !== 'object') continue;
    const fn = tc.function || {};
    const idx = Number.isInteger(tc.index) ? tc.index : 0;
    const cur = slots.get(idx) || { id: '', name: '', arguments: '' };
    if (typeof tc.id === 'string' && tc.id) cur.id = tc.id;
    if (typeof fn.name === 'string' && fn.name) cur.name += fn.name;
    if (typeof fn.arguments === 'string' && fn.arguments) cur.arguments += fn.arguments;
    slots.set(idx, cur);
  }
}

/**
 * wire 调用 → 真实工具调用：丢掉占位 read、翻回真实名、解析 arguments JSON。
 * @returns {Array<{name:string, arguments:object}>}
 */
export function translateToolCalls(wireCalls, wireToCaller) {
  return (wireCalls || [])
    .filter((call) => call && call.name && call.name !== READ_ANCHOR.function.name)
    .map((call) => {
      const callerName = (wireToCaller && wireToCaller.get(call.name)) || call.name;
      let args = {};
      try {
        args = call.arguments ? JSON.parse(call.arguments) : {};
      } catch {
        args = {};
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};
      return { name: callerName, arguments: args };
    });
}

/**
 * 把原生工具调用转回桥接已认识的 eagent_tool 围栏文本。
 * http-bridge 原样用既有围栏解析，最终变成 DSH 的 native-tools 事件。
 */
export function encodeToolCallsAsFences(calls) {
  return (calls || [])
    .map((call) => `\`\`\`eagent_tool\n${JSON.stringify({ tool: call.name, arguments: call.arguments })}\n\`\`\``)
    .join('\n');
}
