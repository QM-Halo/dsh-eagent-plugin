/**
 * OpenCodeAdapter：把本机 opencode CLI 接成 DSH 的一个模型 provider。
 *
 * 和网页端保持一致的地方：
 *   - 默认把 DSH 工具注册成 opencode 原生工具：模型直接发 tool call，DSH 执行后回贴；
 *     只有 nativeTools:false 时才回退到旧的纯文本 ```json 工具协议（parseReply）
 *   - 同一个流式事件契约（block-start / text-delta / block-end / usage / finish）
 *   - 辅助调用（compaction 等 purpose 非空）当真请求跑，不拒绝
 *   - 工具清单按 DSH 实际给的 tools 渲染，示例里用真实工具名（不能用写死的 bash，
 *     否则模型会照着示例编一个不存在的工具名回来）
 *
 * 不同的地方：opencode 是本机 CLI，跑在固定工作目录里，不经过浏览器/CDP。
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { parseReply, estimateTokens } from './transcript.js';

const SESSION_FILE = path.join(homedir(), '.dsh', 'opencode', 'sessions.json');

/**
 * 上下文窗口按 1,000,000 报：与网页端 adapter 的 CONTEXT_WINDOW 对齐。
 * 报小了 DSH 会先要求压缩 —— 而压缩本身又要调这个模型 —— 一旦压缩失败就直接
 * 报 MODEL_SWITCH_COMPACTION_FAILED，模型根本用不上。
 */
const CAPABILITIES = {
  inputModalities: ['text'],
  context: { contextWindow: 1000000 },
  defaultMaxTokens: 8192,
};

const DEFAULT_PROMPT_CHARS = 160000;
const MAX_TOOLS_LISTED = 160;
const NATIVE_PLUGIN_PATH = fileURLToPath(new URL('./opencode-native-plugin.mjs', import.meta.url));
const NATIVE_TOOL_PREFIX = 'dsh_';
const MAX_NATIVE_TOOL_NAME = 64;
const DISABLED_BUILTIN_TOOLS = [
  'bash',
  'shell',
  // 保留 read 给请求凑一个可用的内置工具：免费模型在 tools 为空时会返回
  // Free usage limit reached；插件工具仍会一起注册，调用时由 before 钩子接管。
  'write',
  'edit',
  'glob',
  'grep',
  'webfetch',
  'fetch',
  'websearch',
  'search',
  'todowrite',
  'todo',
  'task',
  'skill',
  'question',
  'invalid',
  'patch',
  'list',
  'lsp',
  'plan',
  'execute',
];

function readSessions() {
  try {
    const raw = fs.readFileSync(SESSION_FILE, 'utf8');
    const data = JSON.parse(raw);
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function writeSessions(map) {
  try {
    fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true });
    fs.writeFileSync(SESSION_FILE, JSON.stringify(map, null, 2), 'utf8');
  } catch { /* 落盘失败不影响本轮 */ }
}

function prettyModel(id) {
  const tail = String(id).split('/').pop() || String(id);
  return tail
    .split('-')
    .map((piece) => (piece.length <= 3 ? piece.toUpperCase() : piece[0].toUpperCase() + piece.slice(1)))
    .join(' ');
}

