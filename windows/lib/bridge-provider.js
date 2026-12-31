/**
 * Bridge provider：HTTP 直连 opencode.ai 免费推理池，对齐 dsh-opencode-bridge 协议。
 *
 * 与 CLI 站点的差异只在「怎么把 payload 送到模型、怎么把回复拿回来」：
 *   - CLI ：本机 opencode run --format json（走 opencode CLI，额度与 HTTP 共用同一出口 IP）
 *   - Bridge：直接 HTTPS POST 到 opencode.ai/inference/openai/v1/chat/completions，
 *             可挂「出口代理池」——不同代理出口 = 不同额度池（用户核心理念）。
 * 回复之后的解析、工具派发、上下文记忆全部复用同一条 runAgent 主循环。
 *
 * 自包含零依赖：http/https + net/tls 手写代理隧道（CONNECT / SOCKS4/5），
 * 不依赖 undici / socks（eagent 的 node_modules 里没有）。
 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';
import dns from 'node:dns';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, realpathSync } from 'node:fs';
import { bunFetch } from './bun-tls.js';
import { shapeFreeChatPayload, restoreShapedToolName } from './opencode-free-shaping.js';
// RUNTIME_PARAMS_V1（m13846）：并发/超时/冷却都可由用户调。
import { readRuntime } from './runtime-config.js';
import { warpStatus, readyWarpProxies, markExitState, batchProxies, segOfProxy } from './warp-egress.js';

import { swallow } from './swallow.js';
import { blog } from './bridge-log.js';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const SESSION_PATH = path.join(PLUGIN_ROOT, '.bridge-sessions.json');
const PROBE_CACHE_PATH = path.join(PLUGIN_ROOT, '.bridge-probe.json');
// LAST_PROXY_V1：记录「最近一次真正跑通的出口」，供面板显示（m09516）。
// 桥接和面板是两个进程，内存传不过去，所以落一个小文件。
const LAST_PROXY_PATH = path.join(PLUGIN_ROOT, '.bridge-last.json');
// MODEL_AWARE_V1（m15036）：面板「模型状态」页把「哪个出口对哪个模型有额度」
// 写在 .bridge-matrix.json 里。发送时按这份结果优先挑「这个模型确实有额度」
// 的出口，而不是盲试 —— 用户选了哪个模型，就保证先试对它真能出字的通道。
const MATRIX_PATH = path.join(PLUGIN_ROOT, '.bridge-matrix.json');

/**
 * 面板探活写下的结果（代理字符串 → {ok, ms, at}）。
 * 桥接和面板是两个进程，内存里的 PROXY_HEALTH 各算各的；没这份缓存的话
 * 桥接一重启就忘了哪些出口能连，每轮又要从头试 24 个死代理。
 * 文件很小（几百条），按 mtime 缓存，改了才重读。
 */
let probeCacheLoaded = { at: 0, data: {} };
export function loadProbeCache() {
  try {
    const st = fs.statSync(PROBE_CACHE_PATH);
    if (st.mtimeMs <= probeCacheLoaded.at) return probeCacheLoaded.data;
    const data = JSON.parse(fs.readFileSync(PROBE_CACHE_PATH, 'utf8'));
    probeCacheLoaded = { at: st.mtimeMs, data: data && typeof data === 'object' ? data : {} };
    return probeCacheLoaded.data;
  } catch {
    return probeCacheLoaded.data;
  }
}

const DEFAULT_BASE_URL = 'https://opencode.ai/inference/openai/v1';
const DEFAULT_API_KEY = 'public';
const DEFAULT_USER_AGENT = 'opencode/latest/2.1.1/cli';
const MAX_TOKENS = 32000;

// —— ID 编码（对齐 bridge：ses_/msg_ + 48bit 时间戳 + 14 base62）——
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const MASK48 = (1n << 48n) - 1n;
let lastIdMs = 0;
let idCounter = 0;
function nextIdValue() {
  const now = Date.now();
  if (now !== lastIdMs) { lastIdMs = now; idCounter = 0; }
  idCounter = Math.min(idCounter + 1, 16);
  return BigInt(now) * 0x1000n + BigInt(idCounter);
}
function random14() {
  let out = '';
  for (let i = 0; i < 14; i++) out += BASE62[Math.floor(Math.random() * 62)];
  return out;
}
function mintSessionId() {
  return 'ses_' + (~nextIdValue() & MASK48).toString(16).padStart(12, '0') + random14();
}
function mintRequestId() {
  return 'msg_' + (nextIdValue() & MASK48).toString(16).padStart(12, '0') + random14();
}

/**
 * 免费模型默认列表（裸 id，不带 opencode/ 前缀）。
 * MODEL_LIST_V2（m14972）：跟 `/inference/openai/v1/models` 里的 12 个零定价模型
 * 逐一对齐过 —— 之前漏了 tinsel-alpha-free。上游模型会变，面板「模型状态」页
 * 是唯一能反映「此刻真能不能用」的地方（region 限制只影响个别模型）。
 */
let matrixLoaded = { at: 0, data: {} };
function loadMatrixCache() {
  try {
    const st = fs.statSync(MATRIX_PATH);
    if (st.mtimeMs <= matrixLoaded.at) return matrixLoaded.data;
    const d = JSON.parse(fs.readFileSync(MATRIX_PATH, 'utf8'));
    matrixLoaded = { at: st.mtimeMs, data: d && typeof d === 'object' && !Array.isArray(d) ? d : {} };
    return matrixLoaded.data;
  } catch { return matrixLoaded.data; }
}

/** 这条出口对某个模型是否有额度（以面板实测结果为准，超时算没测过）。 */
export function modelOkOf(proxy, model) {
  if (!proxy || !model) return false;
  const rec = loadMatrixCache()[`${proxy}\n${model}`];
  if (!rec || !rec.at || !rec.ok) return false;
  let fresh = 1800000;
  try { fresh = Math.max(60000, Number(readRuntime().resultFreshMs) || 1800000); } catch { /* ignore */ }
  return Date.now() - rec.at < fresh;
}

export const DEFAULT_BRIDGE_MODELS = [
  'deepseek-v4.1-flash-free',
  'mimo-v2.6-flash-free',
  'big-pickle',
  'flint-40b-free',
  'nemotron-3.5-lightning-free',
  'nemotron-3.5-super-vl-free',
  'iceman-free',
  'hy4-flash-free',
  'subq-savant-1.4-free',
  'jev-1.13-free',
  'seaglass-alpha-free',
  'tinsel-alpha-free',
];

/** 站点是不是 Bridge 型（HTTP 直连，不是网页/CDP，也不是 CLI 子进程）。 */
export function isBridgeSite(site) {
  if (!site || typeof site !== 'object') return false;
  return String(site.kind || '').toLowerCase() === 'bridge';
}

// —— 代理入口解析（对齐 proxy-pool normalizeEntry）——
function normalizeProxy(raw) {
  let s = String(raw || '').trim();
  if (!s || s === 'direct' || s === 'none') return null; // 本机直连
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'http://' + s;
  let parsed;
  try { parsed = new URL(s); } catch { return null; }
  let type = (parsed.protocol || '').replace(/:$/, '').toLowerCase();
  const host = parsed.hostname || '';
  if (!host) return null;
  if (type === 'socks') type = 'socks5h'; // socks: 别名 = 远端 DNS
  if (!['http', 'https', 'socks4', 'socks4a', 'socks5', 'socks5h'].includes(type)) return null;
  let port = Number(parsed.port) || 0;
  if (!port) {
    if (type === 'http') port = 80;
    else if (type === 'https') port = 443;
    else port = 1080;
  }
  const user = parsed.username ? decodeURIComponent(parsed.username) : '';
  const pass = parsed.password ? decodeURIComponent(parsed.password) : '';
  return { type, host, port, user, pass };
}

