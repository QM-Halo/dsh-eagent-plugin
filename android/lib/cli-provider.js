/**
 * CLI provider：把本机 opencode 终端当成 EAgent 的「第 N 个网页端模型」。
 *
 * 与网页站点的差异只在「怎么把 payload 送到模型、怎么把回复拿回来」：
 *   - 网页：CDP 写输入框 → 等 DOM 回复
 *   - CLI ：opencode run --format json（同一台机器、同一个 agent loop）
 * 回复之后的解析、工具派发、上下文记忆全部复用同一条 runAgent 主循环，
 * 保证「所有模型走同一套桥接语义」。
 *
 * 会话隔离：一个 DSH agentId 对应一个 opencode session（-s <id>），
 * 落在 .opencode-sessions.json，多个会话可以同时跑不同任务。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const SESSION_PATH = path.join(PLUGIN_ROOT, '.opencode-sessions.json');

/** CLI 能用的免费模型（android.70 逐个实测）。
 *
 * 这份清单是全项目唯一一份：index.js 的 OpenCode provider 直接 import 它，
 * 别再在别处复制一遍 —— 之前 index.js 和这里各存一份，改一处忘一处，
 * 结果两边都还留着三个已经下线的模型。
 *
 * 2026-12-30 用 `opencode models` 核对内置 opencode/ provider 的清单：
 *   ✓ deepseek-v4.1-flash-free   ✓ big-pickle        ✓ flint-v1.1-free
 *   ✓ mimo-v2.6-flash-free       ✓ nemotron-3.5-lightning-free
 *   ✓ nemotron-3.5-super-vl-free ✓ iceman-free      ✓ hy4-flash-free
 *   ✓ muse-ember-1.1-free
 *   ✗ flint-40b-free / seaglass-alpha-free / subq-savant-1.4-free 已不在内置清单
 *   ✗ glm-5.3-flash-free / beam-free / nemotron-3-ultra-free     已下线，回 UnknownError
 *   ✗ jev-1.13-free / tinsel-alpha-free                          403 地区受限
 *
 * OpenCode 终端走内置 opencode provider 的匿名免费额度（按出口 IP 计算），
 * 不复用账号池的 API Key；额度耗尽时要么等该出口 IP 恢复，要么换出口 IP。
 * jev / tinsel 仍留在 Bridge 的 DEFAULT_BRIDGE_MODELS 里（那边会按出口实测标记），
 * 但 CLI 不支持「探测后剔除」，列进来只会让用户选到一个必然报错的模型，故不列。
 */
export const DEFAULT_CLI_MODELS = [
  'opencode/deepseek-v4.1-flash-free',
  'opencode/big-pickle',
  'opencode/crux-alpha-free',
  'opencode/flint-v1.1-free',
  'opencode/mimo-v2.6-flash-free',
  'opencode/nemotron-3.5-lightning-free',
  'opencode/nemotron-3.5-super-vl-free',
  'opencode/iceman-free',
  'opencode/hy4-flash-free',
  'opencode/muse-ember-1.1-free',
];

/** 站点是不是 CLI 型（不是网页/CDP）。 */
export function isCliSite(site) {
  if (!site || typeof site !== 'object') return false;
  return String(site.kind || '').toLowerCase() === 'cli'
    || String(site.provider || '').toLowerCase() === 'opencode';
}