function uniqueId(prefix) {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function nativeToolName(name, used) {
  const raw = String(name ?? '').trim() || 'tool';
  let base = `${NATIVE_TOOL_PREFIX}${raw.replace(/[^A-Za-z0-9_-]/g, '_')}`;
  if (base.length > MAX_NATIVE_TOOL_NAME) base = base.slice(0, MAX_NATIVE_TOOL_NAME);
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    const tag = `_${suffix}`;
    candidate = `${base.slice(0, MAX_NATIVE_TOOL_NAME - tag.length)}${tag}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

function nativeToolSpecs(tools) {
  const used = new Set();
  const specs = [];
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (!tool || typeof tool.name !== 'string' || tool.name.trim().length === 0) continue;
    const parameters = tool.parameters && typeof tool.parameters === 'object' && !Array.isArray(tool.parameters)
      ? tool.parameters
      : { type: 'object', properties: {} };
    specs.push({
      name: tool.name,
      nativeName: nativeToolName(tool.name, used),
      description: String(tool.description || tool.name),
      parameters,
    });
  }
  return specs;
}

function nativeConfigContent(existing) {
  let base = {};
  if (existing && String(existing).trim()) {
    try {
      const parsed = JSON.parse(String(existing));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) base = parsed;
    } catch {
      base = {};
    }
  }
  const plugin = Array.isArray(base.plugin) ? [...base.plugin] : [];
  if (!plugin.includes(NATIVE_PLUGIN_PATH)) plugin.push(NATIVE_PLUGIN_PATH);
  const agent = base.agent && typeof base.agent === 'object' && !Array.isArray(base.agent) ? { ...base.agent } : {};
  const current = agent['dsh-native'] && typeof agent['dsh-native'] === 'object' ? agent['dsh-native'] : {};
  const disabled = {};
  for (const name of DISABLED_BUILTIN_TOOLS) disabled[name] = false;
  agent['dsh-native'] = {
    ...current,
    description: 'DSH native tools only',
    mode: 'primary',
    tools: {
      ...(current.tools && typeof current.tools === 'object' && !Array.isArray(current.tools) ? current.tools : {}),
      ...disabled,
      read: true,
    },
  };
  return JSON.stringify({ ...base, plugin, agent });
}

function createNativeRuntime(tools) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'dsh-oc-native-'));
  const specs = nativeToolSpecs(tools);
  const toolsFile = path.join(dir, 'tools.json');
  const pluginLog = path.join(dir, 'plugin.log');
  fs.writeFileSync(toolsFile, JSON.stringify(specs), 'utf8');
  return {
    dir,
    specs,
    toolsFile,
    pluginLog,
    configContent: nativeConfigContent(process.env.OPENCODE_CONFIG_CONTENT),
    cleanup() {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

function readPluginLog(runtime) {
  try {
    return fs.readFileSync(runtime.pluginLog, 'utf8').slice(-4000);
  } catch {
    return '';
  }
}

function blocksOf(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (!block || typeof block !== 'object') return '';
      if (typeof block.text === 'string') return block.text;
      if (block.type === 'tool-call') return `[调用工具 ${block.name}] ${JSON.stringify(block.arguments ?? {})}`;
      return '';
    })
    .filter((piece) => piece.length > 0)
    .join('\n');
}

/** 一条工具签名：ops_bash(command, description?) */
function toolSignature(tool) {
  const schema = tool?.parameters ?? tool?.inputSchema ?? {};
  const properties = schema && typeof schema === 'object' ? schema.properties : undefined;
  if (!properties || typeof properties !== 'object') return '';
  const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
  const names = Object.keys(properties).slice(0, 8).map((key) => (required.includes(key) ? key : `${key}?`));
  return names.join(', ');
}

function renderTools(tools, budget) {
  const lines = [];
  let used = 0;
  for (const tool of tools.slice(0, MAX_TOOLS_LISTED)) {
    if (typeof tool?.name !== 'string' || tool.name.length === 0) continue;
    const description = String(tool.description ?? '').replace(/\s+/g, ' ').slice(0, 120);
    const line = `- ${tool.name}(${toolSignature(tool)})：${description}`;
    if (used + line.length + 1 > budget) break;
    used += line.length + 1;
    lines.push(line);
  }
  return lines.join('\n');
}

/** 模型偶尔会把工具名写短（bash 而不是 ops_bash）：按后缀对一次，能对上就纠正。 */
function resolveToolName(name, tools) {
  const wanted = String(name ?? '').trim();
  if (!wanted) return wanted;
  const names = tools.map((tool) => String(tool?.name ?? '')).filter(Boolean);
  if (names.includes(wanted)) return wanted;
  const lower = wanted.toLowerCase();
  const lowerNames = names.map((entry) => entry.toLowerCase());
  const exactLower = lowerNames.indexOf(lower);
  if (exactLower >= 0) return names[exactLower];
  const suffix = names.find((entry) => entry.toLowerCase().endsWith(`_${lower}`) || entry.toLowerCase().endsWith(lower));
  return suffix || wanted;
}

function buildOpencodePrompt({ system, messages, tools, maxChars, native = false }) {
  const list = Array.isArray(messages) ? messages : [];
  const toolList = Array.isArray(tools) ? tools : [];
  const budget = Math.max(4000, Number(maxChars) || DEFAULT_PROMPT_CHARS);

  const toolNames = new Map();
  for (const message of list) {
    for (const block of Array.isArray(message?.content) ? message.content : []) {
      if (block && block.type === 'tool-call' && typeof block.id === 'string') toolNames.set(block.id, block.name);
    }
  }

  let lastUserIndex = -1;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index]?.role === 'user' && blocksOf(list[index]).trim().length > 0) { lastUserIndex = index; break; }
  }
  const lastUserText = lastUserIndex >= 0 ? blocksOf(list[lastUserIndex]) : '';

  const lastMessage = list.length > 0 ? list[list.length - 1] : undefined;
  let taskBlock;
  let skipTool = false;
  if (lastMessage?.role === 'tool') {
    const name = toolNames.get(lastMessage.toolCallId) ?? '工具';
    const flag = lastMessage.isError === true ? '工具执行失败' : '工具执行结果';
    skipTool = true;
    taskBlock =
      `【用户任务】\n${lastUserText}\n\n【刚刚的${flag}（${name}）】\n${blocksOf(lastMessage).slice(0, Math.round(budget * 0.25))}\n\n` +
      '请根据这个结果继续推进任务：需要更多信息就继续调用工具，任务做完就直接给出最终答复。';
  } else {
    taskBlock = `【用户任务】\n${lastUserText}`;
  }

  const header = native
    ? '你在替我执行一个本地任务。需要动手时直接调用 API 提供的工具（名字以 dsh_ 开头），'
      + '工具会在我的电脑上执行，结果会贴回来。请直接推进任务，不要复述下面这些说明。'
    : '你在替我执行一个本地任务。我这台电脑上有一个执行环境，可以按你的要求调用工具，并把结果贴回来。'
      + '请直接推进任务，不要复述下面这些说明。\n'
      + '【只用这一条通道】不要使用你自带的任何工具（终端/bash/read/write/edit/glob/grep/webfetch/任务/子代理等），'
      + '一次也不要用：那些跑在你自己的环境里，看不到我这台机器，还会被权限拦下来导致整轮失败。'
      + '要动手就只能输出下面的 json 工具块，由我把命令在你机器上执行、再把结果贴给你。';

  const systemText = typeof system === 'string' ? system.trim() : '';

  const exampleTool = toolList.find((tool) => typeof tool?.name === 'string')?.name ?? '工具名';
  const protocol = native
    ? '【工具】直接使用 API 提供的工具；不要输出 json 代码块来假装调用工具，也不要用任何未提供的工具。'
    : toolList.length > 0
    ? `【怎么调用工具】
需要执行操作时，输出一个 json 代码块，块里只有一个对象，name 和 arguments 两个字段都不能少：
\`\`\`json
{"name": "${exampleTool}", "arguments": {}}
\`\`\`
规则：
- name 必须是【可用工具】里出现过的名字，一个字都不能改；arguments 按该工具的参数说明填。
- 一次可以给多个代码块；只调用工具时，代码块之外不要写别的文字。
- 你界面自带的终端/容器/代码解释器/联网工具都不是我这台电脑，不要用，也不要把它们的结果写进回复。
- 在收到【工具执行结果】之前，不要写「已执行」「输出是」「共 N 个」这类结论，也不要猜结果。`
    : '';

  const rules = native
    ? '【输出要求】只输出你此刻要对用户说的话，或直接发起工具调用；不要加「用户：」「助手：」前缀，不要解释这份说明。\n'
      + '【省时间】需要好几个工具才能推进时，可以一次调用多个，不要一个一个等。'
    : '【输出要求】只输出你此刻要对用户说的话（或工具调用块），不要加「用户：」「助手：」前缀，不要解释这份说明。\n'
      + '【省时间】需要好几个工具才能推进时，把你需要的调用一次性全部写出来（多个 json 代码块放在同一条回复里），'
      + '不要一次只给一个调用再等一轮——每多一轮就多等一次。';

  const fixed = [header, systemText ? `【补充指令】\n${systemText.slice(0, 6000)}` : '', taskBlock, protocol, rules]
    .filter((part) => part.length > 0)
    .join('\n\n');

  const remaining = Math.max(0, budget - fixed.length - 200);
  const toolListText = !native && toolList.length > 0 ? renderTools(toolList, Math.max(800, Math.round(remaining * 0.45))) : '';

  // 会话记录：从后往前取，够 budget 就停。
  const pieces = [];
  let usedChars = 0;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index];
    if (index === lastUserIndex) continue;
    if (skipTool && index === list.length - 1) continue;
    const role = message?.role === 'assistant' ? '助手' : message?.role === 'tool' ? '工具结果' : '用户';
    const text = blocksOf(message);
    if (text.trim().length === 0) continue;
    const piece = `【${role}】\n${text.slice(0, 4000)}`;
    if (usedChars + piece.length > remaining - toolListText.length) break;
    pieces.unshift(piece);
    usedChars += piece.length;
  }

  // 顺序很重要：稳定内容放最前面，会变的内容（会话记录、本轮任务）放最后。
  // 模型服务按前缀缓存 prompt：任务块一旦夹在中间，后面所有内容每轮都要重新算。
  const parts = [header];
  if (systemText) parts.push(`【补充指令】\n${systemText.slice(0, 6000)}`);
  if (toolListText) parts.push(`【可用工具】\n${toolListText}`);
  if (protocol) parts.push(protocol);
  parts.push(rules);
  if (pieces.length > 0) parts.push(`【会话记录】\n${pieces.join('\n\n')}`);
  parts.push(taskBlock);
  return parts.join('\n\n');
}