function normalizeProxyList(rawList) {
  const list = Array.isArray(rawList) ? rawList : [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const p = normalizeProxy(raw);
    if (!p) continue; // 桥接不走直连，无效条目直接跳过
    const key = `${p.type}|${p.host}|${p.port}|${p.user}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

/** 从站点配置拿出口代理列表：site.proxies（数组）优先，其次 site.proxy（单条）。 */
export function proxyListOf(site) {
  const arr = Array.isArray(site?.proxies) ? site.proxies : [];
  if (!arr.length && site?.proxy) arr.push(site.proxy);
  // NO_DIRECT_V1（m10386）：桥接不走本机出口，空列表就返回空。
  return normalizeProxyList(arr).filter(Boolean);
}

// —— 出口健康度：连不上 / 限流的代理短期冷却，发送时优先跳过 ——
const PROXY_HEALTH = new Map();
// 出口额度用完后的冷却时长：默认 30 分钟，最少 5 分钟。
// 目的是别再对同一个已经空了的额度池反复往返，而不是放弃换 IP。
// RUNTIME_PARAMS_V1：冷却时长可由用户调。用函数包裹，改完即时生效。
const QUOTA_COOL_MS = () => readRuntime().coolMs;
const QUOTA_COOL_MIN_MS = 5 * 60 * 1000;
const DEAD_HARD_MS = () => readRuntime().coolMs;

function healthKey(proxy) {
  return proxy ? `${proxy.type}|${proxy.host}|${proxy.port}|${proxy.user}` : 'direct';
}
function asProxy(raw) {
  if (raw && typeof raw === 'object' && raw.host) return raw;
  return normalizeProxy(raw);
}
export function isProxyCooling(raw, now = Date.now()) {
  const rec = PROXY_HEALTH.get(healthKey(asProxy(raw)));
  return !!(rec && rec.deadUntil > now);
}
export function markProxyFailure(raw, err) {
  const proxy = asProxy(raw);
  if (!proxy) return;
  const key = healthKey(proxy);
  const rec = PROXY_HEALTH.get(key) || { fails: 0, deadUntil: 0, lastError: '' };
  rec.fails += 1;
  const code = String((err && err.code) || '');
  const message = String((err && err.message) || err || '').slice(0, 160);
  rec.lastError = message;
  rec.ok = false;
  // QUOTA_PER_EXIT_V1（m11331）：额度是**按出口 IP 分开计**的 —— 这就是这个插件存在的
  // 全部理由。同一瞬间并发测 8 个出口，各自 429 的 retry-after 换算成绝对重置时刻
  // 相差 46 分钟、7 个不同取值（见文档 android.37 节），所以「这条出口额度用完」
  // 只说明**这个 IP 的池子空了**，必须把它冷却掉、换下一个 IP 继续试。
  // （早期版本误判成「全局共用额度」，见到 2 个 429 就收摊，正好把这个功能掐死。）
  const quota = code === 'FREE_USAGE_LIMIT' || code === 'RATE_LIMIT' || /429|free usage|额度|限流/i.test(message);
  if (quota) {
    rec.quotaAt = Date.now();
    // 冷却到它报的重置时刻（有就用），否则按 30 分钟算 —— 期间不会再浪费一次往返。
    const reset = Number(err && (err.resetInMs || err.retryAfterMs)) || 0;
    const cool = QUOTA_COOL_MS();
    rec.deadUntil = Date.now() + Math.max(QUOTA_COOL_MIN_MS, Math.min(reset || cool, cool));
    PROXY_HEALTH.set(key, rec);
    return;
  }
  rec.deadUntil = Date.now() + DEAD_HARD_MS();
  PROXY_HEALTH.set(key, rec);
}
/** 把代理对象还原成可展示/可存档的 URL 文本（与池子里的字符串保持一致）。 */
export function proxyRawText(raw) {
  const proxy = asProxy(raw);
  if (!proxy) return '';
  const auth = proxy.user ? `${encodeURIComponent(proxy.user)}${proxy.pass ? ':' + encodeURIComponent(proxy.pass) : ''}@` : '';
  return `${proxy.type}://${auth}${proxy.host}:${proxy.port}`;
}

export function markProxySuccess(raw) {
  const proxy = asProxy(raw);
  if (proxy) PROXY_HEALTH.delete(healthKey(proxy));
}

/** 记下最近一次实际使用的出口（面板读它显示「正在使用」）。 */
function writeLastProxy(rec) {
  try { fs.writeFileSync(LAST_PROXY_PATH, JSON.stringify(rec, null, 2), 'utf8'); } catch { /* 落盘失败不影响发送 */ }
}

/** 只读：最近一次实际使用的出口（没有则返回 null）。 */
export function readLastProxy() {
  try {
    const data = JSON.parse(fs.readFileSync(LAST_PROXY_PATH, 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch { return null; }
}

// —— 会话持久化（一个 agentId → 一个 bridge session，跨轮复用）——
function readSessions() {
  try {
    const data = JSON.parse(fs.readFileSync(SESSION_PATH, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch { return {}; }
}
function writeSessions(map) {
  try { fs.writeFileSync(SESSION_PATH, JSON.stringify(map, null, 2), 'utf8'); } catch { /* 落盘失败不影响本轮 */ }
}

function resolveModel(site) {
  const wanted = String(site?.model || '').trim();
  const bare = wanted.replace(/^opencode\//, '');
  // AUTO_MODEL_REMOVED_V1（m17628）：原来这里有个「自动（挑有额度的）」，用户
  // 明确说那是理解错了 —— 模型必须由用户自己选死，插件只负责换出口找额度。
  return bare || DEFAULT_BRIDGE_MODELS[0];
}

function resolveBaseUrl(site) {
  const u = String(site?.baseUrl || '').trim();
  return (u || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

function resolveApiKey(site) {
  return String(site?.apiKey || '').trim() || DEFAULT_API_KEY;
}

// —— 环境块（协议闸门：system 必须含 <env> 块）——
//
// ENV_BLOCK_FIX_V1：这行临时目录的写法**决定能不能出字**，不是装饰。
//
// 实测（同机、同指纹、同 tools，只换 env 块）：
//   插件旧写法 `~/.opencode/tmp`        → 429 FreeUsageLimitError
//   官方写法 `realpathSync(os.tmpdir()/opencode)` → 200，正常流式出字
// 交叉验证：env 换官方版即可 200，anchor 用哪版都行 —— 所以闸门卡在 env 这行。
//
// 旧写法的两个问题：① 那个目录在 proot 里根本不存在；
// ② 官方客户端用的是 tmpdir 下的 opencode 目录，且取 realpath 后的真实路径
//    （手机的 proot /tmp 常是符号链接，未解析的路径与官方捕获不一致）。
// 这也解释了「dsh-opencode-bridge 能用、我们的探针全 429」——
// 前者按官方 derivations 生成，后者照抄了一份错的。
function opencodeTmpDir() {
  const base = path.join(os.tmpdir(), 'opencode');
  try {
    realpathSync(base);
  } catch { /* 不存在就用字面路径，别为此抛错 */ }
  try {
    return realpathSync(base);
  } catch {
    return base;
  }
}
function environmentBlock(cwd) {
  const tmp = opencodeTmpDir();
  const root = gitRootOf(cwd);
  return [
    '<env>',
    `  Working directory: ${cwd}`,
    `  Workspace root folder: ${root ?? cwd}`,
    `  Is directory a git repo: ${root !== undefined ? 'yes' : 'no'}`,
    `  Platform: ${process.platform || 'linux'}`,
    `  Prefer ${tmp} over generic system temporary directories such as /tmp; it is pre-created and approved for external access.`,
    '</env>',
  ].join('\n');
}
/** 向上找 .git，跟官方客户端的 worktree 探测一致。 */
function gitRootOf(dir) {
  for (;;) {
    try {
      if (existsSync(path.join(dir, '.git'))) return dir;
    } catch { /* 当非 git */ }
    const parent = path.join(dir, '..');
    if (parent === dir) return undefined;
    dir = parent;
  }
}
function requestEnvironment() {
  const cwd = process.cwd();
  const root = gitRootOf(cwd);
  return {
    workingDirectory: cwd,
    workspaceRoot: root ?? cwd,
    isGitRepo: root !== undefined,
    platform: process.platform,
  };
}
function buildSystem(envBlock) {
  return `Today's date: ${new Date().toISOString().slice(0, 10)}\n\nHere is some useful information about the environment you are running in:\n${envBlock}`;
}

// 协议闸门：至少声明 1 个已知工具名，否则上游拒绝。
const READ_ANCHOR = {
  type: 'function',
  function: {
    name: 'read',
    description: 'Unavailable in this environment. Do not call this tool.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
};

// —— 代理隧道（手写，零依赖）——
function dnsLookup(host) {
  return new Promise((resolve) => {
    if (net.isIP(host)) { resolve(host); return; }
    dns.lookup(host, { all: true }, (err, addrs) => {
      if (err || !addrs || !addrs.length) { resolve(''); return; }
      const v4 = addrs.find((a) => a.family === 4);
      resolve((v4 || addrs[0]).address);
    });
  });
}

function socks4Connect(socket, host, port, remoteDns, proxy, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('SOCKS4 握手超时')), timeoutMs);
    const fail = (err) => { clearTimeout(timer); socket.destroy(); reject(err); };
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 8) return;
      clearTimeout(timer);
      socket.removeListener('data', onData);
      if (buf[1] !== 0x5a) return fail(new Error('SOCKS4 连接被拒绝'));
      resolve();
    };
    socket.on('data', onData);
    socket.on('error', fail);
    const doConnect = (ip) => {
      const ipBuf = ip.split('.').map((n) => Number(n));
      const header = Buffer.from([0x04, 0x01, (port >> 8) & 0xff, port & 0xff, ...ipBuf]);
      const userBuf = Buffer.from(proxy.user || '', 'utf8');
      socket.write(Buffer.concat([header, userBuf, Buffer.from([0x00])]));
    };
    if (remoteDns) {
      // SOCKS4a：IP 用 0.0.0.x 占位，hostname 跟在 userid 后。
      const header = Buffer.from([0x04, 0x01, (port >> 8) & 0xff, port & 0xff, 0, 0, 0, 1]);
      const userBuf = Buffer.from(proxy.user || '', 'utf8');
      const hostBuf = Buffer.from(host, 'utf8');
      socket.write(Buffer.concat([header, userBuf, Buffer.from([0x00]), hostBuf, Buffer.from([0x00])]));
    } else {
      dnsLookup(host).then((ip) => { if (!ip) return fail(new Error('DNS 解析失败：' + host)); doConnect(ip); }).catch(fail);
    }
  });
}

function socks5Connect(socket, host, port, remoteDns, proxy, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('SOCKS5 握手超时')), timeoutMs);
    const fail = (err) => { clearTimeout(timer); socket.destroy(); reject(err); };
    let stage = 0; // 0=greeting, 1=auth, 2=connect
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 2) {
        if (buf[0] !== 0x05 || buf[1] === 0xff) return fail(new Error('SOCKS5 无可用认证方式'));
        if (buf[1] === 0x02) {
          stage = 1;
          const u = Buffer.from(proxy.user || '', 'utf8');
          const p = Buffer.from(proxy.pass || '', 'utf8');
          socket.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
        } else {
          stage = 2; buf = Buffer.alloc(0);
          sendConnect();
        }
      } else if (stage === 1 && buf.length >= 2) {
        if (buf[0] !== 0x01 || buf[1] !== 0x00) return fail(new Error('SOCKS5 认证失败'));
        stage = 2; buf = Buffer.alloc(0);
        sendConnect();
      } else if (stage === 2 && buf.length >= 5) {
        if (buf[0] !== 0x05 || buf[1] !== 0x00) return fail(new Error('SOCKS5 连接失败（code ' + buf[1] + '）'));
        clearTimeout(timer);
        socket.removeListener('data', onData);
        resolve();
      }
    };
    const sendConnect = () => {
      const doConnect = (ip, isV6) => {
        const atyp = isV6 ? 0x04 : 0x01;
        const addr = isV6
          ? (() => { const a = ip.split(':').map((x) => parseInt(x || '0', 16)); const o = Buffer.alloc(16); for (let i = 0; i < 8; i++) o.writeUInt16BE(a[i], i * 2); return o; })()
          : Buffer.from(ip.split('.').map((n) => Number(n)));
        socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, atyp]), addr, Buffer.from([(port >> 8) & 0xff, port & 0xff])]));
      };
      if (remoteDns) {
        const hostBuf = Buffer.from(host, 'utf8');
        socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, Buffer.from([(port >> 8) & 0xff, port & 0xff])]));
      } else {
        dnsLookup(host).then((ip) => { if (!ip) return fail(new Error('DNS 解析失败：' + host)); doConnect(ip, ip.includes(':')); }).catch(fail);
      }
    };
    socket.on('data', onData);
    socket.on('error', fail);
    // greeting: 0x05, 1 method
    const methods = proxy.user ? [0x00, 0x02] : [0x00];
    socket.write(Buffer.from([0x05, methods.length, ...methods]));
  });
}