function readSessions() {
  try {
    const data = JSON.parse(fs.readFileSync(SESSION_PATH, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function writeSessions(map) {
  try {
    fs.writeFileSync(SESSION_PATH, JSON.stringify(map, null, 2), 'utf8');
  } catch { /* 落盘失败不影响本轮 */ }
}

function resolveModel(site) {
  const wanted = String(site?.model || '').trim();
  return wanted || DEFAULT_CLI_MODELS[0];
}

function resolveWorkspace(site) {
  const dir = String(site?.workspace || '').trim();
  if (dir && fs.existsSync(dir)) return dir;
  return process.cwd();
}

/** 把 opencode 上游报错翻成人话（和 opencode-adapter 用同一套文案）。 */
function describeUpstreamError(raw) {
  const text = String(raw || '').trim();
  if (!text) return 'opencode 上游报错（没给出具体原因）';
  if (/free usage limit/i.test(text)) {
    return 'opencode 免费额度用完了（Free usage limit reached）。等额度恢复、订阅 OpenCode Go，或在模型列表里换一个还能用的模型。';
  }
  if (/unauthorized|401|invalid api key/i.test(text)) {
    return 'opencode 认证失败：' + text + '（先跑一次 opencode auth login）';
  }
  if (/model is unavailable/i.test(text)) return 'opencode 模型暂不可用：' + text;
  return 'opencode 上游报错：' + text;
}

/** 找 opencode 可执行文件：bin 含路径就查文件，否则沿 PATH 找。 */
function resolveBinary(bin) {
  const name = String(bin || 'opencode').trim() || 'opencode';
  if (name.includes('/')) {
    try { return fs.existsSync(name) ? name : ''; } catch { return ''; }
  }
  const segments = String(process.env.PATH || '/usr/local/bin:/usr/bin:/bin').split(path.delimiter);
  for (const dir of segments) {
    if (!dir) continue;
    const full = path.join(dir, name);
    try { if (fs.existsSync(full)) return full; } catch { /* ignore */ }
  }
  return '';
}

/** 内置兜底实现：dsh-llm-opencode 不存在时也能跑。 */
async function spawnOpenCode({ bin, model, workspace, prompt, sessionId, signal, timeoutMs, onProgress }) {
  // 首次（还没选模型/登录）：弹交互式终端让用户完成初始化，本轮不跑 run，避免卡在 windowsHide 里看不见向导
  // 免费 zen 模型开箱即用，不需要本地登录；只检查可执行文件在不在，
  // 缺了就返回一句能照做的安装提示（手机上弹不出交互终端，别在那儿卡着）。
  if (!resolveBinary(bin)) {
    return { text: '', thinking: '', sessionId: '', failure: `没有找到 opencode 可执行文件（${bin}）。先在终端执行：npm install -g opencode-ai`, stderr: '', code: 1, aborted: false };
  }
  // --thinking：让 opencode 把模型的思考作为 reasoning 事件吐出来（否则只有正文）。
  // --title：显式给标题，跳过 opencode 首次会话的「自动起标题」模型调用（能省 2-5 秒）。
  const args = ['run', '--format', 'json', '--dir', workspace, '-m', model, '--auto', '--thinking'];
  if (!sessionId) args.push('--title', `dsh-${Date.now().toString(36)}`);
  if (sessionId) args.push('-s', sessionId);
  let text = '';
  let thinking = '';
  let steps = '';
  let seen = sessionId;
  let stderr = '';
  let failure = '';
  let aborted = false;

  const childEnv = { ...process.env };
  for (const k of ['http_proxy', 'https_proxy', 'all_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NODE_USE_ENV_PROXY']) delete childEnv[k];
  const child = spawn(bin, args, {
    cwd: workspace,
    env: childEnv,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const kill = () => { try { child.kill(); } catch { /* ignore */ } };
  // 不接住 'error' 会变成未捕获异常，把桥接进程直接带崩。
  child.on('error', (error) => {
    failure = error && error.code === 'ENOENT'
      ? `找不到 opencode 可执行文件（${bin}）。请先安装：npm install -g opencode-ai`
      : `启动 opencode 失败：${error instanceof Error ? error.message : String(error)}`;
    try { child.stdout?.destroy(); } catch { /* ignore */ }
  });
  // 先挂上 close 监听：spawn 失败时 close 可能比后面的 await 更早到。
  const closedPromise = new Promise((resolve) => child.once('close', (code) => resolve(code)));
  const onAbort = () => { aborted = true; kill(); };
  signal?.addEventListener?.('abort', onAbort, { once: true });
  const timer = setTimeout(() => { failure = `opencode 超过 ${Math.round(timeoutMs / 1000)} 秒没有返回，已终止`; kill(); }, timeoutMs);
  // 上游报错时 opencode 只写自己的日志、进程挂着不退出（免费额度用完就是这样）。
  // 跟着日志读，命中 stream error 立刻失败，别让界面白等到超时。
  const ocLog = path.join(os.homedir(), '.local', 'share', 'opencode', 'log', 'opencode.log');
  let logPos = 0;
  try { logPos = fs.statSync(ocLog).size; } catch { logPos = 0; }
  const scanLog = () => {
    if (failure) return;
    let size = 0;
    try { size = fs.statSync(ocLog).size; } catch { return; }
    if (size <= logPos) return;
    let chunk = '';
    try {
      const len = Math.min(size - logPos, 65536);
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(ocLog, 'r');
      fs.readSync(fd, buf, 0, len, logPos);
      fs.closeSync(fd);
      chunk = buf.toString('utf8');
    } catch { return; }
    logPos = size;
    const line = chunk.split(String.fromCharCode(10)).reverse().find((row) => row.includes('message="stream error"'));
    if (!line) return;
    const m = /error.error="([^"]+)"/.exec(line);
    failure = describeUpstreamError(m ? m[1] : line);
    kill();
  };
  const logTimer = setInterval(scanLog, 1200);
  // 90 秒一点输出都没有就当卡住（免费模型排队/限流时常见），快速给出原因。
  let lastOutputAt = Date.now();
  const stallTimer = setInterval(() => {
    if (failure) return;
    if (Date.now() - lastOutputAt > 90000) {
      failure = 'opencode 90 秒没有任何输出（免费模型可能排队或限流），已终止本轮';
      kill();
    }
  }, 5000);
  try {
    child.stdin?.on?.('error', () => {});
    try {
      child.stdin.write(prompt);
      child.stdin.end();
    } catch (error) {
      if (!failure) failure = `写入 opencode 失败：${error instanceof Error ? error.message : String(error)}`;
    }
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-4000); });
    let buffer = '';
    // 边收边报进度：CLI 要等模型跑完才返回，给界面一个「正在回复 N 字」的活信号。
    let lastReportAt = 0;
    const report = () => {
      const now = Date.now();
      if (now - lastReportAt < 400) return;
      lastReportAt = now;
      try { onProgress?.({ chars: text.length, thinking: thinking.length }); } catch { /* ignore */ }
    };
    for await (const chunk of child.stdout) {
      buffer += chunk.toString();
      lastOutputAt = Date.now();
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.sessionID) seen = ev.sessionID;
        if (ev.type === 'text' && typeof ev.part?.text === 'string') { text += ev.part.text; report(); continue; }
        if ((ev.type === 'reasoning' || ev.type === 'thinking') && typeof ev.part?.text === 'string') { thinking += ev.part.text; report(); continue; }
        if (ev.type === 'tool_use' || ev.type === 'tool') {
          const toolName = ev.part?.tool || ev.part?.name || ev.part?.type || '';
          const state = ev.part?.state || {};
          const input = state.input || ev.part?.input || {};
          const status = state.status || '';
          if (toolName) {
            let inputStr = '';
            if (typeof input === 'string') inputStr = input;
            else if (input && typeof input === 'object' && input.command) inputStr = input.command;
            else if (input && typeof input === 'object' && Object.keys(input).length) inputStr = JSON.stringify(input);
            steps += '[调用 ' + toolName + ']' + (inputStr ? ' ' + String(inputStr).slice(0, 200) : '') + (status === 'completed' ? ' ✓' : (status ? ' ' + status : '')) + '\n';
            report();
          }
          continue;
        }
        if (ev.type === 'error') {
          failure = ev.error?.data?.message || ev.error?.message || ev.part?.text || failure || 'opencode 报错';
        }
      }
    }
    const code = await closedPromise;
    return { text, thinking, steps, sessionId: seen, failure, stderr, code, aborted };
  } finally {
    clearTimeout(timer);
    clearInterval(logTimer);
    clearInterval(stallTimer);
    signal?.removeEventListener?.('abort', onAbort);
    try { if (!child.killed) child.kill(); } catch { /* ignore */ }
  }
}