/**
 * harness 的辅助调用（compaction / title 等）：这些不是「用户任务」，只是让模型
 * 处理一段文本。必须真的跑，否则切模型前的上下文压缩永远失败。
 */
function auxPrompt(options) {
  const messages = Array.isArray(options.messages) ? options.messages : [];
  const instruction =
    (typeof options.prompt === 'string' && options.prompt.trim().length > 0 && options.prompt) ||
    (typeof options.system === 'string' && options.system.trim().length > 0 && options.system) ||
    '请把下面这段会话历史压缩成一份要点摘要：保留关键事实、用户要求、已做的决定、涉及的文件路径、还没做完的事项；用中文，纯文本，不要调用任何工具。';
  const history = messages
    .map((message) => {
      const role = message?.role === 'assistant' ? '助手' : message?.role === 'tool' ? '工具结果' : '用户';
      const text = blocksOf(message);
      return text.length > 0 ? `【${role}】\n${text}` : '';
    })
    .filter((piece) => piece.length > 0)
    .join('\n\n');
  return [
    '【这是一次上下文压缩/摘要任务】',
    instruction,
    '【需要处理的会话历史】',
    history || '（没有可处理的会话历史）',
  ].join('\n\n');
}

/**
 * 把 opencode 上游的原始报错翻成人话，让界面直接说清原因（而不是干等超时）。
 */