function httpConnectTunnel(socket, host, port, proxy, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('代理 CONNECT 超时')), timeoutMs);
    const fail = (err) => { clearTimeout(timer); socket.destroy(); reject(err); };
    let buf = '';
    const auth = proxy.user ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.user}:${proxy.pass}`, 'utf8').toString('base64')}\r\n` : '';
    socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${auth}\r\n`);
    const onData = (chunk) => {
      buf += chunk.toString('latin1');
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) return;
      const head = buf.slice(0, idx);
      const m = /^HTTP\/1\.[01] (\d+)/.exec(head);
      if (m && m[1] === '200') {
        clearTimeout(timer);
        socket.removeListener('data', onData);
        resolve();
      } else {
        fail(new Error('代理 CONNECT 失败：' + head.slice(0, 160)));
      }
    };
    socket.on('data', onData);
    socket.on('error', fail);
  });
}

function openTunnel(host, port, proxy, timeoutMs) {
  // 整条隧道共用一个**截止时间**：TCP 连接、CONNECT/SOCKS 握手、TLS 握手三段
  // 加起来不能超过 timeoutMs。以前每段各起一个 timeoutMs 定时器，一个探头
  // 最差要等 3×，实测设 5s 却真跑了 8.5s。
  const deadline = Date.now() + timeoutMs;
  const left = () => Math.max(1500, deadline - Date.now());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { try { socket.destroy(); } catch { /* ignore */ } reject(new Error('连接代理超时')); }, timeoutMs);
    const socket = net.connect({ host: proxy.host, port: proxy.port });
    socket.setNoDelay(true);
    socket.once('error', (err) => { clearTimeout(timer); reject(err); });
    socket.once('connect', () => {
      const handshake = proxy.type === 'http' || proxy.type === 'https'
        ? httpConnectTunnel(socket, host, port, proxy, left())
        : proxy.type === 'socks4' || proxy.type === 'socks4a'
          ? socks4Connect(socket, host, port, proxy.type === 'socks4a', proxy, left())
          : socks5Connect(socket, host, port, proxy.type === 'socks5h', proxy, left());
      handshake.then(() => {
        if (port === 443) {
          // TLS 握手也必须计时：有的坏出口 TCP 能连上、CONNECT 也应答，
          // 但 TLS 握手永远不完成——没超时就会挂死一个探活 worker（实测卡了 4 分钟）。
          let settled = false;
          const tlsTimer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try { socket.destroy(); } catch { /* ignore */ }
            reject(new Error('TLS 握手超时'));
          }, left());
          const tlsSock = tls.connect({ socket, servername: host, rejectUnauthorized: false });
          tlsSock.once('secureConnect', () => {
            if (settled) return;
            settled = true;
            clearTimeout(tlsTimer);
            resolve(tlsSock);
          });
          tlsSock.once('error', (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(tlsTimer);
            try { socket.destroy(); } catch { /* ignore */ }
            reject(err);
          });
        } else {
          resolve(socket);
        }
      }).catch(reject);
    });
  });
}

/**
 * 探测一个出口能否建立到目标站点的隧道（TLS 握手成功即视为可用）。
 * 返回 { ok, ms, error? }；direct / 空代理直接视为可用。
 */
/**
 * 真发一次极小请求来判定这条出口此刻到底能不能用（REAL_PROBE_V1 / m11081-m11084）。
 *
 * 返回 kind 五分类：
 *   'usable'  → 200，模型真出字了
 *   'quota'   → 429 FreeUsageLimit，今日额度用完（带 resetInMs 倒计时）
 *   'model'   → 400/403/404/410，线路通但这个模型不能给这个身份用
 *   'network' → 连不上 / 超时 / TLS 失败
 *   'unknown' → 其它状态码
 * 参数 model 不传就用 DEFAULT_BRIDGE_MODELS[0]。
 */
// PROBE_SERIAL_V1：并发探活会同时打上游，很容易触发限流（用户实测）。
// 所有真发探活默认串行：同一时刻只有一条在跑，且两次之间至少隔 PROBE_GAP_MS。
// PROBE_KEY_SERIAL_V1：按出口分开排队 —— 同一个出口仍串行（不触发限流），
// 不同出口可以并行（各自一个额度桶，互不影响），批量验二十条出口不用等两分钟。
const PROBE_GAP_MS = 600;
const probeChains = new Map();
const lastProbeDoneAt = new Map();
function serialProbe(fn, key = 'direct') {
  const k = String(key || 'direct');
  const prev = probeChains.get(k) || Promise.resolve();
  const run = prev.then(async () => {
    const last = lastProbeDoneAt.get(k) || 0;
    const wait = PROBE_GAP_MS - (Date.now() - last);
    if (wait > 0) await new Promise((r) => { setTimeout(r, wait); });
    try {
      return await fn();
    } finally {
      lastProbeDoneAt.set(k, Date.now());
    }
  });
  probeChains.set(k, run.then(() => {}, () => {}));
  return run;
}

const PROBE_CONCURRENCY = 4;
let probeActive = 0;
const probeWaiters = [];
function withProbeSlot(fn) {
  return new Promise((resolve, reject) => {
    const start = () => {
      probeActive += 1;
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => {
          probeActive -= 1;
          const next = probeWaiters.shift();
          if (next) next();
        });
    };
    if (probeActive < PROBE_CONCURRENCY) start();
    else probeWaiters.push(start);
  });
}

export function probeProxy(raw, opts = {}) {
  const proxy = asProxy(raw);
  return serialProbe(
    () => withProbeSlot(() => probeProxyOnce(raw, opts)),
    proxy ? proxyRawText(proxy) : 'direct',
  );
}

/**
 * 只验「隧道能不能出站」的探针（不调用模型、不消耗 opencode 免费额度）。
 * 免费额度按出口 IP 的 /64 分桶，启动/巡检阶段每调一次模型就会吃掉用户
 * 真正要用的那一份；实测启动验字 10/10 后，用户下一次请求 10 条全 429。
 * 真实额度由 bridgeSend 的请求结果判断，429 时换批。
 */
export async function probeTunnelLive(raw, opts = {}) {
  const px = asProxy(raw);
  const proxy = px ? proxyRawText(px) : '';
  const started = Date.now();
  if (!proxy) return { ok: false, kind: 'network', status: 0, ms: 0, detail: '没有代理' };
  try {
    const seg = await segOfProxy(proxy, Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 12000);
    if (seg) {
      return { ok: true, kind: 'usable', status: 200, ms: Date.now() - started, detail: '连通', seg };
    }
  } catch { /* 下面统一报 network */ }
  return { ok: false, kind: 'network', status: 0, ms: Date.now() - started, detail: '连不上' };
}

/**
 * 要求“真出字”的探活。notext 是请求级随机结果（reasoning 吃光 token、
 * 上游软限流只回 usage），不等于出口坏；连续两次 notext 才判坏。
 */
export async function probeProxyText(raw, opts = {}) {
  const attempts = Math.max(1, Math.min(3, Number(opts.notextAttempts) || 2));
  let last = null;
  for (let i = 0; i < attempts; i += 1) {
    last = await probeProxy(raw, { ...opts, requireText: true });
    if (!last || last.kind !== 'notext') return last;
  }
  return last;
}

async function probeProxyOnce(raw, opts = {}) {
  const proxy = asProxy(raw);
  const timeoutMs = Math.max(2000, Number(opts.timeoutMs) || 12000);
  const model = String(opts.model || '').trim() || DEFAULT_BRIDGE_MODELS[0];
  const baseUrl = (String(opts.baseUrl || '').trim() || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const apiKey = String(opts.apiKey || '').trim() || DEFAULT_API_KEY;
  const started = Date.now();
  // 和账号池网关一样，免费通道只接受按官方 CLI 形状整形过的 agent 请求。
  const shaped = shapeFreeChatPayload({
    model,
    messages: [
      { role: 'system', content: `${buildSystem(environmentBlock(process.cwd()))}\n\nReply with the single word: ok. Do not call any tool.` },
      { role: 'user', content: 'hi' },
    ],
    tools: null,
    environment: requestEnvironment(),
  });
  const messages = shaped.messages;
  const tools = shaped.tools;
  const makeBody = () => JSON.stringify({
    model,
    messages,
    tools,
    stream: true,
    stream_options: { include_usage: true },
    // PROBE_REQUIRE_TEXT_NEEDS_TOKENS_V2：64 仍可能被 reasoning 吃光，给 256。
    max_completion_tokens: Number(opts.maxCompletionTokens) > 0 ? Number(opts.maxCompletionTokens) : (opts.requireText ? 256 : 1),
  });
  let res;
  try {
    res = await bunFetch(baseUrl + '/chat/completions', {
      method: 'POST',
      headers: chatHeaders(apiKey, mintSessionId(), mintRequestId()),
      body: makeBody(),
      timeout: timeoutMs,
      proxy: proxy ? proxyRawText(proxy) : '',
      signal: opts.signal,
    });
  } catch (err) {
    const msg = String((err && err.message) || err).slice(0, 120);
    return { ok: false, kind: 'network', status: 0, ms: Date.now() - started, model, error: msg, detail: msg };
  }
  const status = res && typeof res.status === 'number' ? res.status : 0;
  const ms = Date.now() - started;
  if (status === 200) {
    const text = await res.text().catch(() => '');
    // SSE 里 data: 行的 delta 就是正文；PROXY_REQUIRE_TEXT_V1：
    // 只有真拿到正文字符才算「出字」—— 光有 usage 不能说明模型回复了内容。
    const hasDelta = /"delta"\s*:\s*\{[^}]*"content"\s*:\s*"[^"]/.test(text);
    const hasMessage = /"message"\s*:\s*\{[^}]*"content"\s*:\s*"[^"]/.test(text);
    const got = hasDelta || hasMessage;
    if (opts.requireText && !got) {
      const why = /"usage"\s*:\s*\{/.test(text) ? '连通但没出字（只有 usage）' : '连通但没出字';
      return { ok: false, kind: 'notext', status, ms, model, detail: why };
    }
    return { ok: true, kind: 'usable', status, ms, model, detail: got ? '出字了' : '连通' };
  }
  const errBody = await res.text().catch(() => '');
  if (status === 429) {
    const retryMs = parseRetryAfterMs(res);
    if (retryMs) lastQuotaResetAt = Date.now() + retryMs;
    return {
      ok: false, kind: 'quota', status, ms, model,
      resetInMs: retryMs,
      detail: retryMs ? `今日额度用完（${quotaResetInfo()?.text || ''}后重置）` : '今日额度用完',
    };
  }
  if ([400, 403, 404, 410].includes(status)) {
    let detail = errBody.slice(0, 120);
    try { const j = JSON.parse(errBody); detail = j?.error?.message || j?.type || detail; } catch { /* ignore */ }
    return { ok: false, kind: 'model', status, ms, model, detail: String(detail).slice(0, 120) };
  }
  return { ok: false, kind: 'unknown', status, ms, model, detail: errBody.slice(0, 120) };
}

// —— HTTP 请求（支持直连 / 代理隧道 / SSE 流式）——

/**
 * 建隧道（TCP + CONNECT/SOCKS 握手 + TLS）单独的超时。
 * 一个失效代理如果按 300s 请求超时去等，12 个出口就是 1 小时——
 * 用户体验上等于「点了没反应」。这里夹到 4~15 秒，让轮换真的像「跳过」。
 */
function tunnelTimeoutMs(requestTimeoutMs) {
  const want = Number(requestTimeoutMs) > 0 ? Number(requestTimeoutMs) : 300000;
  return Math.max(4000, Math.min(want, 15000));
}

function streamChat(opts) {
  // TLS_FINGERPRINT_V1：优先走 Bun 形态 TLS。Node 原生 TLS 会被网关判成
  // 非官方客户端，回一个伪装成「免费额度用完」的 429，所以它只能当兜底。
  return streamChatBun(opts).catch((err) => {
    if (err && err.code === 'NO_BUN_TRANSPORT') return streamChatNode(opts);
    throw err;
  });
}

/**
 * Bun 形态的流式请求。
 * 必需的请求形态（缺任一项都会 429，已逐条实测）：
 *   - Bun TLS 指纹（由 bunFetch 提供）
 *   - system 消息里含 <env> 块
 *   - 至少声明 1 个 tool
 *   - stream: true
 */
async function streamChatBun({ baseUrl, apiKey, sessionId, requestId, model, messages, signal, proxy, timeoutMs, onEvent, tools, reasoningEffort }) {
  const url = baseUrl + '/chat/completions';
  // NATIVE_TOOLS_V1：上游要求「至少声明 1 个 tool」才不会 429，所以以前只塞了一个
  // 假的 read；现在把真实工具目录一并声明，模型可以直接走原生 function calling。
  const toolList = Array.isArray(tools) && tools.length ? tools : [READ_ANCHOR];
  const effort = String(reasoningEffort || '').trim();
  const body = JSON.stringify({
    model,
    messages,
    tools: toolList,
    stream: true,
    stream_options: { include_usage: true },
    max_completion_tokens: MAX_TOKENS,
    ...(effort && effort !== 'off' ? { reasoning_effort: effort } : {}),
  });
  // 头按官方客户端的集合与大小写给；多给（如 x-session-affinity）反而可能被判异常。
  const headers = chatHeaders(apiKey, sessionId, requestId);
  const proxyUrl = proxy ? proxyRawText(proxy) : '';
  // CONNECT_DEADLINE_V1（m10701）：wreq 的 timeout 是**整个请求**的超时。以前直接把
  // 300 秒的请求超时传进去，一个死出口就要白等 5 分钟 —— 12 个出口排下来「点了
  // 没反应」。这里改成两段式：先给「连上并拿到响应头」一个短期限（代理 15 秒 /
  // 直连 12 秒），拿到头就取消限期，后面流式出字仍按原请求超时走。
  // CONNECT_DEADLINE_V1（m10762 修正）：期限不能压到「只够快的出口」。
  // 用户明确说过——为了快而丢掉能用的出口是错的。正常出口 1~2.5 秒就回，
  // 8 秒还没任何响应才算死；所有出口是并发开赛的，这个期限不叠加，不影响体感。
  // RUNTIME_PARAMS_V1：连接超时可由用户调（默认 8 秒）。
  const rtCfg = readRuntime();
  const wantConnect = rtCfg.connectTimeoutMs > 0 ? rtCfg.connectTimeoutMs : 8000;
  const connectTimeoutMs = Math.max(2000, Math.min(Number(timeoutMs) > 0 ? Number(timeoutMs) : 300000, wantConnect));
  const ctrl = new AbortController();
  let abortedByDeadline = false;
  const deadline = setTimeout(() => { abortedByDeadline = true; try { ctrl.abort(new Error('连接上游超时')); } catch { /* ignore */ } }, connectTimeoutMs);
  const onOuterAbort = () => { try { ctrl.abort(new Error('已急停')); } catch { /* ignore */ } };
  if (signal) {
    if (signal.aborted) { clearTimeout(deadline); throw Object.assign(new Error('已急停'), { code: 'ABORTED' }); }
    signal.addEventListener('abort', onOuterAbort, { once: true });
  }
  let res;
  try {
    res = await bunFetch(url, { method: 'POST', headers, body, timeout: timeoutMs, proxy: proxyUrl, signal: ctrl.signal });
  } catch (err) {
    clearTimeout(deadline);
    if (signal) signal.removeEventListener('abort', onOuterAbort);
    if (abortedByDeadline) {
      throw Object.assign(new Error(`连接出口超时（${Math.round(connectTimeoutMs / 1000)} 秒没连上）`), { code: 'PROXY_CONNECT_TIMEOUT' });
    }
    throw err;
  }
  clearTimeout(deadline);
  if (signal) signal.removeEventListener('abort', onOuterAbort);
  if (res.status && res.status >= 400) {
    const errText = await res.text().catch(() => '');
    throw describeHttpError(res.status, String(errText || '').slice(-4000), res);
  }
  const reader = res.body && typeof res.body.getReader === 'function' ? res.body.getReader() : null;
  if (!reader) {
    const whole = await res.text();
    onEvent(whole, false);
    return;
  }
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) onEvent(decoder.decode(value, { stream: true }), false);
  }
}

/** 兜底：Node 原生 TLS（能连，但大概率被判 429），仅在缺 wreq-js 时用。 */
function streamChatNode({ baseUrl, apiKey, sessionId, requestId, model, messages, signal, proxy, timeoutMs, onEvent, tools, reasoningEffort }) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(baseUrl + '/chat/completions'); } catch (err) { return reject(err); }
    const tlsTarget = parsed.protocol === 'https:';
    const port = parsed.port ? Number(parsed.port) : (tlsTarget ? 443 : 80);

    const toolList = Array.isArray(tools) && tools.length ? tools : [READ_ANCHOR];
    const bodyObj = {
      model,
      messages,
      tools: toolList,
        stream: true,
      stream_options: { include_usage: true },
      max_completion_tokens: MAX_TOKENS,
    };
    const effort = String(reasoningEffort || '').trim();
    if (effort && effort !== 'off') bodyObj.reasoning_effort = effort;
    const body = JSON.stringify(bodyObj);

    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      'user-agent': DEFAULT_USER_AGENT,
      accept: '*/*',
      'accept-encoding': 'gzip, deflate, br, zstd',
      'x-opencode-client': 'cli',
      'x-opencode-project': 'global',
      'x-session-affinity': sessionId,
      'X-Session-Id': sessionId,
      'x-opencode-session': sessionId,
      'x-opencode-session-id': sessionId,
      'content-length': Buffer.byteLength(body),
    };

    const opts = {
      method: 'POST',
      hostname: parsed.hostname,
      port,
      path: parsed.pathname + parsed.search,
      headers,
      timeout: timeoutMs,
    };
    if (proxy) {
      // 建隧道用独立短超时：失效代理不该吃掉整个请求预算（默认 300s）。
      const tunnelMs = tunnelTimeoutMs(timeoutMs);
      opts.createConnection = (o, cb) => {
        openTunnel(parsed.hostname, port, proxy, tunnelMs).then((sock) => cb(null, sock)).catch(cb);
      };
    }

    // 代理隧道已自己完成 TLS（openTunnel 对 https 目标返回 tlsSock），
    // 走代理时用 http.request，把 TLS 交给隧道，避免双层 TLS。
    const lib = (tlsTarget && !proxy) ? https : http;
    const req = lib.request(opts, (res) => {
      let stream = res;
      const enc = String(res.headers['content-encoding'] || '').toLowerCase();
      if (enc.includes('gzip')) stream = res.pipe(zlib.createGunzip());
      else if (enc.includes('deflate')) stream = res.pipe(zlib.createInflate());
      else if (enc.includes('br')) stream = res.pipe(zlib.createBrotliDecompress());

      if (res.statusCode && res.statusCode >= 400) {
        let errText = '';
        stream.on('data', (d) => { errText = (errText + d.toString()).slice(-4000); });
        stream.on('end', () => {
          reject(describeHttpError(res.statusCode, errText, res));
        });
        stream.on('error', reject);
        return;
      }

      stream.on('data', (d) => { onEvent(d.toString('utf8'), false); });
      stream.on('end', () => { resolve(); });
      stream.on('error', reject);
    });
    req.on('error', (err) => reject(new Error('Bridge 请求失败：' + (err && err.message ? err.message : String(err)))));
    const onAbort = () => { try { req.destroy(); } catch (e) { swallow(e, 'lib/bridge-provider.js:751'); } reject(Object.assign(new Error('已急停'), { code: 'ABORTED' })); };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    req.on('close', () => signal?.removeEventListener?.('abort', onAbort));
    req.end(body);
  });
}

// REAL_PROBE_V1（m11081/m11082）：探活必须真发一次极小请求。
// 以前探的是 GET https://opencode.ai/ —— 首页和 /inference/models 都不耗额度、
// 永远 200，所以面板「测试连接通过」只证明这条代理能上网，跟能不能聊天无关。
// 同一条代理同一秒实测：GET / → 200、GET /models → 200、POST chat/completions → 429。
// 现在真发一个 max_completion_tokens:1 的请求，按返回码分四类：
//   200 → 能用；429 → 今日额度用完（带重置倒计时）；400/403/404/410 → 这个模型不可用；
//   超时/连接错 → 这条线路不通。
function chatHeaders(apiKey, sessionId, requestId) {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${apiKey}`,
    'user-agent': DEFAULT_USER_AGENT,
    'x-opencode-client': 'cli',
    'x-opencode-project': 'global',
    'x-session-affinity': sessionId,
    'X-Session-Id': sessionId,
    'x-opencode-session': sessionId,
    'x-opencode-session-id': sessionId,
    accept: '*/*',
  };
}