let adapterClassPromise = null;
async function loadAdapterClass() {
  if (!adapterClassPromise) {
    adapterClassPromise = import('../../dsh-llm-opencode/lib/adapter.js')
      .then((mod) => mod.OpenCodeAdapter || null)
      .catch(() => null);
  }
  return adapterClassPromise;
}

const adapterCache = new Map();
async function adapterFor(site) {
  const AdapterClass = await loadAdapterClass();
  if (!AdapterClass) return null;
  const workspace = resolveWorkspace(site);
  const key = workspace;
  if (!adapterCache.has(key)) {
    try {
      adapterCache.set(key, new AdapterClass({
        bin: String(site?.bin || 'opencode'),
        workspace,
        auto: true,
        timeoutMs: Number(site?.timeoutMs) > 0 ? Number(site.timeoutMs) : 600000,
      }, null));
    } catch {
      adapterCache.set(key, null);
    }
  }
  return adapterCache.get(key);
}

/**
 * 把一段 payload 交给 opencode，返回纯文本回复。
 * 同一 agentId 复用同一个 opencode session（多对话隔离）。
 */
export async function cliSend(site, prompt, opts = {}) {
  const text = String(prompt || '');
  if (!text.trim()) throw new Error('CLI 模型收到空消息');
  const agentId = String(opts.agentId || 'default');
  const key = `eagent:${agentId}`;
  const sessions = readSessions();
  const sessionId = sessions[key] || '';
  const model = resolveModel(site);
  const workspace = resolveWorkspace(site);
  const bin = String(site?.bin || 'opencode');
  const timeoutMs = Number(site?.timeoutMs) > 0 ? Number(site.timeoutMs) : 600000;

  const adapter = await adapterFor(site);
  let result;
  if (adapter?.runOnce) {
    result = await adapter.runOnce(model, text, { signal: opts.signal, sessionId });
  } else {
    result = await spawnOpenCode({ bin, model, workspace, prompt: text, sessionId, signal: opts.signal, timeoutMs, onProgress: opts.onProgress });
  }

  if (result.aborted || opts.signal?.aborted) {
    throw Object.assign(new Error('已急停'), { code: 'ABORTED' });
  }
  // 思考/工具过程单独交给调用方（桥接会把它作为 reasoning 块推给 DSH，显示在思考面板里）。
  const thought = [String(result.thinking || '').trim(), String(result.steps || '').trim()].filter(Boolean).join('\n\n');
  if (thought) {
    try { opts.onThinking?.(thought); } catch { /* 回调失败不影响正文 */ }
  }
  if (result.sessionId && result.sessionId !== sessionId) {
    sessions[key] = result.sessionId;
    writeSessions(sessions);
  }
  if (!String(result.text || '').trim() && !String(result.thinking || '').trim() && !String(result.steps || '').trim()) {
    const detail = result.failure
      || String(result.stderr || '').split('\n').filter(Boolean).slice(-2).join(' · ')
      || `退出码 ${result.code}`;
    throw new Error(`OpenCode 没有给出答复：${detail}`);
  }
  return String(result.text || '').trim();
}

/** 只读：当前 agentId → opencode session 映射，给 UI/状态接口用。 */
export function cliSessionInfo(agentId) {
  const sessions = readSessions();
  const key = `eagent:${String(agentId || 'default')}`;
  return {
    agentId: String(agentId || ''),
    sessionId: sessions[key] || '',
    total: Object.keys(sessions).length,
  };
}