function describeUpstreamError(raw) {
  const text = String(raw || '').replace(/\\u001b?\[[0-9;]*m/g, '').trim();
  if (!text) return 'opencode 上游报错（没给出具体原因）';
  if (/free usage limit/i.test(text)) {
    return 'opencode 的免费额度用完了（Free usage limit reached）。这个免费模型现在调不通了：订阅 OpenCode Go 之后可以继续用，或者在模型列表里换一个还能用的模型。';
  }
  if (/unauthorized|401|invalid api key/i.test(text)) {
    return `opencode 认证失败：${text}（先跑一次 opencode auth login）`;
  }
  return `opencode 上游报错：${text}`;
}

export class OpenCodeAdapter {
  constructor(config, log) {
    this.config = config;
    this.log = log;
    this.bin = config.bin || 'opencode';
    this.workspace = config.workspace || path.join(process.env.DSH_HOME || path.join(homedir(), '.dsh'), 'workspace');
    this.auto = config.auto !== false;
    this.variant = config.variant || '';
    this.timeoutMs = Number(config.timeoutMs) > 0 ? Number(config.timeoutMs) : 600000;
    this.stallMs = Number(config.stallMs) > 0 ? Number(config.stallMs) : 180000;
    this.retryAttempts = Number(config.retryAttempts) > 0 ? Number(config.retryAttempts) : 3;
    this.maxPromptChars = Number(config.maxPromptChars) > 0 ? Number(config.maxPromptChars) : DEFAULT_PROMPT_CHARS;
    this.nativeTools = config.nativeTools !== false;
    this.models = Array.isArray(config.models) && config.models.length ? config.models.map(String) : ['opencode/deepseek-v4.1-flash-free'];
    this.sessions = readSessions();
    this.children = new Set();
  }

  providerInfo(provider) {
    return { id: provider, name: 'OpenCode 终端' };
  }

  providerRetryPolicy() { return undefined; }
  imageRequestPricing() { return undefined; }

  async listModels(provider) {
    return this.models.map((id) => ({
      provider,
      id,
      name: `${prettyModel(id)} · OpenCode`,
      description: `本机 opencode 终端（工作目录 ${this.workspace}），工具由 DSH 执行`,
      ...CAPABILITIES,
    }));
  }

  async resolveModel(provider, model) {
    const id = this.models.includes(model) ? model : (this.models[0] || model);
    return {
      provider,
      id,
      name: `${prettyModel(id)} · OpenCode`,
      description: `本机 opencode 终端（工作目录 ${this.workspace}）`,
      ...CAPABILITIES,
    };
  }

  async prepareCall(provider, model, signal) {
    return { model: await this.resolveModel(provider, model, signal), stream: (options) => this.stream(options) };
  }

  /** DSH 会话 → opencode 会话（主链路每次给全量上下文，这里只做记录/排查）。 */
  sessionKey(options) {
    const key = options.sessionId || options.eagentAgentId || options.agentId || '';
    return String(key || 'default');
  }

  argsFor(model, sessionId, native = false) {
    const args = ['run', '--format', 'json', '--dir', this.workspace, '-m', model, '--thinking'];
    if (sessionId) args.push('-s', sessionId);
    if (native) args.push('--agent', 'dsh-native');
    else if (this.auto) args.push('--auto');
    if (this.variant) args.push('--variant', this.variant);
    // 显式给标题：不给的话 opencode 每跑一次都先发一遍「起标题」的模型调用，
    // 白多一次往返（实测 6-7 秒 → 4.4 秒）。
    args.push('--title', `dsh-${Date.now().toString(36)}`);
    return args;
  }

  /**
   * 跑一次 opencode，边读边把文本增量 yield 出去（用户马上能看到字），
   * 结束时 return { text, sessionId, failure, stderr, code, aborted, tokens }。
   */
  async *runStream(model, prompt, { signal, tools = [], native = false } = {}) {
    let text = '';
    let seenSession = '';
    let stderr = '';
    let failure = '';
    let aborted = false;
    let stallTimer = null;
    const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0 };
    let nativeRuntime = null;
    let callbackServer = null;
    let callbackTimer = null;
    let callbackToken = '';
    let callbackUrl = '';
    const nativeToolCalls = [];
    let kill = () => {};
    let killHard = () => {};

    if (native && Array.isArray(tools) && tools.length > 0) {
      nativeRuntime = createNativeRuntime(tools);
      callbackToken = randomUUID();
      callbackServer = http.createServer((req, res) => {
        if (req.method !== 'POST' || req.url !== '/tool') {
          res.writeHead(404);
          res.end();
          return;
        }
        if (req.headers['x-dsh-token'] !== callbackToken) {
          res.writeHead(403);
          res.end();
          return;
        }
        let body = '';
        req.setEncoding('utf8');
        req.on('data', (chunk) => {
          body += chunk;
          if (body.length > 2_000_000) {
            body = '';
            req.destroy();
          }
        });
        req.on('end', () => {
          let payload;
          try {
            payload = JSON.parse(body);
          } catch {
            res.writeHead(400);
            res.end();
            return;
          }
          const name = typeof payload?.name === 'string' ? payload.name : '';
          const nativeName = typeof payload?.nativeName === 'string' ? payload.nativeName : '';
          const callID = typeof payload?.callID === 'string' && payload.callID ? payload.callID : uniqueId('call');
          const args = payload?.args && typeof payload.args === 'object' && !Array.isArray(payload.args) ? payload.args : {};
          const spec = nativeRuntime.specs.find((item) => item.nativeName === nativeName || item.name === name);
          if (!nativeToolCalls.some((call) => call.id === callID)) {
            nativeToolCalls.push({
              id: callID,
              name: spec?.name || name || nativeName,
              arguments: JSON.stringify(args),
              unknown: payload?.unknown === true || !spec,
            });
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"ok":true}');
          if (callbackTimer) clearTimeout(callbackTimer);
          callbackTimer = setTimeout(() => {
            callbackTimer = null;
            killHard();
          }, 300);
          if (typeof callbackTimer.unref === 'function') callbackTimer.unref();
        });
      });
      await new Promise((resolve, reject) => {
        callbackServer.once('error', reject);
        callbackServer.listen(0, '127.0.0.1', resolve);
      });
      const address = callbackServer.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      callbackUrl = `http://127.0.0.1:${port}/tool`;
    }

    const queue = [];
    let wake = null;
    let closed = false;
    let final = null;
    const notify = () => {
      if (!wake) return;
      const fn = wake;
      wake = null;
      fn();
    };

    // 每次只送「本轮上下文」，不用 -s 续接 opencode 自己的会话：
    // 否则 DSH 的全量历史 + opencode 侧历史会被重复喂一遍，白白翻倍。
    const childEnv = { ...process.env };
    if (nativeRuntime) {
      childEnv.OPENCODE_CONFIG_CONTENT = nativeRuntime.configContent;
      childEnv.DSH_OC_TOOLS_FILE = nativeRuntime.toolsFile;
      childEnv.DSH_OC_CALLBACK = callbackUrl;
      childEnv.DSH_OC_TOKEN = callbackToken;
      childEnv.DSH_OC_PLUGIN_LOG = nativeRuntime.pluginLog;
    }
    const child = spawn(this.bin, this.argsFor(model, '', Boolean(nativeRuntime)), {
      cwd: this.workspace,
      env: childEnv,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.children.add(child);

    kill = () => { try { child.kill(); } catch { /* ignore */ } };
    killHard = () => { try { child.kill('SIGKILL'); } catch { /* ignore */ } };
    // 可执行文件不存在/没有执行权限时，child 会异步抛 'error'；不接住就是未捕获异常，
    // 会把宿主（DSH 引擎或桥接进程）直接带崩。这里接住并转成一条普通失败信息。
    child.on('error', (error) => {
      const code = error && typeof error === 'object' ? error.code : '';
      failure = code === 'ENOENT'
        ? `找不到 opencode 可执行文件（${this.bin}）。请先安装：npm install -g opencode-ai`
        : `启动 opencode 失败：${error instanceof Error ? error.message : String(error)}`;
      // 'close' 正常会跟着 'error' 到达；再兜一层，避免进程起不来时一直挂住。
      const guard = setTimeout(() => {
        if (closed) return;
        closed = true;
        if (!final) final = { text, sessionId: seenSession, failure, stderr, code: -1, aborted, tokens, toolCalls: nativeToolCalls.slice() };
        notify();
      }, 300);
      if (typeof guard.unref === 'function') guard.unref();
    });
    const onAbort = () => { aborted = true; kill(); };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      if (failure) return;
      failure = `opencode 超过 ${Math.round(this.timeoutMs / 1000)} 秒没有返回，已终止`;
      kill();
    }, this.timeoutMs);
    let lastLogError = '';
    // 卡住看门狗：进程还活着但一段时间没有任何输出，就当它卡住了，别干等到总超时。
    // 超时给到 180 秒：实测本机 opencode 起一次短会话就要 ~28 秒（拉 models.dev + 预填充），
    // 60 秒对稍长的上下文必然误杀；免费模型排队/限流时也不会再秒断。
    const armStall = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        if (failure) return;
        const tail = lastLogError ? `；最近上游报错：${lastLogError}` : '';
        failure = `opencode 已经 ${Math.round(this.stallMs / 1000)} 秒没有任何输出（多半卡在某一步了），已终止${tail}`;
        kill();
      }, this.stallMs);
    };

    // 上游报错时 opencode 既不写在 stdout、也不写 stderr，只在它自己的日志里留一行
    // `message="stream error" ... error.error="AI_APICallError: ..."`，然后进程挂在那儿不退出。
    // 所以这里跟着它的日志文件读，一看到新的 stream error 就立刻结束本轮，把原因说清楚，
    // 不让界面白等几十秒到超时。
    const ocLog = path.join(homedir(), '.local', 'share', 'opencode', 'log', 'opencode.log');
    let logPos = 0;
    try { logPos = fs.statSync(ocLog).size; } catch { logPos = 0; }
    const scanLog = () => {
      if (failure || closed) return;
      let size = 0;
      try { size = fs.statSync(ocLog).size; } catch { return; }
      if (size <= logPos) return;
      let text = '';
      try {
        const len = Math.min(size - logPos, 65536);
        const buf = Buffer.alloc(len);
        const fd = fs.openSync(ocLog, 'r');
        fs.readSync(fd, buf, 0, len, logPos);
        fs.closeSync(fd);
        text = buf.toString('utf8');
      } catch { return; }
      logPos = size;
      // 日志还在长 = opencode 还在干活（可能正在跑它自己的长命令），别把这当成卡死。
      armStall();
      const line = text.split('\n').reverse().find((row) => row.includes('message="stream error"'));
      if (!line) return;
      const m = /error\.error="([^"]+)"/.exec(line) || /error=([^\n]+)$/.exec(line);
      const detail = (m ? m[1] : '').trim();
      lastLogError = describeUpstreamError(detail);
      failure = lastLogError;
      kill();
    };
    const logTimer = setInterval(scanLog, 1500);

    try {
      child.stdin?.on?.('error', () => {});
      try {
        child.stdin.write(prompt);
        child.stdin.end();
      } catch (error) {
        // spawn 失败后 stdin 可能已被销毁，write 会同步抛 ERR_STREAM_DESTROYED。
        if (!failure) failure = `写入 opencode 失败：${error instanceof Error ? error.message : String(error)}`;
      }
      armStall();
      child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-4000); });

      child.stdout.on('data', (chunk) => {
        armStall();
        queue.push(chunk.toString());
        notify();
      });

      child.once('close', (code) => {
        if (callbackTimer) {
          clearTimeout(callbackTimer);
          callbackTimer = null;
        }
        closed = true;
        final = { text, sessionId: seenSession, failure, stderr, code, aborted, tokens, toolCalls: nativeToolCalls.slice() };
        notify();
      });

      let buffer = '';
      let pendingChunk = '';
      for (;;) {
        if (pendingChunk) {
          buffer += pendingChunk;
          pendingChunk = '';
        } else if (queue.length > 0) {
          pendingChunk = queue.shift();
          continue;
        } else if (closed) {
          break;
        } else {
          await new Promise((resolve) => { wake = resolve; });
          continue;
        }

        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          let ev;
          try { ev = JSON.parse(line); } catch { continue; }
          if (ev.sessionID) seenSession = ev.sessionID;
          if (ev.type === 'text' && typeof ev.part?.text === 'string') {
            text += ev.part.text;
            yield { kind: 'text', text: ev.part.text };
            continue;
          }
          // 有的模型（例如 opencode/glm-5.3-flash-free）会把思考内容单独作为 reasoning 事件吐出来，
          // 有的（例如 deepseek-v4.1-flash-free）只给正文、思考只计 token 不对外。这里统一转成
          // DSH 的 reasoning 块，有就显示，没有就自然没有。
          if ((ev.type === 'reasoning' || ev.type === 'thinking') && typeof ev.part?.text === 'string') {
            yield { kind: 'reasoning', text: ev.part.text };
            continue;
          }
          if (ev.type === 'error') {
            failure = ev.error?.data?.message || ev.error?.message || ev.part?.text || failure || 'opencode 报错';
            continue;
          }
          if (ev.type === 'step_finish') {
            const t = ev.part?.tokens;
            if (t && typeof t === 'object') {
              tokens.input += Number(t.input) || 0;
              tokens.output += Number(t.output) || 0;
              tokens.reasoning += Number(t.reasoning) || 0;
              tokens.cacheRead += Number(t.cache?.read) || 0;
            }
          }
        }
      }

      return final;
    } finally {
      clearInterval(logTimer);
      clearTimeout(timer);
      if (stallTimer) clearTimeout(stallTimer);
      signal?.removeEventListener?.('abort', onAbort);
      this.children.delete(child);
      try { if (!child.killed) child.kill(); } catch { /* ignore */ }
      if (callbackTimer) {
        clearTimeout(callbackTimer);
        callbackTimer = null;
      }
      if (callbackServer) {
        try { callbackServer.closeAllConnections?.(); } catch { /* ignore */ }
        try { callbackServer.close(); } catch { /* ignore */ }
      }
      if (nativeRuntime) {
        const pluginLog = readPluginLog(nativeRuntime);
        if (pluginLog && process.env.DSH_OC_NATIVE_DEBUG) this.log?.info?.(`opencode native plugin:\n${pluginLog}`);
        nativeRuntime.cleanup();
      }
    }
  }

  async *stream(options) {
    const finishError = (message, code) => ({ type: 'finish', reason: { kind: 'error', failure: { message, code } } });
    const finishStop = () => ({ type: 'finish', reason: { kind: 'stop' } });
    const model = options.model?.id || this.models[0];

    if (options.signal?.aborted) { yield finishStop(); return; }

    const isAux = options.purpose !== undefined && options.purpose !== null && options.purpose !== '';
    const messages = Array.isArray(options.messages) ? options.messages : [];
    const tools = Array.isArray(options.tools) ? options.tools : [];
    const native = !isAux && this.nativeTools !== false && tools.length > 0;

    let prompt;
    if (isAux) {
      prompt = auxPrompt(options);
    } else {
      prompt = buildOpencodePrompt({ system: options.system, messages, tools, maxChars: this.maxPromptChars, native });
      if (!prompt || prompt.trim().length === 0) {
        yield finishError('opencode: 这条请求里没有可转发的用户消息', 'empty_prompt');
        return;
      }
    }

    const startedAt = Date.now();
    this.log?.info?.(
      `stream start model=${model} purpose=${isAux ? String(options.purpose) : '-'} ` +
        `messages=${messages.length} tools=${tools.length} native=${native} promptChars=${prompt.length}`,
    );

    // 边跑边吐：模型一开口就把增量发出去，DSH 那边立刻能看到字，不用等整段跑完。
    // 一旦出现 ```（工具块开始），后面的内容就先扣住，交给 parseReply 转成 tool-call。
    let hold = '';
    let sealed = false;
    let textBlockOpen = false;
    let streamed = '';
    let reasoning = '';
    let reasonOpen = false;
    let reasonIndex = -1;
    let textIndex = -1;
    let blockIndex = 0;
    let textBlockStart = 0;

    const pull = (delta) => {
      hold += delta;
      if (sealed) return '';
      const fence = hold.indexOf('```');
      const nameAt = hold.indexOf('{"name"');
      let cut = -1;
      if (fence >= 0) cut = fence;
      if (nameAt >= 0 && (cut < 0 || nameAt < cut)) cut = nameAt;
      if (cut >= 0) sealed = true;
      const safe = cut >= 0 ? cut : Math.max(0, hold.length - 8);
      if (safe <= 0) return '';
      const out = hold.slice(0, safe);
      hold = hold.slice(safe);
      return out;
    };

    // 瞬时错误（网络抖动/限流/卡住）导致空输出时自动重试，最多 3 次尝试。
    const MAX_ATTEMPTS = this.retryAttempts;
    const isTransientEmpty = (failure) =>
      /ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|socket|AI_APICallError|stream error|卡在某一步|没有任何输出|没有返回/i
        .test(String(failure || ''));
    let result;
    let attempt = 0;
    for (;;) {
      attempt += 1;
      const iterator = this.runStream(model, prompt, { signal: options.signal, tools, native });
      for (;;) {
        const step = await iterator.next();
        if (step.done) { result = step.value; break; }
        const item = step.value;
        if (item && item.kind === 'reasoning') {
          if (isAux) continue;
          if (textBlockOpen) {
            yield { type: 'block-end', index: textIndex, block: { type: 'text', text: streamed.slice(textBlockStart) } };
            textBlockOpen = false;
          }
          if (!reasonOpen) {
            reasonOpen = true;
            reasonIndex = blockIndex++;
            yield { type: 'block-start', index: reasonIndex, blockType: 'reasoning' };
          }
          reasoning += item.text;
          yield { type: 'reasoning-delta', index: reasonIndex, text: item.text };
          continue;
        }
        const delta = item && typeof item === 'object' ? item.text : item;
        const out = isAux || native ? delta : pull(delta);
        if (!out) continue;
        if (!textBlockOpen) {
          if (reasonOpen) {
            yield { type: 'block-end', index: reasonIndex, block: { type: 'reasoning', text: reasoning } };
            reasonOpen = false;
          }
          textBlockOpen = true;
          textIndex = blockIndex++;
          textBlockStart = streamed.length;
          yield { type: 'block-start', index: textIndex, blockType: 'text' };
        }
        streamed += out;
        yield { type: 'text-delta', index: textIndex, text: out };
      }

      if (result?.toolCalls?.length) break;
      // 有正文就成功；只有「空输出 + 瞬时错误」才重试，其它情况直接往下走（报错/结束）。
      if (result && String(result.text || '').trim()) break;
      if (!isTransientEmpty(result?.failure)) break;
      if (attempt >= MAX_ATTEMPTS) break;
      // 重置流式状态，重试一次
      streamed = '';
      textBlockOpen = false;
      reasoning = '';
      reasonOpen = false;
      reasonIndex = -1;
      textIndex = -1;
      blockIndex = 0;
      textBlockStart = 0;
      hold = '';
      sealed = false;
      this.log?.warn?.(`opencode 空输出（瞬时错误）第 ${attempt}/${MAX_ATTEMPTS} 次，重试：${result?.failure || '无明确原因'}`);
    }

    if (reasonOpen) {
      yield { type: 'block-end', index: reasonIndex, block: { type: 'reasoning', text: reasoning } };
      reasonOpen = false;
    }

    const elapsed = Date.now() - startedAt;
    const tokenText = result?.tokens
      ? `tokens in=${result.tokens.input} out=${result.tokens.output} reasoning=${result.tokens.reasoning} cache=${result.tokens.cacheRead}`
      : '';
    if (result?.aborted || options.signal?.aborted) {
      if (textBlockOpen) yield { type: 'block-end', index: textIndex, block: { type: 'text', text: streamed.slice(textBlockStart) } };
      this.log?.info?.(`stream abort ${elapsed}ms`);
      yield finishStop();
      return;
    }

    if (native && result?.toolCalls?.length && !result.failure) {
      const visibleText = streamed || String(result.text || '');
      if (textBlockOpen) {
        yield { type: 'block-end', index: textIndex, block: { type: 'text', text: streamed.slice(textBlockStart) } };
        textBlockOpen = false;
      } else if (visibleText.trim().length > 0) {
        textIndex = blockIndex++;
        yield { type: 'block-start', index: textIndex, blockType: 'text' };
        yield { type: 'text-delta', index: textIndex, text: visibleText };
        yield { type: 'block-end', index: textIndex, block: { type: 'text', text: visibleText } };
      }
      const blocked = result.toolCalls.find((call) => call.unknown);
      if (blocked) {
        yield finishError(`opencode 试图调用未提供的工具：${blocked.name || '未知工具'}`, 'opencode_native_tool');
        return;
      }
      let index = blockIndex;
      for (const call of result.toolCalls) {
        const id = call.id || uniqueId('call');
        const args = typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {});
        yield { type: 'block-start', index, blockType: 'tool-call' };
        yield { type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: args };
        yield { type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: args } };
        index += 1;
      }
      const inputTokens = result.tokens?.input || estimateTokens(prompt);
      const outputTokens = result.tokens?.output || estimateTokens(visibleText + result.toolCalls.map((call) => call.arguments).join(''));
      yield { type: 'usage', usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens } };
      this.log?.info?.(`stream finish: native tool-calls=${result.toolCalls.length} ${elapsed}ms ${tokenText}`);
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
      return;
    }

    if (!result || !String(result.text || '').trim()) {
      const clean = (value) => String(value || '').replace(/\u001b?\[[0-9;]*m/g, '');
      const rawDetail =
        result?.failure ||
        clean(result?.stderr).split('\n').filter(Boolean).slice(-3).join(' · ') ||
        `退出码 ${result?.code}`;
      const detail = /permission requested/i.test(rawDetail)
        ? native
          ? `${rawDetail}（原生工具桥接没有接管这次调用）`
          : `${rawDetail}（opencode 想用它自带的工具动手，被权限拦住了；它该只用 eagent_tool 代码块把活交给 DSH）`
        : rawDetail;
      if (textBlockOpen) yield { type: 'block-end', index: textIndex, block: { type: 'text', text: streamed.slice(textBlockStart) } };
      yield finishError(`opencode 没有给出答复：${detail}`, 'opencode_empty');
      return;
    }

    // 超时/卡住被杀时，opencode 往往已经吐了一半正文；以前这种情况被当成正常结束，
    // 界面上就看到「转了半天然后停住」。现在明确报错，但已收到的字仍然给出去。
    if (result?.failure) {
      if (textBlockOpen) yield { type: 'block-end', index: textIndex, block: { type: 'text', text: streamed.slice(textBlockStart) } };
      (this.log?.warn || this.log?.info)?.(`stream failure ${elapsed}ms ${tokenText}: ${result.failure}`);
      yield finishError(`opencode 中途出错：${result.failure}`, 'opencode_failed');
      return;
    }

    const key = this.sessionKey(options);
    if (result.sessionId && result.sessionId !== this.sessions[key]) {
      this.sessions[key] = result.sessionId;
      writeSessions(this.sessions);
    }

    const finalText = result.text;
    const inputTokens = result.tokens?.input || estimateTokens(prompt);
    const outputTokens = result.tokens?.output || estimateTokens(finalText);

    // 辅助调用（compaction 等）：原样吐文本，不解析工具块。
    if (isAux) {
      if (!textBlockOpen) {
        textBlockOpen = true;
        textIndex = blockIndex++;
        yield { type: 'block-start', index: textIndex, blockType: 'text' };
        yield { type: 'text-delta', index: textIndex, text: finalText };
      }
      yield { type: 'block-end', index: textIndex, block: { type: 'text', text: finalText } };
      yield { type: 'usage', usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens } };
      this.log?.info?.(`stream finish: stop(aux) chars=${finalText.length} ${elapsed}ms ${tokenText}`);
      yield finishStop();
      return;
    }

    const parsed = native ? { text: finalText, toolCalls: [] } : parseReply(finalText);
    const visible = parsed.text ?? '';
    if ((parsed.malformed ?? 0) > 0) this.log?.warn?.(`工具调用格式不完整（${parsed.malformed} 处），已从正文里剔除`);

    if (textBlockOpen) {
      yield { type: 'block-end', index: textIndex, block: { type: 'text', text: (visible || streamed).slice(textBlockStart) } };
    } else if (visible.trim().length > 0) {
      textIndex = blockIndex++;
      yield { type: 'block-start', index: textIndex, blockType: 'text' };
      yield { type: 'text-delta', index: textIndex, text: visible };
      yield { type: 'block-end', index: textIndex, block: { type: 'text', text: visible } };
    }

    let index = blockIndex;
    for (const call of parsed.toolCalls ?? []) {
      const name = resolveToolName(call.name, tools);
      const id = uniqueId('call');
      yield { type: 'block-start', index, blockType: 'tool-call' };
      yield { type: 'tool-call-delta', index, id, name, argumentsDelta: call.arguments };
      yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: call.arguments } };
      index += 1;
    }

    yield { type: 'usage', usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens } };

    const callCount = (parsed.toolCalls ?? []).length;
    if (callCount > 0) {
      this.log?.info?.(`stream finish: tool-calls=${callCount} ${elapsed}ms ${tokenText}`);
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
      return;
    }

    if (!textBlockOpen && visible.trim().length === 0) {
      yield finishError(`opencode 只返回了空白内容（${finalText.slice(0, 120)}）`, 'opencode_empty');
      return;
    }

    this.log?.info?.(`stream finish: stop chars=${visible.length} ${elapsed}ms ${tokenText}`);
    yield finishStop();
  }

  async dispose() {
    for (const child of this.children) { try { child.kill(); } catch { /* ignore */ } }
    this.children.clear();
  }
}