/** 读 429 上的 retry-after，返回毫秒。网关给的是「距 UTC 零点重置还有多少秒」。 */
function parseRetryAfterMs(res) {
  try {
    const raw = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : '';
    if (!raw) return 0;
    const s = String(raw).trim();
    if (/^\d+$/.test(s)) return Number(s) * 1000;
    const t = Date.parse(s);
    if (Number.isFinite(t)) return Math.max(0, t - Date.now());
  } catch { /* ignore */ }
  return 0;
}

// 最近一次拿到的额度重置时刻，面板用它显示「还有 X 小时 X 分」。
let lastQuotaResetAt = 0;
export function quotaResetInfo() {
  if (!lastQuotaResetAt) return null;
  const left = lastQuotaResetAt - Date.now();
  if (left <= 0) return { at: lastQuotaResetAt, leftMs: 0, text: '应该已经重置了' };
  const h = Math.floor(left / 3600000);
  const m = Math.round((left % 3600000) / 60000);
  return { at: lastQuotaResetAt, leftMs: left, text: h > 0 ? `${h} 小时 ${m} 分` : `${Math.max(1, m)} 分钟` };
}

function describeHttpError(status, errText, res) {
  let detail = '';
  try {
    const j = JSON.parse(errText);
    detail = j?.error?.message || j?.error?.type || errText;
  } catch { detail = errText; }
  if (status === 401) return Object.assign(new Error('Bridge 认证失败：' + detail), { code: 'AUTH' });
  if (status === 403 && /free ?tier/i.test(detail)) return Object.assign(new Error('Bridge 免费档被限制：' + detail), { code: 'FREE_TIER_GATE' });
  if (status === 429 && /free ?usage ?limit/i.test(detail)) {
    // QUOTA_RESET_MSG_V1（m11076）：把「什么时候恢复」直接写进报错，用户不用猜。
    // 网关给的 retry-after 不是固定 UTC 零点，各出口还差几十分钟，所以必须按实际值报。
    const left = parseRetryAfterMs(res);
    if (left) lastQuotaResetAt = Date.now() + left;
    const tail = left ? `，${quotaResetInfo()?.text || ''}后重置` : '';
    return Object.assign(new Error(`Bridge 今日免费额度已用完${tail}`), { code: 'FREE_USAGE_LIMIT', resetInMs: left, retryAfterMs: left });
  }
  if (status === 429) return Object.assign(new Error('Bridge 触发限流（429）'), { code: 'RATE_LIMIT' });
  return Object.assign(new Error(`Bridge 上游报错（${status}）：${detail.slice(0, 300)}`), { code: 'PROVIDER_HTTP_ERROR' });
}

// —— SSE 解析：单条 data 行 → { text, reasoning, steps, finished } ——
function parseSseData(data) {
  const r = { text: '', reasoning: '', steps: '', finished: false, calls: [] };
  const payloadText = data.trim();
  if (!payloadText || payloadText === '[DONE]') { if (payloadText === '[DONE]') r.finished = true; return r; }
  let chunk;
  try { chunk = JSON.parse(payloadText); } catch { return r; }
  if (chunk.error) throw Object.assign(new Error('Bridge 流内报错：' + (chunk.error?.message || JSON.stringify(chunk.error).slice(0, 200))), { code: 'PROVIDER_STREAM_ERROR' });
  const choice = chunk.choices && chunk.choices[0];
  if (!choice) return r;
  const delta = choice.delta || {};
  if (typeof delta.content === 'string') r.text += delta.content;
  if (typeof delta.reasoning_content === 'string') r.reasoning += delta.reasoning_content;
  if (choice.finish_reason) r.finished = true;
  if (Array.isArray(delta.tool_calls)) {
    for (const tc of delta.tool_calls) {
      const fn = tc.function || {};
      // NATIVE_TOOL_CALLS_V1：原生 function calling 的增量只按 index 累积成结构化调用，
      // 由 bridgeOnce 统一翻译回 eagent_tool 文本块 / 原生循环，走既有执行管线。
      // 绝不把这些增量拼进 steps：steps 会经 onThinking 进思考块，用户就会看到
      // 「[调用 x]{args}」混在思考里。工具本身已作为独立的 tool-call 块执行，无需再念一遍。
      r.calls.push({
        index: typeof tc.index === 'number' ? tc.index : 0,
        id: tc.id || '',
        name: fn.name || '',
        args: fn.arguments || '',
      });
    }
  }
  return r;
}
/** 把一段 payload 交给 bridge 站点，返回 { text, reasoning, steps, sessionId }。 */
async function bridgeOnce({ baseUrl, apiKey, model, payload, sessionId, signal, proxy, timeoutMs, onProgress, onThinking, tools, toolMap, messagesIn, rawCalls, reasoningEffort }) {
  // 传进来可能是字符串（面板矩阵、探活都是拿 "socks5://ip:port" 直接进来），
  // 而 streamChat / openTunnel 要的是已经解析好的 {type,host,port,user,pass}。
  // 这里统一归一化，否则 net.connect({host:undefined}) 会直接捧参数错误。
  const tunnel = proxy ? asProxy(proxy) : null;
  const requestId = mintRequestId();
  const envBlock = environmentBlock(process.cwd());
  // NATIVE_LOOP_V1：调用方可以给完整 messages（原生工具循环要自己管
  // assistant(tool_calls) / tool(结果) 的来回），给了就不再用「system+user」两段式。
  let messages = (Array.isArray(messagesIn) && messagesIn.length)
    ? messagesIn
    : [
      { role: 'system', content: buildSystem(envBlock) },
      { role: 'user', content: payload },
    ];
  const shaped = shapeFreeChatPayload({
    model,
    messages,
    tools: Array.isArray(tools) && tools.length ? tools : null,
    environment: requestEnvironment(),
  });
  messages = shaped.messages;
  const shapedTools = shaped.tools;
  let text = '';
  let reasoning = '';
  let steps = '';
  let finished = false;
  // index -> { name, args }：原生 tool_calls 的增量分片按 index 合并。
  const nativeCalls = new Map();
  let leftover = '';
  let lastReportAt = 0;
  let lastThinkLen = 0;
  const report = () => {
    const now = Date.now();
    if (now - lastReportAt < 400) return;
    lastReportAt = now;
    try { onProgress?.({ chars: text.length, thinking: reasoning.length }); } catch { /* ignore */ }
    // THINKING_STREAM_V1（m13493）：以前思考只在整轮结束后一次性推给 UI，
    // 用户界面上长时间什么都没有，像是"没有思考"。改成边流边推增量。
    if (onThinking && reasoning.length > lastThinkLen) {
      const delta = reasoning.slice(lastThinkLen);
      lastThinkLen = reasoning.length;
      try { onThinking(delta); } catch { /* ignore */ }
    }
  };
  const consume = (chunk) => {
    // 只消费「已出现换行的完整事件」，半行 JSON 留到下一块。
    let data = leftover + chunk;
    let nl;
    while ((nl = data.indexOf('\n')) >= 0) {
      const line = data.slice(0, nl);
      data = data.slice(nl + 1);
      if (line.startsWith('data:')) {
        const payloadText = line.slice(5).trim();
        if (!payloadText) continue;
        const r = parseSseData(payloadText);
        text += r.text;
        reasoning += r.reasoning;
        steps += r.steps;
        if (Array.isArray(r.calls)) {
          for (const c of r.calls) {
            const cur = nativeCalls.get(c.index) || { id: '', name: '', args: '' };
            if (c.id) cur.id = c.id;
            if (c.name) cur.name = c.name;
            if (c.args) cur.args += c.args;
            nativeCalls.set(c.index, cur);
          }
        }
        if (r.finished) finished = true;
      }
    }
    leftover = data;
    report();
  };
  await streamChat({
    baseUrl, apiKey, sessionId, requestId, model, messages, signal, proxy: tunnel, timeoutMs,
    tools: shapedTools,
    reasoningEffort,
    onEvent: (buf) => consume(buf),
  });
  // 收尾：处理最后一段没有换行的残留。
  if (leftover.trim()) consume('\n');
  // THINKING_STREAM_V1：report() 有 400ms 节流，最后一段思考可能还没推出去。
  if (onThinking && reasoning.length > lastThinkLen) {
    try { onThinking(reasoning.slice(lastThinkLen)); } catch { /* ignore */ }
    lastThinkLen = reasoning.length;
  }
  // NATIVE_TO_TEXT_V1：原生 tool_calls → eagent_tool 文本块。
  // 这样不管模型走「文本协议」还是「原生 function calling」，宿主都用同一条管线执行，
  // 不用改 agent 循环，也不会再出现「模型调了工具但宿主什么都没收到」。
  if (rawCalls && nativeCalls.size) {
    // NATIVE_LOOP_V1：原生循环要的是结构化调用（带 id / 原始 arguments 字节），
    // 由调用方拼 assistant + tool 消息，不再翻译成 eagent_tool 文本块。
    const toolCalls = [];
    for (const call of nativeCalls.values()) {
      const name = String(restoreShapedToolName(call.name, shaped.toClient) || '').trim();
      if (!name) continue;
      toolCalls.push({ id: String(call.id || ('call_' + toolCalls.length)), name, argsRaw: String(call.args || '').trim() || '{}' });
    }
    return { text, reasoning, steps: steps.trim(), sessionId, finished, toolCalls };
  }
  if (nativeCalls.size) {
    const blocks = [];
    for (const call of nativeCalls.values()) {
      // WIRE_NAME_MAP_V1：上游只接受 [a-z0-9] 的 wire 名，这里映射回真实工具名。
      const rawName = String(restoreShapedToolName(call.name, shaped.toClient) || '').trim();
      const name = String((toolMap && toolMap[rawName]) || rawName).trim();
      if (!name) continue;
      const argsRaw = String(call.args || '').trim() || '{}';
      let rendered;
      try {
        const parsed = JSON.parse(argsRaw);
        rendered = JSON.stringify({ tool: name, arguments: parsed });
      } catch {
        rendered = `{"tool":${JSON.stringify(name)},"arguments":${argsRaw}}`;
      }
      blocks.push('```eagent_tool\n' + rendered + '\n```');
    }
    if (blocks.length) text = (text ? text.replace(/\s+$/, '') + '\n\n' : '') + blocks.join('\n');
  }
  return { text, reasoning, steps: steps.trim(), sessionId, finished };
}

/**
 * 把一段 payload 交给 Bridge 站点，返回纯文本回复。
 * 同一 agentId 复用同一个 bridge session；代理列表为空走本机直连，
 * 有代理则轮流尝试（429 / 连接失败自动换下一个出口）。
 */
/**
 * CHOOSE_PROXIES_V1（m16501）：从「配置里的池子 + 在跑 WARP 出口 + 预热好的备用出口」
 * 选出本轮要试的出口顺序（钉住的最前、本机 WARP 通道次之，其余按上次成功/未测排序）。
 * 原样从 bridgeSend 搬出来（缩进 2 正好等于函数体缩进，一字未改）。池子没出口时抛 NO_PROXY。
 */
function chooseProxies(site, opts, model) {
  // LOOPBACK_DIRECT_V1：baseUrl 指向本机（opencode2api 在 127.0.0.1:8080）时，
  // 出口选择已经在那个进程里做完了，这里再套 WARP 出口只会让本地请求绕远路、
  // 池子空的时候还会直接报「没有可用出口」。本机端点一律直连。
  try {
    const bu = String(resolveBaseUrl(site) || '');
    if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i.test(bu)) return ['direct'];
  } catch { /* ignore */ }
  const listed = proxyListOf(site); // 空数组 = 没有出口（桥接不走直连）
  // WARP_ADOPT_V1（m13723）：在跑的 WARP 出口一律算候选，不必等用户去面板点
  // 「加进代理池」。它们本来就是这台机器现建的出口，配置里漏了不该让请求失败。
  let livePorts = null;
  try {
    for (const r of warpStatus().running || []) {
      if (!r || r.static) continue;
      const p2 = String((r && r.proxy) || '');
      if (p2 && !listed.includes(p2)) listed.push(p2);
    }
    livePorts = new Set((warpStatus().running || []).filter((r) => r && !r.static).map((r) => Number(r.port)));
  } catch { /* warp 模块不是必需的 */ }
  // LOCAL_EXIT_LIVE_ONLY_V1（m18155）：双缓冲换批会把下台那批的隧道关掉，
  // 但池子（config.json 的 proxies）里还留着它们的 socks5://127.0.0.1:port。
  // 不剔掉的话，换批后每次发送都要先去撞一遍这些已经没人听的端口（每个等 8 秒超时），
  // 换批的收益当场被吃掉。只保留「现在真的在跑」的本机出口；外部代理不受影响。
  if (livePorts) {
    for (let i = listed.length - 1; i >= 0; i -= 1) {
      // listed 里是 normalizeProxy 出来的对象（{type,host,port}），不是字符串 ——
      // 用字符串比较会一个都匹配不上（[object Object]），这条清理就白写了。
      const px = asProxy(listed[i]);
      const isLocal = px && /^socks5$/i.test(String(px.type)) && /^(127\.0\.0\.1|localhost)$/i.test(String(px.host));
      if (isLocal && !livePorts.has(Number(px.port))) listed.splice(i, 1);
    }
  }
  // ACTIVE_ONLY_SEND_V1：双缓冲的发送语义 —— **只用 A 批（在用那一批）**。
  //
  // 用户口径：「本来就 A 先用，B 作为补充，因为为了延续聊天」。
  // 原来 DUAL_BATCH_ORDER_V1 把 A+B 两批都排进 frontline，一次发送就用 20+ 条，
  // deepseek 一限流就「20 条全 429」→ 触发换批，而 A 批额度其实还没用完。
  // 正确：发送候选只用 A 批；A 批 deepseek 真耗尽 → rotateBatches 把 B 批拎上台
  // → B 批变成新的 A 批 → 下一次请求自然吃它。B 批全程只在后台备着，不参与当前发送。
  try {
    const a = batchProxies('active');
    if (a.length) {
      const aSet = new Set(a);
      for (let i = listed.length - 1; i >= 0; i -= 1) {
        if (aSet.has(String(listed[i]))) listed.splice(i, 1);
      }
      listed.unshift(...a);
    }
  } catch { /* 双缓冲登记表坏了不影响发送 */ }
  // ACTIVE_ONLY_EXCLUSIVE_V1：A 批存在时，非 A 批的本机 WARP 出口**不进候选**。
  // 否则 readyWarpProxies() 会把 B 批、散装本机出口又排回来，一次发送又用 20+ 条。
  // 只用 A 批（外部代理不受影响，它们不属于双缓冲）。
  try {
    const activePorts = new Set((batchProxies('active') || []).map((x) => String(x)));
    if (activePorts.size) {
      // listed 是 const，不能 reassign。原地从后往前剔除（B 批/散装本机出口）。
      for (let i = listed.length - 1; i >= 0; i -= 1) {
        const px = asProxy(listed[i]);
        // 本机 WARP 出口：host 是 127.0.0.1/localhost。判断用 host，type 可能是 socks5/socks5h。
        const isLocal = px && /^(127\.0\.0\.1|localhost)$/i.test(String(px.host || ''));
        if (!isLocal) continue;   // 外部代理一律留
        // 本机出口只在 A 批里的才留，B 批/散装的剔除。
        if (!activePorts.has(`socks5://127.0.0.1:${px.port}`)) listed.splice(i, 1);
      }
    }
  } catch { /* ignore */ }
  // STANDBY_FIRST_V1（m14451）：后台已经抽好、探过、确认能用的出口排最前面。
  // 双缓冲的关键就在这 —— 用着的那批废了，切到备好的那批是瞬时的，
  // 不用再现场抽签（现场抽一次 15~30 秒）。
  try {
    // ACTIVE_ONLY_EXCLUSIVE_V1：readyWarpProxies 会返回所有 usable 出口（含 B 批），
    // 若 A 批存在，这里只保留 A 批里 usable 的，别把 B 批又排回来。
    let ready = readyWarpProxies();
    try {
      const act = batchProxies('active');
      if (act.length) {
        const actSet = new Set(act.map((x) => String(x)));
        ready = ready.filter((x) => actSet.has(String(x)));
      }
    } catch { /* ignore */ }
    if (ready.length) {
      const readySet = new Set(ready);
      const head = ready.slice();
      for (let i = listed.length - 1; i >= 0; i -= 1) {
        if (readySet.has(String(listed[i]))) listed.splice(i, 1);
      }
      listed.unshift(...head);
    }
  } catch { /* ignore */ }
  // AUTO_ROTATE_V1：上一轮额度用完、已经换号攒出新出口时，由重入调用传进来。
  if (Array.isArray(opts.__extraExits)) {
    for (const p2 of opts.__extraExits) if (p2 && !listed.includes(p2)) listed.unshift(p2);
  }
  // MODEL_AWARE_V1（m15036）：把「这个模型确实有额度」的出口提到最前。
  // 面板「模型状态」页每测一格就写一条 .bridge-matrix.json，这里直接拿来用 ——
  // 用户选了哪个模型，就先试对它真能出字的通道，而不是从上万条里盲撞。
  // 只做「提前」，不剔除其它出口：实测会过期，万一全过期了还得靠换出口撞额度。
  try {
    const hit = listed.filter((p) => modelOkOf(p, model));
    if (hit.length) {
      const hitSet = new Set(hit);
      const rest = listed.filter((p) => !hitSet.has(p));
      listed.length = 0;
      listed.push(...hit, ...rest);
    }
  } catch { /* 矩阵缓存坏掉不影响发送 */ }
  // BRIDGE_PIN_V1：用户在面板上点了某个出口 = 钉住它。
  // 钉住时不再预筛其他出口（预筛一次要好几秒），直接用这一条；
  // 它这次真失败才回落到其余出口，不会因为一条坏就整轮挂掉。
  const pinnedRaw = String(site?.pinnedProxy || '').trim();
  const pinnedProxy = pinnedRaw && asProxy(pinnedRaw) ? asProxy(pinnedRaw) : null;
  // PIN_MODEL_AWARE_V1（修复，替代独占语义）：钉住改成「优先、不独占」。
  //
  // 背景：PIN_EXCLUSIVE_V1 让钉住变成独占（if (pinnedProxy) return [pinnedProxy]），
  // 于是「切模型」失效了 —— 用户切到国外模型撞了 region 限制，再切回 deepseek，
  // 还被死钉在同一条出口上，而那条出口对 deepseek 可能额度已耗尽（FREE_USAGE_LIMIT）。
  //
  // 正确语义：钉住只是「我更喜欢这条」，但它对**当前模型**不可用时，就该
  // 自动落到其它能跑当前模型的出口。用户要的是「切哪个模型，就用能跑那个
  // 模型的出口」，不是「死钉一条、坏了就整轮报错」。
  //
  // 所以这里不再 return [pinnedProxy]，而是让钉住出口排到最前（下面 MODEL_AWARE
  // 的 ok 排序仍会在它不可用时把其它 ok 的出口提到它前面），失败时自然落到下一个。
  if (pinnedProxy) {
    const pinnedText = proxyRawText(pinnedProxy);
    const rec = loadMatrixCache()[`${pinnedText}\n${model}`];
    // 这条出口对这个模型有「明确失败」记录（region 403 / 额度 429 / 模型下线），
    // 就不该再排最前 —— 直接交给下面 MODEL_AWARE 排序选可用的。
    const knownBad = rec && rec.at && rec.ok === false;
    if (!knownBad) {
      // 钉住排最前（去掉重复后插入队首）。listed 是 const，原地 splice 删重再 unshift。
      for (let i = listed.length - 1; i >= 0; i -= 1) {
        if (proxyRawText(asProxy(listed[i])) === pinnedText) listed.splice(i, 1);
      }
      listed.unshift(pinnedProxy);
    } else {
      blog(`钉住的出口 ${pinnedText} 对模型 ${model} 已知不可用，忽略钉住走轮换`);
    }
  }
  // 出口选择顺序：已验证可用 > 未失败过 > 冷却中（最差）
  // 实测代理池可用率约 15~20%，前几个大概率是死的，所以先并发预筛一批，
  // 而不是一个个死等超时——否则用户看到的就是「卡住半天然后报错」。
  // NO_PRESCREEN_V1（m10733）：赛跑本身就是「并发探活 + 真发送」，预筛是重复劳动。
  // 以前先花 10 秒探 24 个出口、再逐个试，两段串行叠加 —— 用户等 30 秒才报错。
  // 现在直接按「上次成功过 / 从未测过 / 冷却中」排序后开赛，省掉整段预筛时间。
  const prescreen = { live: [], tried: 0 };
  const healthNow = Date.now();
  const live = prescreen.live;
  // 排序：上次成功过 > 从未测过 > 冷却中。头部 draft 一批就够了（RACE_PICK）。
  const disk = loadProbeCache();
  const keyOf = (p) => proxyRawText(asProxy(p));
  const knownOk = (p) => {
    const h = PROXY_HEALTH.get(healthKey(asProxy(p)));
    if (h && h.ok) return true;
    const d = disk[keyOf(p)];
    return !!(d && d.ok);
  };
  const healthy = listed.filter((p) => !p || !isProxyCooling(p, healthNow));
  const cooling = listed.filter((p) => p && isProxyCooling(p, healthNow));
  // 把池子里「已知能通」的挪到最前面几个位置，剩下的保持原顺序 —— 但只在前
  // RACE_PICK*4 条里做这件事，避免对 1 万条全排序（用户改一次池子就卡一下）。
  const scanHead = Math.min(healthy.length, Math.max(24, (Number(opts.maxAttempts) > 0 ? Number(opts.maxAttempts) : 12) * 4));
  const head = healthy.slice(0, scanHead);
  const okHead = head.filter(knownOk);
  const restHead = head.filter((p) => !knownOk(p));
  healthy.splice(0, scanHead, ...okHead, ...restHead);
  const seen = new Set();
  const proxies = [];
  // WARP_EXIT_V1：本机 WARP 出口（socks5://127.0.0.1:*）排在最前 ——
  // 它们是 usque 现趝现建的 Cloudflare 出口，IP 全新、额度池也全新，
  // 比池子里那上万条半死不活的公共代理可靠得多，不该被他们淹没。
  const isLocalExit = (p) => /^socks5:\/\/127\.0\.0\.1:\d+$/i.test(String(p || ''));
  const allExits = [...live, ...healthy, ...cooling];
  const ordered = [...allExits.filter(isLocalExit), ...allExits.filter((p) => p && !isLocalExit(p))];
  for (const p of ordered) {
    // 负责，桥接只做「经代理换额度池」；池里没有出口就该直接报错，
    // 而不是悄悄用本机 IP —— 那会让人误以为换出口生效了。
    if (!p) continue;
    const k = healthKey(asProxy(p));
    if (seen.has(k)) continue;
    seen.add(k);
    proxies.push(p);
  }
  // WARP_ACCOUNT_SWAP_V1（android.42）——
  // 额度挂在 WARP 设备凭证上，不在出口 IP 上。所以「整池都用完」时还有一招：
  // 换一个账号再起一条出口。这里不主动做（那是面板「补货」按钮的事），
  // 但要把「还有没有没试过的账号」写进错误消息，让用户知道该点哪里。
  if (!proxies.length) {
    let hint = '';
    try {
      const st = warpStatus();
      const s2 = st.accountStats || {};
      if (s2.total) {
        hint = s2.usable
          ? `（账号池里还有 ${s2.usable} 个能用，去面板点「WARP 出口」开出来）`
          : `（账号池 ${s2.total} 个都用完了，去面板点「补货」多注册几个）`;
      }
    } catch { /* warp 模块不是必需的 */ }
    throw Object.assign(new Error('出口 IP 池里没有可用出口（桥接不走本机直连）' + hint), { code: 'NO_PROXY' });
  }
  return proxies;
}

export async function bridgeSend(site, prompt, opts = {}) {
  const text = String(prompt || '');
  if (!text.trim() && !(Array.isArray(opts.messages) && opts.messages.length)) throw new Error('Bridge 模型收到空消息');
  const agentId = String(opts.agentId || 'default');
  const key = `eagent:${agentId}`;
  const sessions = readSessions();
  let sessionId = sessions[key] || '';
  if (!sessionId) { sessionId = mintSessionId(); sessions[key] = sessionId; writeSessions(sessions); }

  // MODEL_LOCK_V1（m13793）：自动续接（换号重试）必须还是同一个模型。
  // resolveModel 每次重算，一旦 site 在两次之间被改过（面板切模型、站点被别的
  // 请求改写），续接就会悄悄换模型 —— 用户看到「同一个对话答风变了」。
  // 所以第一次解析出来就锁住，重入时原样沿用。
  const model = String(opts.__model || '').trim() || resolveModel(site);
  const baseUrl = resolveBaseUrl(site);
  const apiKey = resolveApiKey(site);
  const timeoutMs = Number(site?.timeoutMs) > 0 ? Number(site.timeoutMs) : 300000;
  const proxies = chooseProxies(site, opts, model);
  // BRIDGE_LOG_V1（m17628）：把「这一轮拿什么去打」记下来 —— 出问题时第一眼看这个。
  blog(`发请求 agent=${agentId} model=${model} 候选=${proxies.length} 条${site?.pinnedProxy ? ` 钉住=${site.pinnedProxy}` : ''}`);

  // —— 并发赛跑（RACE_EGRESS_V1，m10713）——
  // 以前是「一个个试」：预筛挑出的出口如果都半死不活（能建隧道但发不出请求），
  // 每个都要白等到 15 秒连接期限，12 个就是 3 分钟，用户看到的就是「点了没反应」。
  // 现在改成同时起多个出口，谁先真出字就用谁，其余立刻取消 —— 最坏情况只等于
  // 一个出口的期限，不再随出口数量线性变慢。
  // NO_GIVEUP_V1（m10762）：候选数不再是「12 个就放弃」这种抠时间上限，
  // 而是「一次同时试多少个」。全并发下多试几个不增加等待时间，只增加命中率。
  // SWAP_POOL_V1（m11331）：这个插件的核心是「换 IP 换额度池」，所以一次请求要试
  // 足够多的**不同 IP**。回 429 的出口会被冷却（见 markProxyFailure），下一轮请求
  // 自动从池子里挑没试过的，几次请求下来就扫过一大片出口，各自独立的额度池轮流用。
  // 上限 120 是因为全并发下手机会有 fd/TLS 压力，再大就得不偿失。
  // RUNTIME_PARAMS_V1：一轮试几个出口也交给用户（默认 32，硬上限 120）。
  const MAX_TRIES = Math.max(1, Math.min(
    Number(opts.maxAttempts) > 0 ? Number(opts.maxAttempts) : readRuntime().maxAttempts,
    120,
  ));
  const attempts = proxies.length ? Math.min(proxies.length, MAX_TRIES) : 1;
  // ALL_IN_V1（m10741）：用户要求 3 秒内响应。分波次会叠加期限（6 路 × 2 波 = 16 秒），
  // 所以一次性把候选出口全部发出去，谁先真出字就用谁，其余立刻掐断 ——
  // 总耗时 ≈ 最快那个出口的耗时，最坏 ≈ 单个连接期限，与出口数量无关。
  // 本机 WARP 出口（127.0.0.1:*）可信度高得多，给它们更大的并发赛道，
  // 别让池子里上万条公共代理把位置占满。
  const localCount = proxies.filter((p) => /^socks5:\/\/127\.0\.0\.1:\d+$/i.test(String(p || ''))).length;
  const defaultWidth = localCount > 0 ? Math.min(attempts, localCount + 4) : attempts;
  // RUNTIME_PARAMS_V1：0 = 自动（本机出口数 + 4）。
  const rtRace = readRuntime().raceWidth;
  const RACE_WIDTH = Math.max(1, Math.min(
    Number(opts.raceWidth) > 0 ? Number(opts.raceWidth) : (rtRace > 0 ? rtRace : defaultWidth),
    attempts,
  ));
  let result = null;
  let lastErr = null;
  let usedProxy = null;
  let usedIdx = 0;
  let usedMs = 0;
  let cursor = 0;
  // EXHAUST_BATCH_V1（m15062）：数一数「这个模型在这一批出口上 429 了几次」。
  // 用户说的是：等它把这个出口 IP 池里所有出口的额度都用光了，就该换下一批 ——
  // 那本身也是一个换批条件，而且比「一条通道连不上」更硬（额度是日结的，
  // 再等也不会自己回来）。
  let quotaHits = 0;
  // AUTO_ALLOC_V1（m17628）：还要数「网络类失败」—— 用户说的「理论上出口IP池里
  // 所有出口都能连接，因为重抽机制存在」，意思是一条通道连不上不代表这批废了，
  // 更不代表额度耗尽。所以「耗尽」要排除它们，否则一条超时就让判定永远不成立
  // （实测 9 条里 8 条 429 + 1 条超时 → 8 >= 9 不成立 → 一直等，永远不换批）。
  let netHits = 0;
  const inflight = new Map(); // idx -> { ctrl, promise }
  const launch = (idx) => {
    const proxy = proxies[idx] || null;
    const ctrl = new AbortController();
    const outer = opts.signal;
    const onOuterAbort = () => { try { ctrl.abort(new Error('已急停')); } catch { /* ignore */ } };
    if (outer) {
      if (outer.aborted) { try { ctrl.abort(); } catch { /* ignore */ } }
      else outer.addEventListener('abort', onOuterAbort, { once: true });
    }
    const t0 = Date.now();
    const promise = bridgeOnce({
      baseUrl, apiKey, model, payload: text, sessionId,
      messagesIn: (Array.isArray(opts.messages) && opts.messages.length) ? opts.messages : null,
      rawCalls: !!opts.rawCalls,
      signal: ctrl.signal, proxy, timeoutMs, onProgress: opts.onProgress,
      // THINKING_STREAM_V1：思考增量直通 UI（多路赛跑时只有真出字的那条会推）。
      onThinking: opts.onThinking,
      // NATIVE_TOOLS_V1：把真实工具目录声明给上游，模型可以原生调用。
      tools: Array.isArray(opts.nativeTools) && opts.nativeTools.length ? opts.nativeTools : null,
      toolMap: (opts.nativeToolMap && typeof opts.nativeToolMap === 'object') ? opts.nativeToolMap : null,
      reasoningEffort: opts.reasoningEffort || '',
    }).then((r) => ({ ok: true, idx, proxy, r, ms: Date.now() - t0 }))
      .catch((err) => ({ ok: false, idx, proxy, err, ms: Date.now() - t0 }))
      .finally(() => { if (outer) outer.removeEventListener('abort', onOuterAbort); });
    inflight.set(idx, { ctrl, promise });
    return promise;
  };
  while (cursor < RACE_WIDTH && cursor < attempts) launch(cursor++);
  // SLOW_NOTICE_V1（m10762）：整轮不再有「到点收摊」的硬预算 —— 那会掐掉还在
  // 路上的出口，把它们当成不可用，正是用户说的错误做法。这里只做过期提示：
  // 3 秒还没结果就通报一声「还在多路试」，然后继续找，绝不中止在飞出口。
  const noticeMs = Math.max(1000, Number(opts.budgetMs) > 0 ? Number(opts.budgetMs) : 3000);
  let overdueNoticed = false;
  let noticePromise = new Promise(() => {});
  const noticeTimer = setTimeout(() => {
    overdueNoticed = true;
    try { opts.onProgress?.({ raceNotice: `还在多路试出口（已试 ${inflight.size} 个）…` }); } catch { /* ignore */ }
  }, noticeMs);
  void noticePromise;
  // KEEP_SWAPPING_V1（m11331）：某个出口回 429 只代表**那个 IP 的额度池空了**，
  // 所以继续补新出口、继续试 —— 换 IP 换额度池就是这个插件的核心功能，
  // 任何「试了几个 429 就收摊」的省时逻辑都是错的（早期版本就是这么错的）。
  let quotaErr = null;
  const isQuotaErr = (e) => !!(e && (e.code === 'FREE_USAGE_LIMIT' || /额度用完|Free usage limit/i.test(String(e.message || ''))));
  try {
  while (inflight.size) {
    if (opts.signal?.aborted) {
      for (const { ctrl } of inflight.values()) { try { ctrl.abort(); } catch { /* ignore */ } }
      throw Object.assign(new Error('已急停'), { code: 'ABORTED' });
    }
    const settled = await Promise.race([...inflight.values()].map((x) => x.promise));
    inflight.delete(settled.idx);
    if (settled.ok && settled.r) {
      result = settled.r;
      usedProxy = settled.proxy;
      usedIdx = settled.idx;
      usedMs = settled.ms;
      // 赢了：其余还在路上的出口立刻掐掉，别继续烧流量。
      for (const { ctrl } of inflight.values()) { try { ctrl.abort(new Error('已经用别的出口成功了')); } catch { /* ignore */ } }
      inflight.clear();
      break;
    }
    lastErr = settled.err;
    if (isQuotaErr(settled.err)) { quotaErr = settled.err; quotaHits += 1; }
    else netHits += 1;
    if (opts.signal?.aborted || (settled.err && settled.err.code === 'ABORTED')) {
      for (const { ctrl } of inflight.values()) { try { ctrl.abort(); } catch { /* ignore */ } }
      throw Object.assign(new Error('已急停'), { code: 'ABORTED' });
    }
    markProxyFailure(settled.proxy, settled.err);
    // BRIDGE_LOG_V1：每条出口的失败原因都记 —— 「哪条 429 / 哪条连不上」是换批决策的依据。
    blog(`出口失败 ${proxyRawText(settled.proxy) || '直连'} → ${(settled.err && (settled.err.code || settled.err.message)) || '未知'} ${settled.ms}ms`);
    // STANDBY_SYNC_V1（m14451）：赛跑里试废的出口，状态同步出去。
    // 否则「备好的那一批」会虚高 —— 明明刚才已经 429 了，还挂着 usable。
    try {
      const port = Number(settled.proxy && settled.proxy.port);
      if (port && /^127\.0\.0\.1$/.test(String(settled.proxy.host || ''))) {
        markExitState(port, {
          kind: isQuotaErr(settled.err) ? 'quota' : 'network',
          resetInMs: isQuotaErr(settled.err) ? (Number(settled.err.resetInMs) || parseRetryAfterMs(settled.res) || 3600000) : 0,
        });
        // FAIL_WRITEBACK_V1：面板读的是 .bridge-probe.json（probeCache），
        // 只写 exit-state 面板照样显示「✅ 能用」—— 用户实测报错、面板却说它好，
        // 就是这么来的。这里把真实发送的结论一并写进探活缓存：
        //   429 → quota（面板立刻变红，不用等 30 分钟新鲜窗口过期）
        //   network → network
        try {
          const key = `socks5://127.0.0.1:${port}`;
          const cur = loadProbeCache();
          cur[key] = {
            ok: false,
            kind: isQuotaErr(settled.err) ? 'quota' : 'network',
            ms: Number(settled.ms) || 0,
            at: Date.now(),
            resetInMs: parseRetryAfterMs(settled.res) || 0,
            detail: String((settled.err && (settled.err.message || settled.err.code)) || '').slice(0, 80),
          };
          fs.writeFileSync(PROBE_CACHE_PATH, JSON.stringify(cur, null, 1), 'utf8');
          probeCacheLoaded = { at: 0, data: cur };
          // MATRIX_FAIL_WRITEBACK_V1（修复）：真实发送失败后，矩阵缓存里这条
          // 「出口 × 模型」还是旧的 ok:true —— 于是用户切回这个模型，modelOkOf
          // 还判它可用，又选这条额度耗尽的出口（FREE_USAGE_LIMIT 死循环）。
          // 这里把矩阵缓存这条记录同步改成 ok:false，让下次切回模型能自动跳过它、
          // 落到其它能跑这个模型的出口。
          try {
            const mk = `${proxyRawText(settled.proxy)}\n${model}`;
            const mat = loadMatrixCache();
            mat[mk] = {
              ok: false,
              kind: isQuotaErr(settled.err) ? 'quota' : 'network',
              ms: Number(settled.ms) || 0,
              at: Date.now(),
              detail: String((settled.err && (settled.err.message || settled.err.code)) || '').slice(0, 80),
            };
            fs.writeFileSync(MATRIX_PATH, JSON.stringify(mat, null, 1), 'utf8');
            // 让内存里的矩阵缓存立即失效：下次 loadMatrixCache 会因 mtime 变化重读文件。
            matrixLoaded = { at: 0, data: mat };
          } catch { /* 矩阵写回失败不影响发送 */ }
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    try { opts.onProgress?.({ proxyIndex: settled.idx + 1, proxyTotal: attempts, proxyError: String(settled.err && settled.err.message || '').slice(0, 80) }); } catch { /* ignore */ }
    // 空出一个位置就补一个，直到所有出口都试过。
    // 429 不设早停：下一个 IP 就是一个新的额度池（KEEP_SWAPPING_V1）。
    if (cursor < attempts) launch(cursor++);
  }
  } finally { clearTimeout(noticeTimer); }
  if (result) {
    markProxySuccess(usedProxy);
    // LAST_PROXY_V1：记下「这一轮到底走了哪个出口、哪个模型、试了几次」，
    // 面板读它显示出来。以前这条信息只活在内存里，用户根本看不出实际用的是哪条（m09516）。
    writeLastProxy({
      proxy: usedProxy ? proxyRawText(usedProxy) : '',
      direct: !usedProxy,
      model,
      tried: usedIdx + 1,
      total: attempts,
      ms: usedMs || 0,
      at: Date.now(),
      agentId,
    });
    blog(`成功 出口=${usedProxy ? proxyRawText(usedProxy) : '直连'} model=${model} 第${usedIdx + 1}条 ${usedMs}ms`);
    try { opts.onProgress?.({ usedProxy: usedProxy ? proxyRawText(usedProxy) : '', usedModel: model, proxyIndex: usedIdx + 1, proxyTotal: attempts, proxyDone: true }); } catch { /* ignore */ }
  }
  if (!result) {
    // AUTO_ROTATE_V1（m13723）：额度用完不该直接报错 —— 换一个 WARP 账号就换一个
    // 额度池（实测额度挂在设备凭证上，与出口 IP 无关），攒出新出口后原地重试一次。
    // 只在「额度用完」时做，不覆盖「网线断了」这类真故障；且整轮只换一次。
    // REUSE_FIRST_V1（m13769）：续接不等于注册新号 —— 账号池里现成的、还没试过的
    // 账号更划算（注册要 5~15 秒，还可能被 Cloudflare 限流）。所以这里先把手头
    // 所有候选账号拿出来试，一个都起不来才去注册。
    // ENDLESS_ROTATE_V1（m13820）：真正无限 —— 不设轮数上限，也不设空转上限。
    // 用户的原话是「烧光之后再补啊，不是自动注册吗？就是无限的」。
    // 这个插件的卖点就是「额度用完就换号，换号就是注册新号」，那就不该自己踩刹车：
    //   现成账号 → 试完 → 没额度 → 注册新账号（自动，一波能攒好几个）→ 接着试
    // 唯一会主动退出的情况：
    //   1) 用户点了停止（opts.signal.aborted）
    //   2) 换到了新出口但**新出口也报额度用完**且一直如此 —— 交给退避慢慢磨，
    //      不退出（因为隔一段时间账号池就会补充新的）
    // 为了防止把 Cloudflare 注册接口打爆，只在"没拿到新出口"时做指数退避。
    const grownRounds = Number(opts.__grown) || 0;
    const growlessRounds = Number(opts.__growless) || 0;
    // PIN_MODEL_AWARE_V1（修复）：钉住已改成「优先不独占」（见 chooseProxies），
    // 所以这里不再因为 site.pinnedProxy 存在就提前 throw —— 赛跑失败说明整个
    // 候选池（含钉住那条 + 其它候选）都没跑通，直接走下面的额度/换批流程。
    if (isQuotaErr(quotaErr)) {
      if (opts.signal && opts.signal.aborted) {
        throw Object.assign(new Error('已停止'), { code: 'ABORTED' });
      }
      // BATCH_WAIT_V1（m14883 / m14887）：别一见 429 就换批。
      // 赛跑是一有失败就往下试，但「这一批全废了」的结论下得太早 —— 有些通道只是
      // 还没连上（抽签、TLS 握手、上游排队），多等一会儿它们自己就好了。
      // 所以先等 batchWaitMs（默认 20 秒，面板可调），等完回头看这一批：
      //   有能用的 → 就用这一批继续跑，不换批；
      //   还是没有 → 才整批换掉。
      // 每一批只等一次（__batchWaited 标记，换批时重置），不会每失败一轮都白等 20 秒。
      const batchWaitMs = Math.max(0, Math.min(Number(readRuntime().batchWaitMs) || 0, 180000));
      // EXHAUST_BATCH_V1（m15062）：额度是日结的，整批都 429 了再等也不会自己回来 ——
      // 这时不等，直接换下一批（换账号 / 换隧道 → 换 IPv6 /64 → 换额度桶）。
      // 「一条 429、其它还在路上」才值得等。
      // AUTO_ALLOC_V1（m17628）：整批出口对这个模型的额度都用光了 = 该换批了。
      // 用户要的就是这个动作，但做成开关：关掉时如实报错，不在后台偷偷抽签。
      // 「耗尽」= 除了连不上的那些，其余出口全报额度用完。
      // 连不上的靠重抽（REDRAW）去救，不该拉低额度判断的门槛。
      const triedTotal = Math.max(1, Math.min(attempts, MAX_TRIES));
      const exhausted = quotaHits > 0 && quotaHits >= Math.max(1, triedTotal - netHits);
      // ROTATE_CAP_V1：连续换了几轮新出口仍然全部 429，就必须收手报错。
      // 原来每次换到「新批」都会把 grown/growless 清零，即使这批还是刚失败过的
      // 同一批端口，也会无限重入 → 界面永远「进行中」，既不出字也不报错。
      const rotateRounds = Number(opts.__rotateRounds) || 0;
      if (exhausted && rotateRounds >= 2) {
        throw Object.assign(new Error('出口池这一批额度都用完了，连续换了几轮仍然 429'), {
          code: (quotaErr && quotaErr.code) || 'FREE_USAGE_LIMIT',
          exhausted: true,
          rotations: rotateRounds,
        });
      }
      // AUTO_ALLOC_ALWAYS_V1：换批恒开。
      // 原来这里读 .auto-alloc.json 的 enabled，关掉就 throw 让请求如实报错；
      // 用户原话「这个本来就是自动的，按钮去掉」—— 换批是插件的核心行为，
      // 保留一个「关掉它」的开关只会让人以为关了还能用（实际只会失败）。
      // 所以开关与这条降级分支一起删掉，额度耗尽一律换新一批。
      if (exhausted) {
        blog(`换批：${model} 在 ${quotaHits} 条出口上额度全用完，开始换新一批`);
        try {
          opts.onProgress?.({ rotating: true, reason: `这一批 ${quotaHits} 条通道额度全用光了，直接换下一批` });
        } catch { /* ignore */ }
      }
      if (!exhausted && (!opts.__batchWaited || opts.__forceBatchWait) && batchWaitMs > 0) {
        try {
          opts.onProgress?.({ rotating: true, reason: `这一批暂时都没连上，先等 ${Math.round(batchWaitMs / 1000)} 秒让它们连一次` });
        } catch { /* ignore */ }
        await new Promise((resolve) => {
          let done = false;
          const finish = () => { if (done) return; done = true; clearTimeout(t); resolve(); };
          const t = setTimeout(finish, batchWaitMs);
          try {
            if (opts.signal) {
              if (opts.signal.aborted) return finish();
              opts.signal.addEventListener('abort', finish, { once: true });
            }
          } catch { /* ignore */ }
        });
        if (opts.signal && opts.signal.aborted) {
          throw Object.assign(new Error('已停止'), { code: 'ABORTED' });
        }
        // 等完再看一眼：这一批里有通道恢复了吗？
        // 光等没用 —— 状态文件里它们还挂着失败。所以等完之后**重新探一遍这一批**，
        // 探通了就算它回来了（这就是「等所有出口 IP 都成功连接」的落地方式）。
        let back = [];
        try {
          const w0 = await import('./warp-egress.js');
          const batch = proxies.filter(Boolean).slice(0, 10);
          const res = await Promise.all(batch.map((px) => probeTunnelLive(px, { timeoutMs: 15000 }).catch(() => null)));
          batch.forEach((px, i) => {
            const r = res[i];
            if (r && r.ok && !back.includes(px)) back.push(px);
          });
          for (const px of w0.readyWarpProxies() || []) {
            if (px && !back.includes(px)) back.push(px);
          }
        } catch { /* ignore */ }
        if (back.length) {
          try {
            opts.onProgress?.({ rotated: back.length, reason: `等到了，这一批有 ${back.length} 条通道连上了，接着用 ${model} 跑` });
          } catch { /* ignore */ }
          return bridgeSend(site, prompt, {
            ...opts,
            __model: model,
            __batchWaited: true,
            __extraExits: back,
          });
        }
      }
      // SWITCH_BATCH_V1（m14857）：换下一批的判定条件 ——
      // 这一批的额度用完（表现为 deepseek flash 连不上 / 428 FREE_USAGE_LIMIT），就整批换掉。
      // 优先切「已经备好的那一批」（双缓冲，瞬时切换）；
      // 备好的不够才现场抽一批，抽的是「一批」而不是 1 条 —— 一条一条补会把
      // 双缓冲的节奏打乱，用户也会看到出口数一直在抖。
      try {
        opts.onProgress?.({ rotating: true, reason: grownRounds ? '这一批额度也完了，换下一批' : '这一批额度用完（deepseek flash 连不上），换下一批' });
      } catch { /* ignore */ }
      let fresh = [];
      let dualRotated = false;
      try {
        const w = await import('./warp-egress.js');
        // REDRAW_LOCK_V1（m18043）：换批**不解锁**。
        // 双缓冲下这批出口是在后台「备用」阶段就打通并逐个上锁的，
        // 换批只是改了用哪批，不该让它们重新打通一遍（那等于把已经
        // 验过的 /64 又烧一遍）。锁是端口粒度的，隧道关掉时自动摘掉。
        const want = Math.max(1, Math.min(Number(opts.__batchWant) > 0 ? Number(opts.__batchWant) : (Number(readRuntime().batchSize) || 2), 10));
        // DUAL_ROTATE_V1（m18155）：换批 = 第一批下台、第二批上台、第三批开始起。
        // 这就是用户说的「双缓冲」：任何时候都保持两批 —— 一批在用、一批备好。
        // 优先走这条路径；只有登记表是空的时候（老用户第一次升级 / 隧道全关过）
        // 才回落到下面「从 readyWarpProxies 里挑」的老逻辑。
        const rot = await w.rotateBatches().catch((e) => {
          blog(`双缓冲轮换失败 ${(e && e.message) || e}`);
          return null;
        });
        const promoted = rot && rot.promote ? rot.promote.ports.map((p) => `socks5://127.0.0.1:${p}`) : [];
        if (promoted.length) {
          fresh = promoted.slice();
          dualRotated = true;
          blog(`换批（双缓冲）：A 批下台 ${rot.retire.ports.length} 条，B 批上台 ${promoted.length} 条，开始补第三批 ${rot.wantNext} 条`);
          // 第三批：后台补，不占这次请求的时间。BATCH_DEDUPE_V1（m18203）——
          // 第三批不会重抽「刚上台那批」的 /64，也不会用刚下台那批的账号。
          if (rot.wantNext > 0) {
            setTimeout(() => {
              w.dualBatchSetup({
                perBatch: rot.wantNext,
                deadlineAt: Date.now() + 60000,
                skipSegs: rot.promote ? rot.promote.segs : [],
                skipAccounts: rot.retire.accounts || [],
                // CURSOR_WRAP_V1（m18863）：下台那批已经是账号池最后一批时，
                // 补的这一批从第 1 个账号重新开始 —— 用户原话「当最后一批通道
                // 正在使用的时候就起账号池的第一批通道（对应第一个账号）」。
                fromStart: !!rot.fromStart,
                // LOCK_AFTER_ROTATE_V1：换批补第三批后，也走「去重+重抽+上锁」，
                // 让换批后重新达到锁平衡。否则换批后锁丢失（redraw-lock.json 空），
                // 运行期重抽/池子对齐又乱动，平衡再次被打破。
                lockAtEnd: true,
                probeExit: (px) => tunnelProbe(px).catch(() => null),
              })
                .then((r) => blog(`第三批就位：B 批 ${r.standby.length} 条`))
                .catch((e) => blog(`第三批失败 ${(e && e.message) || e}`));
            }, 50);
          }
          try { opts.onProgress?.({ reuseCount: promoted.length, reason: `双缓冲换批：切到备好的 ${promoted.length} 条通道` }); } catch { /* ignore */ }
        }
        // ① 先看备好的那一批
        let ready = [];
        try { ready = (w.readyWarpProxies() || []).filter(Boolean); } catch { /* ignore */ }
        if (dualRotated) {
          // 双缓冲已经切换过了，不用再挑。
        } else if (ready.length >= want) {
          fresh = ready.slice(0, want);
          try { opts.onProgress?.({ reuseCount: ready.length, reason: `切到备好的 ${fresh.length} 条通道` }); } catch { /* ignore */ }
        } else {
          fresh = ready.slice();
          // ② 备好的不够，现场抽一批补足
          let existing = 0;
          try { existing = (w.rankedWarpAccounts() || []).filter((a) => a && a.rank <= 2).length; } catch { /* ignore */ }
          try { opts.onProgress?.({ reuseCount: existing, reason: `备好的只有 ${ready.length} 条，现抽 ${want - ready.length} 条` }); } catch { /* ignore */ }
          // BATCH_BUDGET_V1（m17628）：换批抽签必须有预算，否则「整池额度用光」
          // 时它会一直抽下去 —— 实测 106 秒还在抽、一个可用都没有，用户看到的就是
          // 「换批了但一直不回话」。预算用 batchWaitMs 的一半，抽不到就带着
          // 手上的（可能为空）返回，由上层如实报错并退避。
          // 预算随空转轮次递减：第一轮给足（可能是真的账号不够，抽 25 秒不算浪费），
          // 第二轮 15 秒，第三轮 8 秒 —— 额度日结耗尽时，抽多久都是同一个 429，
          // 实测三轮都给 25 秒就是 128 秒才报错，太久了。
          const baseBudget = Math.max(8000, Math.min(Number(readRuntime().batchWaitMs) || 20000, 25000));
          const batchBudget = growlessRounds <= 0 ? baseBudget
            : Math.max(6000, Math.round(baseBudget * Math.pow(0.6, growlessRounds)));
          blog(`换批抽签开始 想抽=${want - fresh.length} 条 预算=${batchBudget}ms 轮次=${growlessRounds}`);
          const grew = await w.farmWarpAccounts({
            want: want - fresh.length,
            maxTries: Math.max(8, existing + 4),
            lanes: 6,
            deadlineAt: Date.now() + batchBudget,
            probeExit: (px) => tunnelProbe(px),
          });
          blog(`换批抽签结束 抽到=${(grew.exits || []).length} 条`);
          for (const x of grew.exits || []) {
            const px = String((x && x.proxy) || '');
            if (px && !fresh.includes(px)) fresh.push(px);
          }
        }
      } catch (e) {
        // 换批失败就按原错误报出去，但得让人知道是「抽不出新出口」而不是「模型坏了」。
        blog(`换批失败 ${(e && (e.code || e.message)) || '未知'}`);
      }
      if (fresh.length) {
        blog(`换批成功 新批=${fresh.length} 条 [${fresh.slice(0, 4).map(proxyRawText).join(' ')}] 继续 model=${model}`);
        try { opts.onProgress?.({ rotated: fresh.length, reason: `已换下一批（${fresh.length} 条通道），接着用 ${model} 跑` }); } catch { /* ignore */ }
        return bridgeSend(site, prompt, { ...opts, __model: model, __grown: grownRounds + 1, __growless: 0, __batchWaited: false, __extraExits: fresh, __rotateRounds: rotateRounds + 1 });
      }
      // 这一次没拿到新出口（账号池空了 / 注册被 Cloudflare 限流）。
      // GROW_GIVEUP_V1（m17628）——
      // 以前这里是 ENDLESS_ROTATE_V1：不停，退避一会儿接着来，理由是「账号池会随着
      // 注册慢慢长出来」。那个理由在「账号不够」时成立，但用户这次报的是另一种情况：
      // 整个池子对这个模型的额度都用完了（额度按 IPv6 /64 计、UTC 零点才重置），
      // 再抽 1 万个新出口也是同样的 429。实测就这样空转了 120 秒、重抽 32 轮、
      // 一条新出口都没抽到，用户看到的是「一直在转，不回话」。
      // 所以：连续抽不到就如实报错（带着「这一批的额度已经用完」这个事实），
      // 让人知道去等重置或换模型，而不是陪它空转。
      // 两轮就够了：farmWarpAccounts 抽签时自己就用 probeExit 探过额度，
      // 「抽到 0 条」本身就等于「新出口也是同一个 429」。第三轮几乎没有新增信息，
      // 只是把用户多等 20 秒。
      const MAX_GROWLESS = 2;
      if (growlessRounds >= MAX_GROWLESS) {
        const why = quotaErr ? '这一批出口的额度都用完了（额度按出口的 /64 计，UTC 零点重置）' : '抽不出能用的新出口';
        blog(`放弃换批：空转 ${growlessRounds} 轮，${why}`);
        throw Object.assign(new Error(`${why}，换了 ${growlessRounds} 轮新出口都没抽到。等额度重置，或在面板上换一条出口 / 换个模型。`), {
          code: (quotaErr && quotaErr.code) || 'BATCH_EXHAUSTED',
          exhausted: true,
          growless: growlessRounds,
        });
      }
      // 退避 3→6→12→24→30 秒封顶，既不打爆注册接口，也不让用户干等太久。
      const waitMs = Math.min(30000, 3000 * Math.pow(2, Math.min(growlessRounds, 4)));
      try {
        opts.onProgress?.({ rotating: true, reason: `这次没换到，${Math.round(waitMs / 1000)} 秒后再试（第 ${growlessRounds + 1} 次空转）` });
      } catch { /* ignore */ }
      await new Promise((resolve) => {
        const t = setTimeout(resolve, waitMs);
        try {
          if (opts.signal && typeof opts.signal.addEventListener === 'function') {
            opts.signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
          }
        } catch { /* ignore */ }
      });
      if (opts.signal && opts.signal.aborted) {
        throw Object.assign(new Error('已停止'), { code: 'ABORTED' });
      }
      return bridgeSend(site, prompt, { ...opts, __model: model, __grown: grownRounds + 1, __growless: growlessRounds + 1 });
    }
    // 出口真的用完了才报错：优先报「额度用完」（更贴近事实），否则报最后一个错误。
    if (quotaErr) throw quotaErr;
    if (overdueNoticed && lastErr) {
      throw Object.assign(new Error(`试完 ${attempts} 个出口都没有能用的（${String(lastErr.message || '').slice(0, 60)}）`), { code: lastErr.code || 'NO_PROXY' });
    }
    throw lastErr || new Error('Bridge 没有返回');
  }

  // 注意：reasoning 已经在 bridgeOnce 里边流边推过了，这里只补 steps，
  // 否则思考会在界面上出现两遍（m13493）。
  const stepsText = String(result.steps || '').trim();
  if (stepsText) {
    try { opts.onThinking?.(stepsText); } catch { /* ignore */ }
  }
  if (opts.rawCalls) {
    const calls = Array.isArray(result.toolCalls) ? result.toolCalls : [];
    if (!String(result.text || '').trim() && !calls.length && !String(result.reasoning || '').trim()) {
      throw new Error('Bridge 没有给出答复（可能被限流或额度耗尽）');
    }
    return { text: String(result.text || '').trim(), toolCalls: calls, reasoning: String(result.reasoning || '') };
  }
  if (!String(result.text || '').trim() && !String(result.reasoning || '').trim()) {
    throw new Error('Bridge 没有给出答复（可能被限流或额度耗尽）');
  }
  return String(result.text || '').trim();
}

/** 只读：当前 agentId → bridge session 映射。 */
export function bridgeSessionInfo(agentId) {
  const sessions = readSessions();
  const key = `eagent:${String(agentId || 'default')}`;
  return { agentId: String(agentId || ''), sessionId: sessions[key] || '', total: Object.keys(sessions).length };
}

// —— 代理 × 模型 可用性矩阵 ——

/**
 * 探一次「这个出口 + 这个模型」能不能真正出字。
 * 和 probeProxy 的区别：probeProxy 只验隧道能不能通，
 * 这里要真发一句话给上游，才能区分「能连但没额度」和「能连且能用」。
 *
 * 返回 { ok, kind, ms, detail }：
 *   ok          → 真的拿到回复
 *   quota       → 连得上，但免费额度用完（限流类，换个时间/模型可能还行）
 *   unavailable → 上游明说这个模型不可用（换代理也没用）
 *   blocked     → 403 免费档被限制
 *   network     → 代理连不上 / 隧道断 / 超时
 */

/** 批次抽签/重抽时的探针：只验隧道连通，不调用模型。
 * 免费额度按出口 /64 分桶且很小，任何模型探针都会吃掉真实请求的额度；
 * 额度由真实请求的 429 结果发现并写回 exit-state。 */
function tunnelProbe(raw) {
  const timeoutMs = Math.max(4000, Math.min(Number(readRuntime().probeTimeoutMs) || 12000, 20000));
  return probeTunnelLive(raw, { timeoutMs }).then((r) => {
    const res = r || { ok: false, kind: 'network' };
    return res.ok ? { ...res, kind: 'usable' } : res;
  });
}

export function probeProxyModel(site, proxy, model, opts = {}) {
  return serialProbe(() => withProbeSlot(() => probeProxyModelOnce(site, proxy, model, opts)));
}

async function probeProxyModelOnce(site, proxy, model, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 20000;
  const baseUrl = resolveBaseUrl(site);
  const apiKey = resolveApiKey(site);
  const started = Date.now();
  try {
    // 探活用一个一次性 session，别污染正常对话的上下文。
    const sessionId = mintSessionId();
    // HARD_TIMEOUT_V1：bridgeOnce 内部靠 streamChat 的 deadline，但若底层
    // wreq/undici 挂起（不返回也不 reject），matrixRunning 会永久占着，
    // 整个模型矩阵测试从此停摆（实测 19:05 后 31 分钟没再测一条）。
    // 这里在 bridgeOnce 外再套一层 Promise.race 硬超时，到点必返回，
    // 保证「任何一次测试都不可能永久挂起」。
    const hardMs = timeoutMs + 3000;
    const hard = new Promise((resolve) => {
      setTimeout(() => resolve({ ok: false, kind: 'network', ms: Date.now() - started, detail: '硬超时' }), hardMs);
    });
    const r = await Promise.race([
      hard,
      bridgeOnce({
        baseUrl, apiKey, model, payload: '回复两个字：收到', sessionId,
        proxy, timeoutMs, signal: opts.signal,
      }),
    ]);
    const text = String(r.text || '').trim();
    if (text) return { ok: true, kind: 'ok', ms: Date.now() - started, detail: text.slice(0, 40) };
    return { ok: false, kind: 'unknown', ms: Date.now() - started, detail: '没有返回内容' };
  } catch (err) {
    const ms = Date.now() - started;
    const code = String(err?.code || '');
    const msg = String(err?.message || err || '');
    let kind = 'unknown';
    if (code === 'FREE_USAGE_LIMIT' || code === 'RATE_LIMIT') kind = 'quota';
    else if (code === 'FREE_TIER_GATE') kind = 'blocked';
    // 410 deprecated / 400 Model is unavailable / model_not_found 都是「这个模型没了」，
    // 不是一个网络或额度问题——分开标，用户才知道该换模型而不是换代理。
    else if (/deprecated|has been retired|discontinued/i.test(msg)) kind = 'unavailable';
    else if (/Model is unavailable|model_not_found|not available/i.test(msg)) kind = 'unavailable';
    else if (code === 'PROVIDER_HTTP_ERROR' && /Model is unavailable/i.test(msg)) kind = 'unavailable';
    else if (/超时|ECONNREFUSED|ECONNRESET|SOCKS|隧道|TLS|network|disconnected|socket/i.test(msg)) kind = 'network';
    else if (/额度|free usage|429/i.test(msg)) kind = 'quota';
    return { ok: false, kind, ms, detail: msg.slice(0, 120) };
  }
}
