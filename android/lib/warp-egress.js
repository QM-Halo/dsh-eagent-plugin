/* WARP_EGRESS_V3 —— 用 usque(MASQUE over HTTP/2) 造独立出口，支持多账号轮换。
 *
 * 为什么是这个方案（实测结论，别再走回头路）：
 *   - opencode 免费额度按出口 IP 分桶，本机只有一个 IP，用完当天就没了。
 *   - 本机 UDP 到 Cloudflare WARP 的 2408/500/4500 全被封 → WireGuard 类方案
 *     （wireproxy / warp-cli / wgcf）一律起不来。
 *   - MASQUE(CONNECT-IP, RFC 9484) 跑在 TCP 443 的 TLS 里，实测可达、隧道能建，
 *     出口 IP 变成 Cloudflare 的地址，额度池跟着换。
 *
 * V3 相比 V2 增加了「多账号」：
 *   - 每个账号一份 config：.warp/accounts/<id>.json
 *   - usque 用 -c 指定配置文件，所以 N 个账号可以同时各起一条出口，互不干扰
 *   - registerWarpAccount() 自动注册新账号（同一个公网 IP 也能反复注册）
 *   - rotateWarpAccount() 一次搞定「注册 → 起出口 → 关旧的」
 */
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(HERE, '..');

export const WARP_DIR = path.join(PLUGIN_ROOT, '.warp');
export const ACCOUNTS_DIR = path.join(WARP_DIR, 'accounts');
// AUTO_REG_V1（m13260）：账号自动攒。用户不需要再点「补货」「换账号」，
// 只设一个间隔，后台自己注册 + 验证 + 把能用的接进出口。
export const AUTO_PATH = path.join(WARP_DIR, 'auto.json');
export const AUTO_OPTIONS = [0, 15, 30, 60, 180]; // 分钟，0 = 关
export const AUTO_COUNT_OPTIONS = [1, 2, 3, 5, 8];  // 每次补几个能用出口
// WARP_BOOTSTRAP_V1（m13078）：换一台设备、只装插件的情况下，
// .warp/usque 这个 12MB 的二进制不该靠包里带（体积大、还是别人的构建产物）。
// 第一次用到时按平台从 GitHub 下回来；下不到再退回包里自带的。
export const USQUE_VERSION = 'v4.2.1';
// 注意仓库名是 Diniboy1123（作者本人），不是各种 fork —— fork 的 releases 常常是空的。
const USQUE_ASSET = 'usque_4.2.1_linux_arm64.zip';
const USQUE_RELEASE = `https://github.com/Diniboy1123/usque/releases/download/${USQUE_VERSION}/${USQUE_ASSET}`;
export const USQUE_URLS = [
  USQUE_RELEASE,
  `https://ghproxy.net/${USQUE_RELEASE}`,
  `https://github.moeyy.xyz/${USQUE_RELEASE}`,
  `https://gh-proxy.com/${USQUE_RELEASE}`,
];
export const BIN_PATH = path.join(WARP_DIR, 'usque');
const PORT_BASE = 27500;
const EXITS_PATH = path.join(WARP_DIR, 'exits.json');
// EXIT_STATE_V1（m14451）：每条出口自己的状态（能不能用、上次什么时候探的）。
// 面板和 bridgeSend 都按它排序 —— 「备好的那一批」就是这个文件里 kind=usable 的。
const EXIT_STATE_PATH = path.join(WARP_DIR, 'exit-state.json');

const STATIC_PATH = path.join(WARP_DIR, 'static-exits.json');

// —— STATIC_EXIT_V1: external socks source ——
// (see docs: ssh -L forward a remote usque socks port, register it here)
export function readStaticExits() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATIC_PATH, 'utf8'));
    const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.exits) ? raw.exits : []);
    const out = [];
    const seen = new Set();
    for (const it of list) {
      const port = Number(it && it.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535 || seen.has(port)) continue;
      seen.add(port);
      out.push({ port, label: String((it && it.label) || ''), note: String((it && it.note) || '') });
    }
    return out;
  } catch { return []; }
}

function writeStaticExits(list) {
  try {
    const clean = (Array.isArray(list) ? list : []).map((it) => ({
      port: Number(it.port), label: String(it.label || ''), note: String(it.note || ''),
    }));
    fs.writeFileSync(STATIC_PATH, JSON.stringify(clean, null, 2));
  } catch { /* ignore */ }
}

// —— static exit liveness ——
// proot 容器里 /proc/net/tcp 不可读（Permission denied），
// 所以用一次短超时 TCP connect 异步探活，结果缓存；没探过时按「在听」乐观处理。
const STATIC_LIVE = new Map(); // port -> { ok, at, busy }

function probeStaticPort(port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    let done = false;
    const fin = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => fin(false));
    sock.once('connect', () => fin(true));
    sock.once('error', () => fin(false));
  });
}

/** 后台刷新静态出口可用性（fire-and-forget）。 */
function refreshStaticLiveness(list) {
  for (const x of list) {
    const cur = STATIC_LIVE.get(x.port);
    if (cur && (cur.busy || Date.now() - cur.at < 45000)) continue;
    STATIC_LIVE.set(x.port, { ok: cur ? cur.ok : true, at: cur ? cur.at : 0, busy: true });
    probeStaticPort(x.port).then((ok) => {
      STATIC_LIVE.set(x.port, { ok, at: Date.now(), busy: false });
    }).catch(() => {
      STATIC_LIVE.set(x.port, { ok: false, at: Date.now(), busy: false });
    });
  }
}

/** 没探过先乐观算活，探过就按最近结果。 */
function staticExitAlive(port) {
  const cur = STATIC_LIVE.get(port);
  if (!cur) return true;
  if (cur.busy && cur.at === 0) return true;
  return cur.ok;
}

/** 手动探一次并记入缓存（测试 / 面板用）。 */
export async function pingStaticExit(port) {
  const n = Number(port);
  const ok = await probeStaticPort(n);
  STATIC_LIVE.set(n, { ok, at: Date.now(), busy: false });
  return ok;
}

/** sync static-exits.json into RUNNING (idempotent). */
function syncStaticExits() {
  const list = readStaticExits();
  const known = new Set(list.map((x) => x.port));
  for (const [port, r] of [...RUNNING]) {
    if (r && r.static && !known.has(Number(port))) RUNNING.delete(port);
  }
  for (const x of list) {
    if (RUNNING.has(x.port)) continue;
    RUNNING.set(x.port, {
      port: x.port,
      proxy: 'socks5://127.0.0.1:' + x.port,
      pid: 0,
      static: true,
      label: x.label || '',
      endpoint: 'static',
      startedAt: 0,
      logFile: '',
    });
  }
}

export function addStaticExit(port, label = '', note = '') {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1024 || n > 65535) return { ok: false, error: 'bad port' };
  const list = readStaticExits().filter((x) => x.port !== n);
  list.push({ port: n, label: String(label || ''), note: String(note || '') });
  writeStaticExits(list);
  syncStaticExits();
  return { ok: true, port: n };
}

export function removeStaticExit(port) {
  const n = Number(port);
  const before = readStaticExits();
  const after = before.filter((x) => x.port !== n);
  const changed = after.length !== before.length;
  if (changed) writeStaticExits(after);
  const rec = RUNNING.get(n);
  if (rec && rec.static) RUNNING.delete(n);
  return changed;
}

// REDRAW_LOCK_V1（m18043）：重抽只在「把这一批打通」时用。
// 一旦所有出口的 deepseek flash 都能连上，就锁住重抽 —— 之后额度用光是
// 正常消耗，不该再用重抽去遮它；那时该做的是换批。
const REDRAW_LOCK_PATH = path.join(WARP_DIR, 'redraw-lock.json');
const EXIT_STATE_FRESH_MS = 20 * 60 * 1000;
import { readRuntime } from './runtime-config.js';
import { blog } from './bridge-log.js';
/** 账号额度状态（ACCOUNT_QUOTA_V1）。
 *  实测：同一个出口 IP 104.28.208.136 下，4/9 个新账号能用、5 个已用完，
 *  所以额度挂在 **WARP 设备凭证** 上，不是挂出口 IP。账号池才是额度池。 */
const ACCOUNT_STATE_PATH = path.join(WARP_DIR, 'account-state.json');

/**
 * MASQUE over HTTP/2 用的端点（TCP 443）。
 *
 * ENDPOINT_POOL_V1（m14253）：原来只有 4 个端点，实测**同一个端点反复给出
 * 同一个 /64**（162.159.197.2 连开两条都是 2a09:bac5:1f0b:183c）。
 * 而 /64 决定额度桶，所以端点池太小 = 桶池太小。
 *
 * 扫了 70 个候选：162.159.198.1~20 / 197.1~20 / 199.1~20 / 204.x，
 * 61 个 TCP 可达。扩到 61 个之后，同样 16 条隧道能拿到 12 个不同 /64
 * （只撞 4 次），而原来 4 个端点时撞得更厉害。
 */
// MASQUE_H2_POOLS_V1（对齐 warpscout 实测）：--http2（masque-h2）真正的端点池
// 是 162.159.198.0/24 + 162.159.199.0/24 共 512 个 IPv4，不是之前硬编码的 18 个。
// 之前的 ENDPOINT_ROTATE_V1 只扫了 198.2~198.20 就断言「199 段起不来」，是误判——
// 单个端点单次失败不代表不可用（warpscout 实测要试 3 次，同一端点时好时坏）。
export const WARP_ENDPOINTS = (() => {
  const out = [];
  // .0 是网段地址，TCP 建连必失败；.255 也一并跳过。换批抽签的 pickEndpoint
  // 默认从下标 0 取，原来会整批抽到 162.159.198.0，导致第三批全部起不来。
  for (let i = 1; i <= 254; i += 1) out.push(`162.159.198.${i}`);
  for (let i = 1; i <= 254; i += 1) out.push(`162.159.199.${i}`);
  return out;
})();

// MASQUE_H2_PORTS_V1（对齐 warpscout masqueEndpointPorts）：CF 在 7 个端口都服务。
// 之前只固定 -P 443，某些网络/端点 443 被限但其它端口通。轮换端口能多一条路。
export const WARP_ENDPOINT_PORTS = [443, 500, 1701, 4500, 4443, 8443, 8095];

// MASQUE_H2_EXT_PORTS_V1（对齐 warpscout extendedWarpPorts）：主端口全被墙时的备选端口。
// 这些是 CF 在 UDP 侧也服务的端口（CloudflareWarpSpeedTest 实测），加入轮换进一步
// 扩大「端点 × 端口」组合空间，提高换到不同出口 /64 的概率。
export const WARP_ENDPOINT_EXT_PORTS = [
  854, 859, 864, 878, 880, 890, 891, 894, 903, 908,
  928, 934, 939, 942, 943, 945, 946, 955, 968, 987,
  988, 1002, 1010, 1014, 1018, 1070, 1074, 1180, 1387, 1843,
  2371, 2506, 3138, 3476, 3581, 3854, 4177, 4198, 4233, 5279,
  5956, 7103, 7152, 7156, 7281, 7559, 8319, 8742, 8854, 8886,
];

// masqueDefaultSNI：官方 MASQUE 默认 SNI。之前用 www.cloudflare.com，与端点不一致
// 也没关系（--insecure 已禁用 pinning），但官方 SNI 兼容性最好。
// SNI_ROTATE_V1：官方 SNI（consumer-masque.cloudflareclient.com）是被 DPI 精准识别的
// 特征 —— 大陆运营商据此 reset MASQUE 握手（connection reset by peer）。usque 作者
// 明确说换 `-s` 成任意域名连接照样通（因为 --insecure 禁用了证书校验）。所以这里把
// SNI 从「固定官方值」改成「普通域名池」轮换，绕过 DPI 对官方 SNI 的识别。
export const WARP_SNI_POOL = [
  'speed.cloudflare.com',      // usque-custom-pro 实测最稳
  'www.cloudflare.com',
  'www.apple.com',
  'www.microsoft.com',
  'www.google.com',
  'consumer-masque.cloudflareclient.com',  // 官方值，兜底保留
];

/** 轮换取一个 SNI，配合 --insecure 让 DPI 认不出 MASQUE 特征。 */
export function nextWarpSNI() {
  return WARP_SNI_POOL[Math.floor(Math.random() * WARP_SNI_POOL.length)];
}

// MASQUE_H2_POOLS_V6_V1（对齐 warpscout masqueH2PoolsV6）：IPv6 端点池是两整个 /48，
// 地址近乎无限（2^80 个）。不全部展开，按需生成：每次取一个随机 /64 内的随机低位。
// 只有这些段是活的（warpscout 实测 101/102/105/106 和 wg 池全死），所以只扫这两段。
export const WARP_ENDPOINT_POOLS_V6 = [
  '2606:4700:103',
  '2606:4700:104',
];

/** 从 IPv6 /48 池里随机生成一个端点地址。格式 = 前缀:0:随机:随机:随机:2（8 组合法 IPv6）。 */
export function randomWarpEndpointV6() {
  const base = WARP_ENDPOINT_POOLS_V6[Math.floor(Math.random() * WARP_ENDPOINT_POOLS_V6.length)];
  const hextet = () => Math.floor(Math.random() * 0x10000).toString(16);
  // 前缀（3 组）：2606:4700:103 或 104；hextet 4 固定 0（对齐 warpscout）；
  // hextet 5~7 随机；最后一组固定 2（MASQUE 服务在 ::2，见 warpscout masquePoolsV6）。
  return `${base}:0:${hextet()}:${hextet()}:${hextet()}:2`;
}

/** 正在跑的出口：port -> { pid, port, proxy, endpoint, startedAt, logFile, accountId } */
const RUNNING = new Map();

/**
 * 出口注册表落盘（WARP_PERSIST_V1）。
 * RUNNING 只在内存里，插件一重载就全丢 —— 进程还在跑却没人管，端口被白占。
 * 所以每次变更都写 .warp/exits.json，启动时 readExits() 把还活着的捞回来。
 */
function alivePid(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/**
 * 端口上有没有人在听（WARP_PORT_ALIVE_V1）。
 * 只信 pid 会误判：usque 被 setsid 起在独立会话里，插件重载后记录的 pid
 * 可能已经对不上（实测 exits.json 里 pid=6032 早死，端口 28100 上跑的是 1245）。
 * 所以 pid 死了还要再看一眼端口 —— 端口还通就说明出口活着，照旧认它。
 */
/** 端口通了但 pid 对不上 → 从 /proc 里把真正的 usque pid 找回来。
 *  注意：/bin/sh 在这台机上是 dash，不支持 /dev/tcp，所以只能扫 /proc。
 *  匹配要求第一个 argv 的 basename 是 usque，避免误中「命令行里恰好提到 usque」的进程。 */
/**
 * PROC_SCAN_ONCE_V1：一次 /proc 扫描拿到「所有活着的 usque」的 端口→pid。
 *
 * 原来每个出口都单独调 findPidByPort()，而它要遍历整个 /proc 读每个进程的
 * cmdline。31 条出口 × 189 个进程 ≈ 6000 次文件读，实测一次 warpStatus()
 * 要 878ms —— 面板每 5 秒跑一次 data()，还全是同步调用，所以用户点任何按钮
 * 都像「eagent 无响应」。这里改成每次调用只扫一遍。
 */
function scanUsquePorts() {
  const out = new Map();
  try {
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
        if (!argv.length || path.basename(argv[0]) !== 'usque') continue;
        let port = 0;
        for (let i = 0; i < argv.length; i += 1) {
          if (argv[i] === '-p' || argv[i] === '--port') port = Number(argv[i + 1]) || 0;
          else if (String(argv[i]).startsWith('--port=')) port = Number(String(argv[i]).slice(7)) || 0;
          if (port > 0) break;
        }
        if (port > 0) out.set(port, Number(pid));
      } catch { /* 进程刚好退出 */ }
    }
  } catch { /* ignore */ }
  return out;
}

/**
 * MULTIPROC_SYNC_V1：不同进程各自持有 RUNNING，但 usque 是同一台机器上的真实进程。
 * 只认文件里的旧记录会漏掉别的进程刚起的出口（exit-pool 端点看不到面板刚起的
 * 通道，还反过来用旧快照覆盖 batches/exits）。这里把 /proc 里所有活着的 usque
 * 补进本进程的 RUNNING，保证各进程看到同一套出口。
 */
function adoptLiveUsquePorts(live = scanUsquePorts()) {
  let changed = false;
  for (const [port, pid] of live) {
    const cur = RUNNING.get(port);
    if (cur) {
      if (!cur.static && Number(cur.pid) !== Number(pid)) {
        RUNNING.set(port, { ...cur, pid, port });
        changed = true;
      }
      continue;
    }
    let accountId = '';
    try {
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
      const ci = argv.indexOf('-c');
      const cfgFile = ci >= 0 ? String(argv[ci + 1] || '') : '';
      const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(path.basename(cfgFile));
      if (m) accountId = m[1];
    } catch { /* ignore */ }
    RUNNING.set(port, {
      pid,
      port,
      proxy: `socks5://127.0.0.1:${port}`,
      endpoint: '',
      accountId,
      startedAt: Date.now(),
      logFile: path.join(WARP_DIR, `usque-${port}.log`),
      adopted: true,
    });
    changed = true;
  }
  return changed;
}

function findPidByPort(port) {
  try {
    const want = `-p ${Number(port)}`;
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
        if (!argv.length) continue;
        if (path.basename(argv[0]) !== 'usque') continue;
        if (argv.some((a) => a === '-p') || argv.join(' ').includes(want) === false) {
          if (!argv.join(' ').includes(want)) continue;
        }
        return Number(pid);
      } catch { /* 进程刚好退出 */ }
    }
  } catch { /* ignore */ }
  return 0;
}

function portListening(port) {
  return findPidByPort(port) > 0;
}

function saveExits() {
  try {
    // static exits live in static-exits.json, never in exits.json
    const list = [...RUNNING.values()].filter((r) => !r.static).map((r) => ({ ...r }));
    fs.writeFileSync(EXITS_PATH, JSON.stringify(list, null, 2));
  } catch { /* ignore */ }
}

function loadExits() {
  let list = [];
  try { list = JSON.parse(fs.readFileSync(EXITS_PATH, 'utf8')); } catch { return 0; }
  let n = 0;
  const live = scanUsquePorts();
  for (const r of Array.isArray(list) ? list : []) {
    if (!r || !r.port) continue;
    const port = Number(r.port);
    const pidAlive = r.pid && alivePid(r.pid);
    if (!pidAlive) {
      // pid 对不上但端口还在听 → 出口活着，把真 pid 找回来继续用。
      if (!live.has(port)) continue;
      const realPid = live.get(port);
      RUNNING.set(port, { ...r, port, pid: realPid || r.pid, adopted: true });
    } else {
      RUNNING.set(port, { ...r, port });
    }
    n += 1;
  }
  if (Array.isArray(list) && list.length !== n) saveExits();
  return n;
}

// —— EXIT_STATE_V1：每条出口的可用状态（双缓冲的「备好的一批」靠它识别）——

export function readExitState() {
  try {
    const d = JSON.parse(fs.readFileSync(EXIT_STATE_PATH, 'utf8'));
    return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
  } catch { return {}; }
}

function writeExitState(obj) {
  try { fs.writeFileSync(EXIT_STATE_PATH, JSON.stringify(obj, null, 2)); } catch { /* ignore */ }
}

/** 记一条出口的状态。key 用端口（同一端口重抽时会被覆盖，正是我们要的）。 */
export function markExitState(port, patch) {
  const p = Number(port);
  if (!p) return;
  const all = readExitState();
  all[String(p)] = { ...(all[String(p)] || {}), ...patch, at: Date.now() };
  writeExitState(all);
}

/** 只读：当前所有「新鲜且可用」的出口（备好的那一批）。 */
export function readyWarpProxies(freshMs = EXIT_STATE_FRESH_MS) {
  const st = readExitState();
  const now = Date.now();
  const running = new Set(warpStatus().running.map((r) => Number(r.port)));
  return Object.entries(st)
    .filter(([port, rec]) => rec && rec.kind === 'usable' && running.has(Number(port))
      && now - (rec.at || 0) < freshMs)
    .map(([port]) => `socks5://127.0.0.1:${port}`);
}

/** 只读：出口状态统计，面板用。 */
export function exitStateStats() {
  const st = readExitState();
  const now = Date.now();
  const running = new Set(warpStatus().running.map((r) => Number(r.port)));
  const out = { usable: 0, quota: 0, stale: 0, gone: 0 };
  for (const [port, rec] of Object.entries(st)) {
    const p = Number(port);
    if (!rec) continue;
    if (!running.has(p)) { out.gone += 1; continue; }
    if (now - (rec.at || 0) >= EXIT_STATE_FRESH_MS) { out.stale += 1; continue; }
    if (rec.kind === 'usable') out.usable += 1;
    else out.quota += 1;
  }
  return out;
}

// —— REDRAW_LOCK_V1（m18043）：重抽粘性锁 ——
//
// 重抽只干一件事：把一批出口打通（新出口刚起来时常有连不上的，
// 重抽把它们换到能连的 /64）。一批里每条都能连上 deepseek flash 之后，
// 重抽就该失效 —— 那之后遇到的 quota 是额度正常消耗，处理方式是换批，不是烧 /64。
//
// 锁按端口累积（双缓冲）：备用那批是在后台运行中被逐个打通的，
// 换批只是改了「用哪批」，不该让它们重新打通一遍。
export function readRedrawLock() {
  try {
    const d = JSON.parse(fs.readFileSync(REDRAW_LOCK_PATH, 'utf8'));
    return d && typeof d === 'object' && !Array.isArray(d) ? d : null;
  } catch { return null; }
}

/** 锁住重抽。ports 传这一批的端口，不传就取当前在跑的；与既有锁合并。 */
export function lockRedraw(reason = '', ports = null) {
  const list = (Array.isArray(ports) ? ports : warpStatus().running.map((r) => r.port))
    .map(Number).filter(Boolean);
  if (!list.length) return readRedrawLock();
  const prev = readRedrawLock();
  const set = new Set([...(prev && Array.isArray(prev.ports) ? prev.ports.map(Number) : []), ...list]);
  const rec = { locked: true, at: Date.now(), reason: reason || (prev && prev.reason) || '', ports: [...set] };
  try { fs.writeFileSync(REDRAW_LOCK_PATH, JSON.stringify(rec, null, 2)); } catch { /* ignore */ }
  return rec;
}

/** 把某个端口从锁里摘掉（隧道关了 / 被重开换了 /64 时用）。 */
export function unlockRedrawPort(port) {
  const p = Number(port);
  if (!p) return;
  const prev = readRedrawLock();
  if (!prev || !Array.isArray(prev.ports)) return;
  const left = prev.ports.map(Number).filter((x) => x !== p);
  try {
    if (!left.length) fs.rmSync(REDRAW_LOCK_PATH, { force: true });
    else fs.writeFileSync(REDRAW_LOCK_PATH, JSON.stringify({ ...prev, ports: left }, null, 2));
  } catch { /* ignore */ }
}

/** 整把锁清掉（用户手动重置时用）。换批**不要**用它 —— 见上面的说明。 */
export function unlockRedraw() {
  const had = readRedrawLock();
  try { fs.rmSync(REDRAW_LOCK_PATH, { force: true }); } catch { /* ignore */ }
  return had;
}

/** 锁对某个端口生效吗。 */
export function redrawLockedFor(port) {
  const lock = readRedrawLock();
  if (!lock || !lock.locked) return null;
  const ports = Array.isArray(lock.ports) ? lock.ports.map(Number) : [];
  return ports.includes(Number(port)) ? lock : null;
}

/** 只读：给定这批端口是不是都「还有 deepseek 额度」。 */
export function portsAllUsable(ports) {
  const list = (Array.isArray(ports) ? ports : []).map(Number).filter(Boolean);
  if (!list.length) return false;
  const st = readExitState();
  const now = Date.now();
  for (const p of list) {
    const rec = st[String(p)];
    if (!rec || now - (rec.at || 0) >= EXIT_STATE_FRESH_MS) return false;
    if (rec.kind !== 'usable') return false;
  }
  return true;
}

function ensureDirs() {
  try { fs.mkdirSync(ACCOUNTS_DIR, { recursive: true }); } catch { /* ignore */ }
  // ENDPOINT_ROTATE_V1：临时端点账号副本只在隧道存活期间有意义。每次 ensureDirs
  // （起通道前）清一遍旧的 .tmp-accounts，避免长期累积。正在跑的隧道用的是已 spawn
  // 的进程内存，config 已读完，删文件不影响它们。
  try {
    const tmpDir = path.join(WARP_DIR, '.tmp-accounts');
    if (fs.existsSync(tmpDir)) {
      for (const f of fs.readdirSync(tmpDir)) {
        if (f.endsWith('.json')) { try { fs.unlinkSync(path.join(tmpDir, f)); } catch { /* ignore */ } }
      }
    }
  } catch { /* ignore */ }
  // 兼容旧版：老的单账号文件迁进 accounts/
  const legacy = path.join(WARP_DIR, 'config.json');
  try {
    if (fs.existsSync(legacy)) {
      const id = JSON.parse(fs.readFileSync(legacy, 'utf8')).id || 'legacy';
      const dest = path.join(ACCOUNTS_DIR, `${id}.json`);
      if (!fs.existsSync(dest)) fs.renameSync(legacy, dest);
      else fs.unlinkSync(legacy);
    }
  } catch { /* ignore */ }
}

function readAccountState() {
  try { return JSON.parse(fs.readFileSync(ACCOUNT_STATE_PATH, 'utf8')) || {}; } catch { return {}; }
}

function writeAccountState(state) {
  try { fs.writeFileSync(ACCOUNT_STATE_PATH, JSON.stringify(state, null, 2)); } catch { /* ignore */ }
}

/** 记一个账号的额度状态。kind: usable | quota | network */
export function markAccountState(id, patch) {
  if (!id) return;
  const st = readAccountState();
  st[id] = { ...(st[id] || {}), ...patch, at: Date.now() };
  writeAccountState(st);
}

/**
 * 账号排序：能用 → 没测过 → 已过重置点 → 还用完 → 连不上。
 * 起出口时按这个顺序挑，能用的排前面。
 */
export function rankedWarpAccounts() {
  const st = readAccountState();
  const now = Date.now();
  // ACC_ROTATE_V1（m14584）：每一批探测尽量换不同的账号。
  //
  // 以前批次是按 rank 排序直接 slice，rank 0/1 的账号永远排在最前 ——
  // 每批都用那几个号，剩下的号一直不动（不活跃更容易被判定为僵尸设备）。
  // 现在同 rank 内部再按「上次被用」升序：最久没上场的先上。
  const lastUsed = (a) => Number(st[a.id] && st[a.id].usedAt) || 0;
  const rank = (a) => {
    const r = st[a.id];
    if (!r) return 2;
    if (r.kind === 'usable') return 0;
    if (r.kind === 'quota') {
      const reset = Number(r.resetInMs) || 0;
      return r.at + reset < now ? 1 : 4;
    }
    // ACC_RETRY_V1（m18980）：用户现象「A 批/B 批怎么就只有一条」。
    // 真凶不是批次大小，是这行 —— 只要一次起隧道时网络抖了下（大量并发时
    // 12~18 秒探不通很常见），账号就被打上 kind:'network'、永久排到最后，
    // 从此再也不被选中。实测 97 个账号里 84 个这么「死」了，每批自然只剩一条。
    // 这类是**可恢复**的失败：冷却 10 分钟后重新当成没测过的账号，再给它机会。
    const RETRY_MS = 10 * 60 * 1000;
    if (r.kind === 'network' && Number(r.at) + RETRY_MS < now) return 2;
    return 5;
  };
  return listWarpAccounts()
    .map((a) => ({ ...a, rank: rank(a), state: st[a.id] || null, usedAt: lastUsed(a) }))
    // ROUND_ROBIN_V1（m14634）：这里只保证「同一 rank 内顺序稳定」（按 id 排），
    // 真正的循环轮转由 pickAccountsRoundRobin 的游标负责 —— 用户要的是
    // 「从一开始，然后到最后，然后再到一开始」，纯靠 usedAt 排序做不到绕回开头。
    .sort((x, y) => (x.rank - y.rank) || String(x.id).localeCompare(String(y.id)));
}

// —— ROUND_ROBIN_V1（m14634）：账号按顺序循环着用 ——
//
// 用户原话：「账号是循环着来的，就是从一开始，然后到最后，然后再到一开始」
//
// 为什么要这样：以前每批都按 rank 排序直接 slice，rank 0/1 的那几个号
// 永远排最前、每批都是它们，后面的号一直不活跃。循环着轮流上场，
// 一是不让某些设备长期闲置（僵尸特征），二是出口 /64 摊得更开。
const ACCOUNT_CURSOR_PATH = path.join(WARP_DIR, 'account-cursor.json');

export function readAccountCursor() {
  try {
    const o = JSON.parse(fs.readFileSync(ACCOUNT_CURSOR_PATH, 'utf8'));
    return Math.max(0, Number(o.next) || 0);
  } catch { return 0; }
}

export function readAccountCycle() {
  try {
    const o = JSON.parse(fs.readFileSync(ACCOUNT_CURSOR_PATH, 'utf8'));
    return Math.max(0, Number(o.cycle) || 0);
  } catch { return 0; }
}

export function writeAccountCursor(n, cycle) {
  try {
    fs.mkdirSync(WARP_DIR, { recursive: true });
    fs.writeFileSync(ACCOUNT_CURSOR_PATH, JSON.stringify({
      next: Math.max(0, Number(n) || 0),
      cycle: cycle === undefined ? readAccountCycle() : Math.max(0, Number(cycle) || 0),
      at: Date.now(),
    }));
  } catch { /* ignore */ }
}

export function advanceAccountCursor(n) {
  const step = Math.max(0, Number(n) || 0);
  const cur = readAccountCursor();
  // CURSOR_MOD_V1（m18863）：游标必须**规约在池子大小以内**。
  // 原来只是无限累加（实测已经到 144，池子只有 87 个），而取号时用
  // `cursor % n` 掩盖了它 —— 副作用是「游标是否到池尾」这个判断
  // （cursor >= total）会永远为真，换批时每次都绕回第一个账号。
  let total = 0;
  try { total = listWarpAccounts().length; } catch { total = 0; }
  const next = total > 0 ? (cur + step) % total : cur + step;
  writeAccountCursor(next);
}

/** 一轮循环走完（游标绕回开头）就 +1 —— 出口 IP 的去重集合按轮次重置。 */
export function bumpAccountCycle() {
  const next = readAccountCycle() + 1;
  writeAccountCursor(readAccountCursor(), next);
  // CYCLE_SEG_RESET_V1（m18364）：用户明确要求 —— 去重机制的执行周期是
  // 「整个账号池一轮循环」，所以每走完一轮，本轮记录的所有 /64 全部作废，
  // 下一轮重新要求互不相同。这里三处一起清：
  //   · 落盘的 seg-used.json（新轮次、空集合）
  //   · 内存里这一轮正在用的 Set（下一批立刻看到空集合，不会继续沿用旧记录）
  //   · _segCycle 跟随新轮次，farmWarpAccounts 下次进来不会又把旧记录读回来
  try { writeSegUsed(next, []); } catch { /* ignore */ }
  try { _lastUsedSegs.clear(); } catch { /* ignore */ }
  _segCycle = next;
  blog(`账号池走完一轮（第 ${next + 1} 轮）：去重记录清零`);
}

/**
 * 从游标位置开始，按顺序取 count 个账号，取到末尾就绕回开头。
 * 取完把游标前移，下一批自然接着往下走。
 */
export function pickAccountsRoundRobin(count, opts = {}) {
  const want = Math.max(0, Number(count) || 0);
  if (!want) return [];
  // CURSOR_WRAP_V1（m18863）：用户要求「当最后一批通道正在使用的时候就起账号池的
  // 第一批通道（对应第一个账号）」—— 也就是游标走到池尾之后必须**从头开始**，
  // 而不是继续在池尾附近打转。opts.fromStart=true 时直接把游标归零再取。
  if (opts.fromStart) writeAccountCursor(0, readAccountCycle());
  const used = opts.used instanceof Set ? opts.used : new Set();
  // ACC_ACTIVE_DEDUPE_V1：同一个 device credential 同时只开一条出口
  // （除非运行参数显式要求每账号多条）。A/B 起批、换批补第三批、运行期重抽
  // 各自有独立的 used 集合，原来互相看不见，能把同一个 UUID 开成 3~4 条。
  let activeIds = null;
  try {
    const lanesPerAccount = Math.max(1, Number(readRuntime().exitsPerAccount) || 1);
    if (!opts.allowActive && lanesPerAccount <= 1) {
      activeIds = new Set();
      for (const r of RUNNING.values()) {
        if (r && !r.static && r.accountId) activeIds.add(String(r.accountId));
      }
    }
  } catch { /* ignore */ }
  // ROUND_ROBIN_ALL_V1（m14634）：默认把 rank 4（额度用完、还没到重置点）也算进来。
  // 因为 redraw 是「关掉重开换一个 /64」—— 换到新桶就有额度了，
  // 所以「这个号今天用完过」不等于「这个号不能再用」。
  // 只有 rank 5（network：隧道根本起不来）才排除。
  const ok = typeof opts.filter === 'function' ? opts.filter : ((a) => a.rank !== 5);
  // CYCLE_ACCOUNTS_V1（m18990）：账号池会一直增加（自动注册），整池循环一轮越来越久。
  // 用户要求能固定「每轮循环几个账号」：填了 N 就每轮只取 N 个，
  // 下一轮顺延到池子里的下一段 N 个（不是每次都从第一个开始，否则后面的号永远轮不到）。
  const base = rankedWarpAccounts().filter(ok);
  if (!base.length) return [];
  let win = base;
  let cycleLimit = 0;
  try { cycleLimit = Math.max(0, Math.round(Number(readRuntime().cycleAccounts) || 0)); } catch { cycleLimit = 0; }
  if (cycleLimit > 0 && base.length > cycleLimit) {
    const at = (readAccountCycle() * cycleLimit) % base.length;
    win = [];
    for (let i = 0; i < cycleLimit; i += 1) win.push(base[(at + i) % base.length]);
  }
  const winTotal = win.length;
  if (!winTotal) return [];
  // CYCLE_BASE_V1（修复）：游标和「走完一轮」判定统一用稳定窗口 win（排除 rank5 后的
  // 账号全集，或 cycleLimit 截断后的固定窗口），而**不是**排除 used 后的缩小池 pool。
  // 否则 pool 越抽越小，`start + out.length >= n` 越来越容易成立，每换一条隧道就
  // 绕回一次、bumpAccountCycle 一次、去重记录反复清零 —— 这就是「账号池走完一轮」
  // 疯狂触发、去重机制反复去重的根因（cycle 一晚上涨到 68 轮）。
  const start = readAccountCursor() % winTotal;
  const out = [];
  let lastIdx = start;
  // 在窗口上顺序找「还没进 used」的账号，凑够 want 个；找满一圈仍没有就停。
  for (let i = 0; i < winTotal && out.length < want; i += 1) {
    const idx = (start + i) % winTotal;
    const a = win[idx];
    if (a && !used.has(a.id) && !(activeIds && activeIds.has(String(a.id)))) {
      out.push(a);
      lastIdx = idx;
    }
  }
  if (!out.length) return [];  // 窗口里全是 used（这一窗口账号用尽），交给调用方停止
  // 游标单调推进到「最后一个取到的账号的下一位」。
  const next = (lastIdx + 1) % winTotal;
  const wrapped = lastIdx + 1 >= winTotal;
  writeAccountCursor(next);
  // 只有游标真正绕回窗口起点，才算「走完一轮」，才清去重记录。
  if (wrapped) bumpAccountCycle();
  return out;
}

export function warpAccountStats() {
  const all = rankedWarpAccounts();
  return {
    total: all.length,
    usable: all.filter((a) => a.rank === 0).length,
    untested: all.filter((a) => a.rank === 2).length,
    quota: all.filter((a) => a.rank === 4 || a.rank === 1).length,
    dead: all.filter((a) => a.rank === 5).length,
  };
}

/** 读自动攒号配置（分钟）。0 = 关闭。 */
export function readAutoReg() {
  try {
    const d = JSON.parse(fs.readFileSync(AUTO_PATH, 'utf8')) || {};
    const every = Number(d.everyMinutes);
    const cnt = Number(d.count);
    return {
      enabled: d.enabled !== false,          // 默认开；显式 false 才关
      everyMinutes: AUTO_OPTIONS.includes(every) ? every : 0,
      count: AUTO_COUNT_OPTIONS.includes(cnt) ? cnt : 2,
      lastRunAt: Number(d.lastRunAt) || 0,
      lastResult: String(d.lastResult || ''),
    };
  } catch {
    return { enabled: true, everyMinutes: 0, count: 2, lastRunAt: 0, lastResult: '' };
  }
}

export function writeAutoReg(patch = {}) {
  ensureDirs();
  const cur = readAutoReg();
  const next = { ...cur, ...patch };
  if (!AUTO_OPTIONS.includes(Number(next.everyMinutes))) next.everyMinutes = cur.everyMinutes || 0;
  if (!AUTO_COUNT_OPTIONS.includes(Number(next.count))) next.count = cur.count || 2;
  try { fs.writeFileSync(AUTO_PATH, JSON.stringify(next, null, 2)); } catch { /* ignore */ }
  return next;
}

/** 距离下次自动注册还有多久（毫秒）。没开启返回 -1。 */
export function autoRegCountdown(now = Date.now()) {
  const cfg = readAutoReg();
  if (cfg.enabled === false) return -1;
  if (!cfg.everyMinutes) return -1;
  const due = cfg.lastRunAt + cfg.everyMinutes * 60000;
  return Math.max(0, due - now);
}

export function warpAvailable() {
  try {
    fs.accessSync(BIN_PATH, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * WARP_BOOTSTRAP_V1：把 usque 二进制准备好（换设备只装插件也能用）。
 * 顺序：已有可执行的 → 直接从 GitHub 下 → 都没有就报一句人话。
 * 下回来的 zip 里通常就一个 `usque`，解到 WARP_DIR 再 chmod +x。
 */
/**
 * FIRST_RUN_V1（m15338）：新装用户打开面板看到的第一句话。
 * 干净环境（.warp 空、无账号）以前只显示「出口组件缺失（.warp/usque）」，
 * 用户不知道点哪里、也不知道点了会发生什么。这里直接给动作指引。
 */
export function firstRunHint() {
  try {
    const hasBin = warpAvailable();
    const accs = listWarpAccounts().length;
    const up = warpStatus().running.length;
    if (hasBin && accs > 0) return '';
    return '新装：点这一页最上面的「一键配置」——自己下组件、注册账号、起通道、试一句话';
  } catch { return ''; }
}

export async function ensureWarpBin(opts = {}) {
  ensureDirs();
  const log = typeof opts.onLog === 'function' ? opts.onLog : () => {};
  if (warpAvailable()) return { ok: true, already: true, bin: BIN_PATH };
  // SETUP_PROGRESS_V1（m15338）：下载和解压是最慢的两段，各报一次进度，
  // 面板上「正在一键配置 · 下载组件…」才不会一动不动。
  // 四个源并发抢，快的几百毫秒、慢的能到 40 秒；把预期写出来，别让人以为卡死。
  log({ kind: 'download', text: '下载组件…（约 5~60 秒，看网速）' });
  const urls = Array.isArray(opts.urls) && opts.urls.length ? opts.urls : USQUE_URLS;
  const lastErr = [];
  // DOWNLOAD_RACE_V1（m13376）：几个镜像并发下，谁先给出完整体积就用谁。
  // 实测 GitHub 原站有时只回 4708652 字节（截断），串行等它超时就白等 2 分钟；
  // 并发之后 gh-proxy.com 反而最快。
  // 注意：zip 本身只有 4.7MB（里面那个 usque 二进制解压后才是 12MB）。
  // 之前把阈值写成 10MB，导致四个源全被判「不完整」，白等 137 秒。
  const MIN_ZIP = 4000000;
  const racers = urls.map(async (url) => {
    const buf = await downloadBuffer(url, 90000);
    if (buf.length < MIN_ZIP) throw new Error(`只下到 ${buf.length} 字节（不完整）`);
    return { url, buf };
  });
  let winner = null;
  try {
    winner = await Promise.any(racers);
  } catch (e) {
    for (const err of (e && e.errors) || []) lastErr.push(String(err && err.message));
  }
  if (winner) {
    log({ kind: 'unzip', text: '解压组件…' });
    const tmpZip = path.join(WARP_DIR, '.usque-download.zip');
    const { url, buf } = winner;
    try {
      fs.writeFileSync(tmpZip, buf);
      // 解压：优先 unzip，没有就试 python3 的 zipfile（这台机两者都有）
      const outDir = path.join(WARP_DIR, '.usque-unzip');
      try { fs.rmSync(outDir, { recursive: true, force: true }); } catch { /* ignore */ }
      fs.mkdirSync(outDir, { recursive: true });
      const ext = await extractZip(tmpZip, outDir);
      if (!ext) throw new Error('解压失败');
      const found = findUsqueBinary(outDir);
      if (!found) throw new Error('压缩包里没有 usque');
      fs.copyFileSync(found, BIN_PATH);
      fs.chmodSync(BIN_PATH, 0o755);
      try { fs.rmSync(outDir, { recursive: true, force: true }); } catch { /* ignore */ }
      try { fs.unlinkSync(tmpZip); } catch { /* ignore */ }
      return { ok: true, url, bytes: fs.statSync(BIN_PATH).size };
    } catch (err) {
      lastErr.push(`${new URL(url).host}: ${err && err.message}`);
      try { fs.unlinkSync(tmpZip); } catch { /* ignore */ }
    }
  }
  return { ok: false, errors: lastErr };
}

/**
 * DOWNLOAD_HTTPS_V1（m15338）：不能用全局 fetch 下组件。
 *
 * 实测（同一秒、同一个 URL）：node 的 fetch(undici) 连 ghproxy.net / github.com
 * 一律 UND_ERR_CONNECT_TIMEOUT；换成 https.get + family:4 就是秒开
 * （github.com 1478ms、ghproxy.net 47.9s 但能下完）。
 * undici 在建连时会用 happy-eyeballs 同时试 v4/v6，本机的 v6 出口是死的，
 * 两条腿被一起拖死；https.get 只给 family:4 就没这个问题。
 */
function downloadBuffer(url, timeoutMs = 90000, hop = 0) {
  return new Promise((resolve, reject) => {
    if (hop > 5) { reject(new Error('重定向次数过多')); return; }
    let u;
    try { u = new URL(url); } catch (e) { reject(new Error('URL 无效')); return; }
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.get(u, {
      family: 4,
      timeout: timeoutMs,
      headers: { 'user-agent': 'curl/8.5.0', accept: '*/*' },
    }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        const next = res.headers.location.startsWith('http')
          ? res.headers.location
          : new URL(res.headers.location, u).href;
        downloadBuffer(next, timeoutMs, hop + 1).then(resolve, reject);
        return;
      }
      if (status !== 200) { res.resume(); reject(new Error(`HTTP ${status}`)); return; }
      const chunks = [];
      let total = 0;
      res.on('data', (c) => { chunks.push(c); total += c.length; });
      res.on('end', () => resolve(Buffer.concat(chunks, total)));
      res.on('error', (e) => reject(new Error(e && e.message ? e.message : '下载中断')));
    });
    req.on('timeout', () => { req.destroy(); reject(new Error(`${timeoutMs}ms 超时`)); });
    req.on('error', (e) => reject(new Error((e && (e.code || e.message)) || '连接失败')));
  });
}

async function extractZip(zipPath, outDir) {
  const { execFileSync } = await import('node:child_process');
  const tries = [
    ['unzip', ['-o', '-q', zipPath, '-d', outDir]],
    ['python3', ['-c', `import zipfile,sys;zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])`, zipPath, outDir]],
  ];
  for (const [bin, args] of tries) {
    try { execFileSync(bin, args, { timeout: 60000, stdio: 'ignore' }); return true; } catch { /* 换下一个 */ }
  }
  return false;
}

function findUsqueBinary(dir) {
  try {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      if (st.isDirectory()) { const inner = findUsqueBinary(full); if (inner) return inner; }
      else if (/^usque($|\.)/i.test(name) && st.size > 1000000) return full;
    }
  } catch { /* ignore */ }
  return '';
}

/**
 * WARP_BOOTSTRAP_V1：一键自配置 —— 换设备、只装插件时点一次就齐了。
 * 步骤：组件 → 账号（没有就注册）→ 起出口 → 验证真能出字。
 */
export async function bootstrapWarp(opts = {}) {
  const log = typeof opts.onLog === 'function' ? opts.onLog : () => {};
  const want = Math.max(1, Math.min(Number(opts.want) || 2, 8));
  const probeExit = opts.probeExit;
  const steps = [];

  log({ kind: 'step', step: 'bin', text: '准备 WARP 组件' });
  const bin = await ensureWarpBin({ onLog: log });
  steps.push({ step: 'bin', ...bin });
  if (!bin.ok) return { ok: false, steps, error: `下载组件失败：${(bin.errors || []).join(' / ') || '未知'}` };

  log({ kind: 'step', step: 'account', text: '准备账号' });
  let accs = listWarpAccounts();
  if (!accs.length) {
    let reg = null;
    let regErr = null;
    try { reg = await registerWarpAccount({ onLog: log, proxy: opts.regProxy }); } catch (e) { regErr = e; reg = null; }
    if (!reg || !reg.id) {
      return { ok: false, steps, error: (regErr && regErr.message) || '注册账号失败（网络不通）' };
    }
    accs = listWarpAccounts();
  }
  steps.push({ step: 'account', accounts: accs.length });

  log({ kind: 'step', step: 'exit', text: '起通道并验证' });
  // SETUP_REUSE_READY_V1（m15338）：面板的后台预热（warmStandby）可能已经备好了
  // 几条可用通道，一键配置却还要从零抽 —— 实测出现过「后台备好 3 条」的同时
  // 「一键配置重抽第 17 次」。先把现成的吃下来，不够再抽。
  let readyNow = [];
  try { readyNow = readyWarpProxies(); } catch { readyNow = []; }
  if (readyNow.length >= want) {
    const outs = readyNow.slice(0, want).map((proxy) => ({ proxy, reused: true }));
    steps.push({ step: 'exit', exits: outs.length, reused: outs.length });
    log({ kind: 'step', step: 'exit', text: `直接用了备好的 ${outs.length} 条通道` });
    return { ok: true, steps, exits: outs };
  }
  const rtB = readRuntime();
  // SETUP_BUDGET_V1（m15338）：一键配置给每条通道一个硬预算，到点带着现存结果返回，
  // 不让用户对着「正在重抽第 17 次」干等。平时（bridgeSend 的后台预热）不传预算，仍可无限重抽。
  const setupBudgetMs = Number(opts.budgetMs) > 0 ? Number(opts.budgetMs) : (Number(rtB.setupBudgetMs) || 45000);
  const deadline = Date.now() + setupBudgetMs;
  const farm = await farmWarpAccounts({
    want,
    maxTries: Math.max(want * 4, 8),
    lanes: Number(opts.lanes) > 0 ? Number(opts.lanes) : (Number(rtB.exitLanes) || 6),
    exitsPerAccount: Number(opts.exitsPerAccount) > 0 ? Number(opts.exitsPerAccount) : (Number(rtB.exitsPerAccount) || 1),
    // 同一个绝对时刻管三件事：不再开新账号、不再重抽、以及退出循环。
    deadlineAt: deadline,
    probeExit,
    onLog: log,
    signal: opts.signal,
    // 到点后不再抽新的，但手上已经抽通的照样收进来。
    shouldStop: () => Date.now() > deadline,
  });
  const merged_out = [...(farm.exits || [])];
  if (readyNow.length) {
    const have = new Set(merged_out.map((x) => String(x.proxy)));
    for (const px of readyNow) if (!have.has(px)) merged_out.push({ proxy: px, reused: true });
  }
  steps.push({ step: 'exit', exits: merged_out.length, tries: farm.tries, registered: farm.registered, reused: readyNow.length });
  if (!merged_out.length) {
    // FAIL_CLEANUP_V1：**失败路径必须把自己刚起的隧道收掉**。
    //
    // 实测（本机复跑一遍 bootstrapWarp）：
    //   ok=false, exits=0, 耗时 45 秒
    //   隧道 5 条 / A 批 0 / B 批 0   ← 5 条僵尸
    // farm 起了隧道，但一条都没探出 usable（额度问题），merged_out 为空，
    // 原来这里直接 return —— 那几条隧道既不登记进批次、也不关闭，
    // 就成了长期占着 /64 桶的僵尸。
    // 用户每点一次「一键配置」就多留一批，于是：隧道 40 条、批次 14 条、
    // 起通道越来越慢、重抽永远「仍撞桶」、点某条出口测出来全是 network。
    try {
      const n = await stopAllWarpExits();
      blog(`一键配置没抽到可用通道，已收掉本轮起的 ${n} 条隧道（不留僵尸）`);
    } catch { /* ignore */ }
    return { ok: false, steps, error: '试到时间到了也没抽到能出字的通道，等一会儿再点一次（额度按 IPv6 /64 分桶，换桶靠重抽）' };
  }
  // DUAL_BATCH_V1（m18155）：一键配置也是「起通道」，同样要备两批 ——
  // 抽到的这批登记成 A 批，再用剩下的时间备一批 B 批（换批时才有东西可切，
  // 不然第一次换批又要现场抽 15~30 秒）。
  const firstPorts = merged_out.slice(0, Math.max(want, 1)).map((x) => Number(String(x.proxy).split(':').pop())).filter(Boolean);
  if (firstPorts.length) {
    markBatch('active', firstPorts, {
      segs: firstPorts.map((p) => segOfPort(p)).filter(Boolean),
      accounts: merged_out.map((x) => String(x.account || '')).filter(Boolean),
    });
  }
  if (!readBatches().standby && Date.now() < deadline - 6000) {
    try {
      const dual = await dualBatchSetup({
        perBatch: Math.max(1, Math.min(want, 4)),
        deadlineAt: deadline,
        skipAccounts: merged_out.map((x) => String(x.account || '')).filter(Boolean),
        probeExit,
      });
      steps.push({ step: 'standby', exits: dual.standby.length });
    } catch { /* 备批失败不影响这次配置成功 */ }
  }
  return { ok: true, steps, exits: merged_out.slice(0, Math.max(want, 1)) };
}

/** 列出已注册的账号（只读关键字段，不泄露私钥）。 */
/**
 * ACC_LIST_CACHE_V1：账号池有 1.6 万个 .json，每次读+parse 要 ~445ms。
 * 面板 data() 每 5 秒调一次（还是同步的），等于把引擎主线程占掉一半 ——
 * 这就是「点每个按钮都无响应」的主因。按目录 mtime + 文件数缓存 15 秒，
 * 新增/删除账号会让 mtime 变，缓存自然失效。
 */
let ACCOUNTS_CACHE = { key: '', mtime: -1, at: 0, out: [] };
export function listWarpAccounts() {
  ensureDirs();
  let mtime = 0;
  try { mtime = fs.statSync(ACCOUNTS_DIR).mtimeMs; } catch { /* ignore */ }
  if (ACCOUNTS_CACHE.mtime === mtime && Date.now() - ACCOUNTS_CACHE.at < 15000) return ACCOUNTS_CACHE.out;
  let names = [];
  try { names = fs.readdirSync(ACCOUNTS_DIR).filter((f) => f.endsWith('.json')); } catch { return []; }
  const key = String(names.length) + ':' + mtime;
  // ACC_DEDUPE_V1：同一 device credential 会生成大量「-ep-...」端点副本。
  // 17k 个文件里其实只有约 480 个真实 UUID；以前一个文件算一个账号，
  // 同一凭证会被不同批次重复选中、开成多条出口并共享额度。这里按 id 去重，
  // 每个 UUID 只保留一份（优先有 token 的、规范命名的文件）。
  const byId = new Map();
  for (const f of names) {
    try {
      const c = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, f), 'utf8'));
      const id = String(c.id || f.replace(/\.json$/, '')).trim();
      if (!id) continue;
      const cand = {
        id,
        file: path.join(ACCOUNTS_DIR, f),
        ipv4: c.ipv4 || '',
        endpoint: c.endpoint_v4 || '',
        hasToken: !!c.access_token,
      };
      const prev = byId.get(id);
      if (!prev) { byId.set(id, cand); continue; }
      const canonical = `${id}.json`;
      const prevName = path.basename(prev.file);
      const candScore = (cand.hasToken ? 2 : 0) + (f === canonical ? 1 : 0);
      const prevScore = (prev.hasToken ? 2 : 0) + (prevName === canonical ? 1 : 0);
      if (candScore > prevScore || (candScore === prevScore && f.length < prevName.length)) {
        byId.set(id, cand);
      }
    } catch { /* 跳过坏文件 */ }
  }
  const out = [...byId.values()];
  ACCOUNTS_CACHE = { key, mtime, at: Date.now(), out };
  return out;
}

/**
 * 注册一个新 WARP 账号。返回 { id, file, endpoint }。
 * 同一公网 IP 反复注册会得到不同的 device id / 私钥，实测可并发出多条隧道。
 */
/** 注册节流：同一 IP 狂注册会被 CF 限流（实测连续注册会返回非 JSON 错误）。
 *  默认两次间隔 2.5 秒，失败按 4s/8s/16s 退避后重试，最多 3 次。 */
let lastRegisterAt = 0;
const REGISTER_MIN_GAP_MS = 2500;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function registerWarpAccount(opts = {}) {
  const attempts = Math.max(1, Math.min(Number(opts.retries) > 0 ? Number(opts.retries) : 3, 6));
  let lastErr = null;
  for (let i = 0; i < attempts; i += 1) {
    const wait = REGISTER_MIN_GAP_MS - (Date.now() - lastRegisterAt);
    if (wait > 0) await sleep(wait);
    lastRegisterAt = Date.now();
    try {
      return await registerOnce(opts);
    } catch (e) {
      lastErr = e;
      // WARP_REG_LIMITED 已经是「被限流」的结论，继续重试只会让封得更久。
      if (e && e.code === 'WARP_REG_LIMITED') throw e;
      const ratelimited = /invalid character|EOF|timeout|429|too many/i.test(String(e && e.message));
      if (i === attempts - 1 || !ratelimited) throw e;
      await sleep(4000 * 2 ** i);
    }
  }
  throw lastErr;
}

async function registerOnce(opts = {}) {
  if (!warpAvailable()) {
    throw Object.assign(new Error('WARP 出口组件缺失（.warp/usque）'), { code: 'NO_WARP_BIN' });
  }
  ensureDirs();
  const tmpDir = path.join(WARP_DIR, `.reg-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    // REG_VIA_PROXY_V1（m13399）：usque register 自己没有 --proxy 参数，
    // 但它用 Go 的 net/http，会读 HTTPS_PROXY/HTTP_PROXY 环境变量。
    // 实测：设了之后注册请求确实从代理出去（换个源 IP 再注册，避免 CF 按 IP 限流）。
    const env = { ...process.env };
    const proxy = String(opts.proxy || '').trim();
    if (proxy && /^(https?|socks5h?):\/\//i.test(proxy)) {
      // Go 的 x/net/http/httpproxy 支持 http/https/socks5 三种 scheme。
      env.HTTPS_PROXY = proxy;
      env.HTTP_PROXY = proxy;
      env.https_proxy = proxy;
      env.http_proxy = proxy;
      env.NO_PROXY = '';
      env.no_proxy = '';
    }
    const r = spawnSync(BIN_PATH, ['register', '--accept-tos'], {
      cwd: tmpDir,
      timeout: Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 60000,
      encoding: 'utf8',
      env,
    });
    const log = `${r.stdout || ''}${r.stderr || ''}`;
    // usque 注册失败时 exit code 有时还是 0，只能看输出。
    // 「failed to parse error response: invalid character」= CF 返回了非 JSON，
    // 实测是短时间注册太多被限流（此时再重试只会更糟，要退避）。
    if (/Failed to register/i.test(log)) {
      const limited = /failed to parse error response|invalid character/i.test(log);
      throw Object.assign(
        new Error(limited ? '注册被 Cloudflare 限流了（短时间注册太多次），过几分钟再试' : `注册失败：${log.trim().split('\n').slice(-1)[0] || '未知原因'}`),
        { code: limited ? 'WARP_REG_LIMITED' : 'WARP_REG_FAIL' },
      );
    }
    if (r.status !== 0) {
      throw Object.assign(new Error(`注册失败：${log.trim().split('\n').slice(-1)[0] || '未知原因'}`), { code: 'WARP_REG_FAIL' });
    }
    const src = path.join(tmpDir, 'config.json');
    if (!fs.existsSync(src)) {
      throw Object.assign(new Error('注册没生成 config.json'), { code: 'WARP_REG_FAIL' });
    }
    const cfg = JSON.parse(fs.readFileSync(src, 'utf8'));
    const id = String(cfg.id || crypto.randomUUID());
    const dest = path.join(ACCOUNTS_DIR, `${id}.json`);
    // 同名账号已存在就换个名字，免得覆盖一个可能还能用的旧账号。
    let finalDest = dest;
    if (fs.existsSync(finalDest)) {
      finalDest = path.join(ACCOUNTS_DIR, `${id}-${crypto.randomBytes(3).toString('hex')}.json`);
    }
    fs.copyFileSync(src, finalDest);
    return { id, file: finalDest, endpoint: cfg.endpoint_v4 || '', ipv4: cfg.ipv4 || '' };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/**
 * 端点记忆（ENDPOINT_MEMORY_V1）：记录「哪个端点给过哪个 /64」。
 * 同一个端点倾向于反复给同一个 /64，所以撞桶时可以避开它换一个没见过的。
 */
const ENDPOINT_SEG_PATH = path.join(WARP_DIR, '.endpoint-segs.json');
let _endpointCursor = 0;
let _endpointSegs = null;

function readEndpointSegs() {
  if (_endpointSegs) return _endpointSegs;
  try {
    _endpointSegs = JSON.parse(fs.readFileSync(ENDPOINT_SEG_PATH, 'utf8')) || {};
  } catch { _endpointSegs = {}; }
  return _endpointSegs;
}

/** 记下「这个端点这次给了什么 /64」（同端点会累积多个）。 */
export function markEndpointSeg(endpoint, seg64) {
  if (!endpoint || !seg64) return;
  const db = readEndpointSegs();
  const arr = Array.isArray(db[endpoint]) ? db[endpoint] : [];
  if (!arr.includes(seg64)) arr.push(seg64);
  db[endpoint] = arr.slice(-8); // 每个端点只记最近 8 个，别让文件无限长
  try { fs.writeFileSync(ENDPOINT_SEG_PATH, JSON.stringify(db)); } catch { /* ignore */ }
}

/**
 * 探一条代理当前拿到的是哪个 /64（IPV6_SEG64_V1 的运行时版本）。
 * 重抽循环用它来判断「新开的这条到底换了没换桶」。
 */
const _portSeg = new Map();

// SEG_PROBE_MULTI_V1（m18755）：/64 探测必须「只认 IPv6 的站点 + 多源兜底」。
//
// 踩到的坑：原来只探 https://api64.ipify.org。这个域名是「自动」，隧道里优先走 IPv4，
// 于是**返回的是 IPv4 地址**（实测 104.28.240.135），`t.includes(':')` 判断失败，
// segOfProxy 一律返回空串。后果连锁：
//   · 去重完全失效（谁跟谁都「不撞桶」）；
//   · 建批兜底复核认为「探不到就放行」，A 批 B 批随便撞；
//   · 重抽判不出「换了没换桶」，只能空转；
//   · 双缓冲去重日志永远是「共占 0 个 /64」。
// 现在按顺序试多个**纯 IPv6** 站点，任一返回含冒号的地址就算拿到。
const SEG_PROBE_URLS = [
  'https://v6.ident.me',
  'https://api6.ipify.org',
  'https://ipv6.icanhazip.com',
  'https://api64.ipify.org',      // 兜底：万一前面都不通，它至少可能给 IPv6
];

function createLimit(max) {
  const cap = Math.max(1, Number(max) || 1);
  let active = 0;
  const queue = [];
  const pump = () => {
    while (active < cap && queue.length) {
      const job = queue.shift();
      active += 1;
      Promise.resolve()
        .then(job.fn)
        .then(job.resolve, job.reject)
        .finally(() => {
          active -= 1;
          pump();
        });
    }
  };
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    pump();
  });
}

const SEG_PROBE_CONCURRENCY = 6;
const segProbeLimit = createLimit(SEG_PROBE_CONCURRENCY);

async function probeSegOnce(proxy, url, timeoutMs, signal) {
  const { bunFetch } = await import('./bun-tls.js');
  // SEG_PROBE_TIMEOUT_FIX：bunFetch 的参数名是 `timeout`（默认 30 秒），
  // 之前错写成 `timeoutMs` → 被忽略 → 每次探测 /64 都卡满 30 秒。
  // 换端点后隧道 MASQUE 建连慢，正好撞上这个 30 秒，起通道因此奇慢。
  const res = await bunFetch(url, { proxy, timeout: timeoutMs, signal });
  const t = String(await res.text() || '').trim();
  // 只接受「看起来是 IPv6」的结果：至少 4 段、全是十六进制。
  if (!t.includes(':') || !/^[0-9a-fA-F:]+$/.test(t)) return '';
  const parts = t.split(':').filter(Boolean);
  if (parts.length < 4) return '';
  return parts.slice(0, 4).join(':').toLowerCase();
}

// SEG_PROBE_RACE_V1（m18820）：**并行 race，不是串行试**。
// 串行版实测一次 4.4 秒（第一个源失败还要等超时才换下一个），而重抽循环里
// 每转一圈都要探一次 /64 —— 45 秒预算有 40 秒耗在探测上，就抽不出几条了。
// 现在几个源同时发，谁先给出合法 IPv6 就用谁，最慢也就一个超时。
async function segOfProxy(proxy, timeoutMs = 12000) {
  // SEG_PROBE_FAST_V1：perTry 下限从 3000 降到 1500。触发 MASQUE 懒建连时，
  // 快的出口 1~2 秒就通，慢的等 8 秒也未必通；把单源超时压短，失败的快速放弃、
  // 换下一轮，整体起通道更快。
  const perTry = Math.max(1500, Math.min(Number(timeoutMs) || 12000, 8000));
  const ctrl = new AbortController();
  try {
    const seg = await Promise.any(SEG_PROBE_URLS.map((url) => segProbeLimit(() => {
      if (ctrl.signal.aborted) return Promise.reject(new Error('aborted'));
      return probeSegOnce(proxy, url, perTry, ctrl.signal);
    }).then((v) => (v ? v : Promise.reject(new Error('empty'))))));
    if (seg) {
      const m = /:(\d+)$/.exec(String(proxy || ''));
      if (m) _portSeg.set(Number(m[1]), seg);
      return seg;
    }
  } catch { /* 全部失败 */ }
  finally { ctrl.abort(); }
  return '';
}

/** 某个端口上一次探到的 /64（没有就空串）。 */
function segOfPort(port) {
  return _portSeg.get(Number(port)) || '';
}

export { segOfProxy, segOfPort };

/**
 * RUNTIME_REDRAW_V1：运行期给**单条**出口换桶重抽。
 *
 * 背景（承接第一节的重抽锁设计）：重抽循环原本只在「起通道」流程里跑。
 * 一批出口起来那一刻全是 usable（所以收集成功），之后额度被真实消耗、
 * 逐条变成 quota —— 而那些已经不是「起通道」时刻了，没有任何机制再进重抽循环，
 * 于是面板上挂着一排 ✗ 不能用，永远不会自己恢复。
 *
 * 用户口径：「重抽在 10 个都能连上之前一直有效，去重帮它凑够 10 个」。
 * 所以运行期也要能抽：某条从 usable → quota 时，换账号重新起，直到抽到 usable
 * 或把 swapLimit 个账号试完为止（不无限烧账号池）。
 *
 * 与起通道重抽的差别：
 *   · 只处理一条，不碰批次结构、不改 batches.json；
 *   · 换账号（accountSwap）而不是原地关开 —— 端点由账号决定，原地开只会撞回同一批 /64；
 *   · 抽到了就写 exit-state（面板立刻变绿），抽不到保持原状不动。
 *
 * 返回 { ok, port, seg, tries, why }。
 */
export async function runtimeRedrawExit(opts = {}) {
  const port = Number(opts.port) || 0;
  if (!port) return { ok: false, port, seg: '', tries: 0, why: '没有端口' };
  const probeExit = typeof opts.probeExit === 'function' ? opts.probeExit : null;
  if (!probeExit) return { ok: false, port, seg: '', tries: 0, why: '没有探针' };
  // 锁住了就别抽（这一批已经全打通，quota 属于正常消耗）。
  const lock = redrawLockedFor(port);
  if (lock) return { ok: false, port, seg: '', tries: 0, why: '已锁：这一批全打通了' };

  const swapLimit = Math.max(1, Math.min(Number(opts.swapLimit) || 3, 6));
  const waitMs = Number(opts.waitMs) > 0 ? Number(opts.waitMs) : 12000;
  // 已被别的 /64 占用（含本批两批）——撞桶就跳下一个账号。
  const used = new Set((Array.isArray(opts.usedSegs) ? opts.usedSegs : []).map((x) => String(x).toLowerCase()).filter(Boolean));
  const skipAcc = new Set((Array.isArray(opts.skipAccounts) ? opts.skipAccounts : []).map(String));
  const baseAccId = String(opts.accountId || '');
  if (baseAccId) skipAcc.add(baseAccId);

  const proxy = `socks5://127.0.0.1:${port}`;
  let seg = '';
  let tries = 0;
  for (let i = 0; i < swapLimit; i += 1) {
    tries = i + 1;
    // 挑一个还没用过的账号（换账号 = 换端点分配 = 换 /64）。
    let acc = null;
    try {
      const pick = pickAccountsRoundRobin(1, { used: skipAcc });
      if (pick && pick.length) acc = pick[0];
    } catch { acc = null; }
    if (!acc) {
      // 池子空了：退回用原账号原地重开（总比不动好），仍走同一套探活。
      if (!opts.accountFile) return { ok: false, port, seg, tries, why: '账号池里没有可用账号' };
      acc = { id: opts.accountId || '', file: opts.accountFile };
    }
    skipAcc.add(String(acc.id || ''));
    try {
      // eslint-disable-next-line no-await-in-loop
      await stopWarpExit(port);
      // eslint-disable-next-line no-await-in-loop
      const again = await startWarpExit({ accountFile: acc.file, accountId: acc.id, port, waitMs });
      if (!again || !again.ready) continue;
      // eslint-disable-next-line no-await-in-loop
      seg = String((await segOfProxy(again.proxy, 10000)) || '').toLowerCase();
      if (seg && used.has(seg)) {
        blog(`运行期重抽：${port} 换到 ${acc.id.slice(0, 8)} 仍撞桶 ${seg}，再换`);
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      let res = null;
      try { res = await probeExit(again.proxy); } catch (e) { res = { kind: 'network', detail: String(e && e.message || e) }; }
      const kind = String(res && res.kind || 'network');
      try {
        markExitState(port, { kind, ms: (res && res.ms) || 0, resetInMs: (res && res.resetInMs) || 0 });
      } catch { /* ignore */ }
      if (kind === 'usable') {
        blog(`运行期重抽成功：${port} 换账号 ${acc.id.slice(0, 8)}，/64=${seg || '?'}`);
        return { ok: true, port, seg, tries, why: '', accountId: acc.id, proxy };
      }
      // 抽到 quota / network 就记下结论，继续换下一个账号。
    } catch { /* 起不来就下一个 */ }
  }
  return { ok: false, port, seg, tries, why: `${swapLimit} 个账号都抽到额度用完/连不上` };
}


/** 优先挑「没给过 avoid 里那些 /64」的端点。 */
function pickEndpoint(n, avoid) {
  const all = WARP_ENDPOINTS;
  if (!avoid || !avoid.length) return all[n % all.length];
  const db = readEndpointSegs();
  const bad = new Set();
  for (const seg of avoid) for (const ep of Object.keys(db)) if ((db[ep] || []).includes(seg)) bad.add(ep);
  const fresh = all.filter((ep) => !bad.has(ep));
  const pool = fresh.length ? fresh : all;
  return pool[n % pool.length];
}

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

/**
 * STANDBY_NO_CLASH_V1（m14451 实测踩到）：
 * 后台预热必须用**有别于在用出口**的端口，否则会把正在服务的那条顶掉
 * —— 双缓冲就成了自伤。
 *
 * 原来 farmWarpAccounts 里 myBase 从 0 开始算，后台一预热就落在
 * portStart+0，正好撞上已经在跑的 28100。
 * 现在统一走这个分配器：跳过 RUNNING 里已有的、以及系统里真被占的端口。
 */
async function allocPorts(n) {
  const rt = readRuntime();
  const start = Number(rt.exitPortStart) > 0 ? Number(rt.exitPortStart) : PORT_BASE;
  const out = [];
  let p = start;
  const limit = start + 3000;
  while (out.length < n && p < limit) {
    if (!RUNNING.has(p)) {
      // eslint-disable-next-line no-await-in-loop
      const free = await portFree(p);
      if (free) { out.push(p); p += 1; continue; }
    }
    p += 1;
  }
  return out;
}

/**
 * PORT_POOL_EXPAND_V1（m14111）：端口池从 80 扩到「够用为止」。
 *
 * 原来只扫 PORT_BASE+0..79 这 80 个位置 —— 那是代码自设的上限，
 * 不是系统限制。实测本机在 27500~27799 连扫 180 个全可用，
 * 30 条 usque 隧道并发起也是 30/30 成功（36 进程 410MB）。
 *
 * 现在从 .runtime.json 的 exitPortStart 起扫 maxExits+120 个位置，
 * 一个账号配多条隧道也不会撞端口。
 */
async function pickPort() {
  const rt = readRuntime();
  const start = Number(rt.exitPortStart) > 0 ? Number(rt.exitPortStart) : PORT_BASE;
  const want = Math.max(Number(rt.maxExits) || 80, 80);
  const span = Math.min(want + 120, 3000);
  for (let i = 0; i < span; i += 1) {
    const port = start + i;
    if (RUNNING.has(port)) continue;
    // eslint-disable-next-line no-await-in-loop
    if (await portFree(port)) return port;
  }
  // 全被占时退到一个随机高位端口，别直接失败。
  for (let k = 0; k < 20; k += 1) {
    const port = 40000 + Math.floor(Math.random() * 8000);
    // eslint-disable-next-line no-await-in-loop
    if (!RUNNING.has(port) && (await portFree(port))) return port;
  }
  return start + Math.floor(Math.random() * 800);
}

function waitPort(port, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = () => {
      if (Date.now() > deadline) { resolve(false); return; }
      const sock = net.connect({ host: '127.0.0.1', port });
      sock.setTimeout(800);
      sock.once('connect', () => { sock.destroy(); resolve(true); });
      const bad = () => { try { sock.destroy(); } catch { /* ignore */ } setTimeout(tick, 350); };
      sock.once('error', bad);
      sock.once('timeout', bad);
    };
    tick();
  });
}

/**
 * 起一条出口。
 * opts: { port, endpoint, accountFile, accountId, waitMs }
 * 指定 accountFile 就用那个账号；不指定就用账号目录里的第一个。
 */
export async function startWarpExit(opts = {}) {
  if (!warpAvailable()) {
    throw Object.assign(new Error('WARP 出口组件缺失（.warp/usque）'), { code: 'NO_WARP_BIN' });
  }
  ensureDirs();
  let accountFile = String(opts.accountFile || '').trim();
  let accountId = String(opts.accountId || '').trim();
  if (!accountFile) {
    // 按额度状态挑：能用的优先，没测过的次之，用完的排最后（ACCCOUNT_PICK_V1）。
    const accs = rankedWarpAccounts();
    if (!accs.length) {
      throw Object.assign(new Error('还没有 WARP 账号，先注册一个'), { code: 'NO_WARP_ACCOUNT' });
    }
    const pick = (accountId && accs.find((a) => a.id === accountId)) || accs[0];
    accountFile = pick.file;
    accountId = pick.id;
  }
  const port = Number(opts.port) > 0 ? Number(opts.port) : await pickPort();
  // ENDPOINT_ROTATE_V1：换端点换 /64 桶（实测：--http2 读 endpoint_h2_v4，
  // 配合 --insecure 禁用证书 pinning 后，改这个字段就能换到不同的 /64）。
  // 之前 ENDPOINT_CURSOR_V1 那套 pickEndpoint 的结果被 void 丢弃，端点永远
  // 是账号注册时 CF 固定的 162.159.198.2 —— 232 个账号全挤一个端点、只能抽到
  // 约 8 个 quota 桶。现在指定 endpoint 就落地：写进临时账号副本。
  const endpoint = String(opts.endpoint || '').trim();
  // MASQUE_H2_PORTS_V1：连接端口可轮换（443 默认，还有 500/1701/4500/4443/8443/8095）。
  const connectPort = Number(opts.connectPort) > 0 ? Number(opts.connectPort) : 443;
  let effectiveAccountFile = accountFile;
  let effectiveEndpoint = '';
  if (endpoint) {
    try {
      const srcCfg = JSON.parse(fs.readFileSync(accountFile, 'utf8'));
      // 按地址族决定写哪个字段：IPv6 端点写 endpoint_h2_v6 / endpoint_v6，
      // IPv4 端点写 endpoint_h2_v4 / endpoint_v4（http2 模式读 *_h2_* 字段）。
      const isV6 = endpoint.includes(':');
      const origH2 = String(isV6 ? (srcCfg.endpoint_h2_v6 || srcCfg.endpoint_v6 || '') : (srcCfg.endpoint_h2_v4 || srcCfg.endpoint_v4 || ''));
      if (origH2 !== endpoint) {
        // 复制账号，改写对应族的 h2 字段 + 主字段保持一致。
        if (isV6) {
          srcCfg.endpoint_h2_v6 = endpoint;
          srcCfg.endpoint_v6 = endpoint;
        } else {
          srcCfg.endpoint_h2_v4 = endpoint;
          srcCfg.endpoint_v4 = endpoint;
        }
        const tmpName = `${path.basename(accountFile, '.json')}-ep-${endpoint.replace(/[.:]/g, '_')}.json`;
        // ACCOUNT_COPY_PERSIST_V1：端点副本必须写进 accounts/（持久），
        // 不能再写 .tmp-accounts —— 起通道前会清那个目录，清掉之后正在跑的隧道
        // 一重连就报 `Config file not found`，然后永久死掉（实测 20 条全灭）。
        const tmpFile = path.join(ACCOUNTS_DIR, tmpName);
        fs.mkdirSync(path.dirname(tmpFile), { recursive: true });
        fs.writeFileSync(tmpFile, JSON.stringify(srcCfg));
        effectiveAccountFile = tmpFile;
      }
      effectiveEndpoint = endpoint;
    } catch { /* 账号文件读不动就退回原文件 */ }
  }
  const logFile = path.join(WARP_DIR, `usque-${port}.log`);
  // 端点地址族决定是否加 -6（--ipv6，用 IPv6 建 MASQUE 连接）。
  const endpointIsV6 = endpoint.includes(':');
  const baseArgs = [
    'socks',
    '-c', effectiveAccountFile,
    '-b', '127.0.0.1',
    '-p', String(port),
    '--http2',
    '--insecure',
    ...(endpointIsV6 ? ['-6'] : []),
    '-P', String(connectPort),
  ];
  // proot 里必须 detach 起，否则子进程随 node 退出被回收。
  // ENDPOINT_RETRY_V1（对齐 warpscout masqueDefaultAttempts=3）：同一「端点×端口」
  // 单次失败不代表不可用（实测同一端点时好时坏），起隧道失败最多重试 3 次。
  // SNI_ROTATE_V1：每次 spawn 都换一个 SNI，重试时也换 —— 绕过 DPI 对官方 SNI 的识别。
  const spawnExit = () => {
    const args = [...baseArgs, '-s', nextWarpSNI()];
    const cmd = `exec ${JSON.stringify(BIN_PATH)} ${args.map((a) => JSON.stringify(a)).join(' ')} > ${JSON.stringify(logFile)} 2>&1`;
    const child = spawn('/bin/sh', ['-c', cmd], { cwd: WARP_DIR, detached: true, stdio: 'ignore' });
    child.unref();
    return child;
  };
  let child = spawnExit();
  let ok = await waitPort(port, Number(opts.waitMs) > 0 ? Number(opts.waitMs) : 14000);
  let retry = 0;
  // RETRIES_ZERO_FIX：`Number(0) || 3` 会把「明确要求 0 次重试」变成 3 次，
  // 一条坏隧道因此白等 8s×4=32s，把整批拖到 39s。这里改用 null 判断。
  const retriesRaw = opts.retries == null ? 3 : Number(opts.retries);
  const maxRetry = Math.max(0, Math.min(Number.isFinite(retriesRaw) ? retriesRaw : 3, 5));
  while (!ok && retry < maxRetry) {
    retry += 1;
    await stopWarpExit(port).catch(()=>{});
    child = spawnExit();
    ok = await waitPort(port, Number(opts.waitMs) > 0 ? Number(opts.waitMs) : 14000);
  }
  // ENDPOINT_FALLBACK_V1 已移除：它把「换端点失败」降级回账号里 CF 写死的
  // 162.159.198.2 —— 所有账号共用同一个默认端点，一旦它被墙，一轮 8 条重抽全落到
  // 它身上、整轮全灭（17:32:48 那轮就是这样死的）。现在起不来就如实返回失败，
  // 由调用方换一个新端点重抽。
  // ACC_STATE_V2：起隧道失败是端点/网络的问题，不代表账号坏了 —— 以前这里直接写
  // kind:'network'，一次启动（66 次尝试）就把 66 个账号判死，账号池很快显示「0 个
  // 还能用」。现在只记一次失败时间戳，账号的 kind 由探活结果决定。
  if (!ok) markAccountState(accountId, { lastStartFailAt: Date.now() });
  const rec = {
    pid: child.pid,
    port,
    proxy: `socks5://127.0.0.1:${port}`,
    endpoint: effectiveEndpoint,
    accountId: accountId || path.basename(accountFile, '.json'),
    startedAt: Date.now(),
    logFile,
  };
  RUNNING.set(port, rec);
  saveExits();
  return { ...rec, ready: ok, note: ok ? '' : '端口没起来，看日志' };
}

/** 等端口真正不再被占用（最多 maxMs）。 */
function waitPortFree(port, maxMs = 6000) {
  const deadline = Date.now() + maxMs;
  return new Promise((resolve) => {
    const tick = () => {
      const sock = net.connect({ host: '127.0.0.1', port });
      sock.setTimeout(500);
      sock.once('connect', () => {
        // 还连得上 = 旧进程没死透
        try { sock.destroy(); } catch { /* ignore */ }
        if (Date.now() > deadline) { resolve(false); return; }
        setTimeout(tick, 200);
      });
      const free = () => {
        try { sock.destroy(); } catch { /* ignore */ }
        resolve(true);
      };
      sock.once('error', free);
      sock.once('timeout', free);
    };
    tick();
  });
}

/**
 * 关掉一条出口。
 *
 * PORT_RELEASE_V1（m14315 实测踩到）：原来 SIGKILL 后立刻返回，
 * 重抽循环马上在同一个端口起新进程 —— 但旧进程还没释放端口，
 * 新进程 bind 失败直接退出，waitPort 却连上了**旧进程**，
 * 于是拿到的是旧 /64，看起来「重抽 60 次都是同一个桶」。
 *
 * 改成 async：等到进程真的没了、端口真的空出来才返回。
 */
export async function stopWarpExit(port, opts = {}) {
  const key = Number(port);
  const rec = RUNNING.get(key);
  if (!rec) return false;
  // static exit: external ssh forward, just unregister
  if (rec.static) {
    removeStaticExit(key);
    try {
      const all = readExitState();
      if (all[String(key)]) { delete all[String(key)]; writeExitState(all); }
    } catch { /* ignore */ }
    if (opts.keepLock !== true) { try { unlockRedrawPort(key); } catch { /* ignore */ } }
    return true;
  }
  try { process.kill(rec.pid, 'SIGKILL'); } catch { /* ignore */ }
  await waitPortFree(key, 6000);
  // 兜底：端口上还有别的 usque 在听就一起清掉（否则新进程永远起不来）
  if (portListening(key)) {
    const other = findPidByPort(key);
    if (other) { try { process.kill(other, 'SIGKILL'); } catch { /* ignore */ } await waitPortFree(key, 3000); }
  }
  try { fs.unlinkSync(rec.logFile); } catch { /* ignore */ }
  RUNNING.delete(key);
  // EXIT_STATE_V1：出口没了，它的状态一并清掉，别让「备好的一批」里留幽灵。
  try { const all = readExitState(); if (all[String(key)]) { delete all[String(key)]; writeExitState(all); } } catch { /* ignore */ }
  // REDRAW_LOCK_V1：这条端口没了，是否从重抽锁里摘掉，由调用方决定。
  // 默认 keepLock=true（保留锁）：重抽/换账号/起通道中间态关隧道，端口还在
  // 同一批里，锁不该被拆 —— 否则每次换账号重抽就拆一个锁端口，锁被逐步拆光、
  // 锁文件被删（这就是日志里「上锁后又失效、疯狂运行期重抽」的根因）。
  // 只有「换批下台 / 清空」这种端口真正退役的场景才传 keepLock:false 拆锁。
  if (opts.keepLock !== true) {
    try { unlockRedrawPort(key); } catch { /* ignore */ }
  }
  saveExits();
  return true;
}

/**
 * 清理 `.warp/exits.json` 里的死记录（REAP_DEAD_RECORDS_V1，m15797）。
 *
 * 只做记账清理，**不杀活进程**：usque 是 detached 起的，DSH 重启后它们
 * 本来还该活着 —— `loadExits()` 会用 `findPidByPort()` 把 PID 找回来接管。
 * 所以这里只删「PID 死了、端口也没人听」的残留，否则面板会算出
 * 「5 条通道 · 8 个额度桶」这种桶比通道多的荒谬数字（EXIT_IP_PRUNE 治的是另一半）。
 */
export function reapWarpOrphans() {
  if (!RUNNING.size) loadExits();
  let n = 0;
  const live = scanUsquePorts();
  for (const port of [...RUNNING.keys()]) {
    const rec = RUNNING.get(port);
    if (rec && rec.static) continue; // static exit kept even if port is briefly down
    const alive = rec && ((rec.pid && alivePid(rec.pid)) || live.has(port));
    if (!alive) { RUNNING.delete(port); n += 1; }
  }
  if (n) saveExits();
  return n;
}

export async function stopAllWarpExits() {
  if (!RUNNING.size) loadExits();
  let n = 0;
  // 全部停止 = 整体清空，锁也一起拆（这批全部退役）。
  for (const port of [...RUNNING.keys()]) {
    const rec = RUNNING.get(port);
    if (rec && rec.static) continue; // static exits are not ours to stop
    // eslint-disable-next-line no-await-in-loop
    if (await stopWarpExit(port, { keepLock: false })) n += 1;
  }
  return n;
}

export function warpStatus() {
  if (!RUNNING.size) loadExits();
  // ALIVE_TRUTH_V1：判定「隧道是否活着」只信一个可靠事实 —— 端口上现在有没有
  // usque 在听（findPidByPort 扫 /proc 里 argv 带 -p <port> 的真实进程）。
  //
  // 原来的 `!r.pid || alivePid(r.pid) || portListening(r.port)` 三判据在 proot
  // 里不稳定：
  //   · r.pid 是 exits.json 里的旧记录，进程死了它还在 → alivePid 假；
  //   · 但三判据是「任一为真」，残留 pid 记录 + 恰好 pid 被复用，就会把
  //     死隧道判成活的；
  //   · 反过来端口短暂 TIME_WAIT / 重抽窗口，又会把活隧道判成死。
  // 于是同一时刻 warpStatus().running 一会儿 27 条、一会儿 48 条、一会儿空，
  // 上层 lockRedraw/补批/池子对齐全被带偏 —— 日志里 48→0 清空就是这么来的。
  //
  // 收敛成单一判据：只看「现在端口上有没有真实 usque 进程在听」。
  // 没有就当场从 RUNNING 里剔除，不残留、不误判。
  // static exits injected before reading status
  syncStaticExits();
  refreshStaticLiveness(readStaticExits());
  const running = [];
  const live = scanUsquePorts();
  if (adoptLiveUsquePorts(live)) {
    try { saveExits(); } catch { /* ignore */ }
  }
  let removedDead = false;
  for (const [port, r] of RUNNING) {
    if (r && r.static) {
      if (staticExitAlive(Number(port))) running.push({ ...r });
      continue;
    }
    if (live.has(Number(port))) {
      running.push({ ...r });
    } else {
      RUNNING.delete(port);
      removedDead = true;
    }
  }
  const dynRunning = running.filter((r) => !r.static).length;
  const dynKnown = [...RUNNING.values()].filter((r) => !r.static).length;
  if (removedDead || dynRunning !== dynKnown) saveExits();
  const accounts = listWarpAccounts();
  return {
    available: warpAvailable(),
    enrolled: accounts.length > 0,
    accounts: accounts.length,
    accountStats: warpAccountStats(),
    running,
    proxies: running.map((r) => r.proxy),
  };
}

/** 每条在跑出口的出口 IP（用户要判断「registr 出来的是不是同一段」）。 */
export async function probeExitIps(opts = {}) {
  // 注意：running 里的记录没有 ready 字段（那是 startWarpExit 的临时返回值），
  // 只用 proxy 判断，否则会把所有出口都过滤掉。
  const list = warpStatus().running.filter((x) => x.proxy);
  const { bunFetch } = await import('./bun-tls.js');
  const out = [];
  await Promise.all(list.map(async (x) => {
    const t0 = Date.now();
    let ip = '';
    let ip6 = '';
    let seg64 = '';
    try {
      const res = await bunFetch('https://api64.ipify.org', {
        proxy: x.proxy,
        timeout: Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 10000,
      });
      const body = await res.text();
      const t = String(body || '').trim();
      if (t.includes(':')) {
        // IPV6_SEG64_V1（m14213）：额度按 IPv6 /64 计，所以真正要看的是 /64，
        // 不是完整地址（同一个 /64 内的不同地址共用一个额度桶）。
        seg64 = t.split(':').slice(0, 4).join(':');
        ip6 = t;
      } else { ip = t; }
    } catch { /* ignore */ }
    // 顺手补一条 IPv4（WARP 的 IPv4 是 NAT 共享的，所有隧道都一样，仅作参考）。
    if (!ip) {
      try {
        const r4 = await bunFetch('https://api.ipify.org?format=json', { proxy: x.proxy, timeout: 8000 });
        const b4 = await r4.text();
        try { ip = JSON.parse(b4).ip || ''; } catch { ip = String(b4 || '').trim(); }
      } catch { /* ignore */ }
    }
    // ENDPOINT_MEMORY_V1：把「这个端点给了哪个 /64」记下来，
    // 下次起隧道就能避开那些容易撞桶的端点。
    if (seg64 && x.endpoint) markEndpointSeg(x.endpoint, seg64);
    out.push({ port: x.port, proxy: x.proxy, endpoint: x.endpoint || '', ip, ip6, seg64, ms: Date.now() - t0 });
  }));
  return out.sort((a, b) => a.port - b.port);
}

/**
 * 换新账号：注册一个全新账号 → 起一条出口 → 关掉旧出口。
 * 返回 { account, exit, stopped }。
 */
export async function rotateWarpAccount(opts = {}) {
  const account = await registerWarpAccount(opts);
  const stopped = opts.keepOld ? 0 : await stopAllWarpExits();
  const exit = await startWarpExit({
    accountFile: account.file,
    accountId: account.id,
    waitMs: Number(opts.waitMs) > 0 ? Number(opts.waitMs) : 14000,
  });
  if (!exit.ready) {
    await stopWarpExit(exit.port);
    throw Object.assign(new Error('出口没起来，看 .warp/usque-*.log'), { code: 'WARP_EXIT_FAIL' });
  }
  return { account, exit, stopped };
}

/**
 * WARP_FARM_V1 —— 批量攒「能用的账号」。
 *
 * 额度挂在 WARP 设备凭证上（同一出口 IP 下实测 4/9 个新账号可用），
 * 所以「多额度池」= 「多攒能用的账号」。流程：
 *
 *   循环：
 *     1. 挑一个还没测过 / 已过重置点的账号起出口
 *     2. 用 probeExit() 真发一句话（不是探首页，首页不耗额度永远 200）
 *     3. 能用 → 留着这条出口，不再停；用完 → 停掉、记 quota
 *     4. 账号不够 → 注册新账号（带节流与退避）
 *   直到攒够 want 个能用的，或试满 maxTries 次。
 *
 * probeExit(proxy) 由调用方注入（用 bridge-provider 的 probeProxy），
 * 这样本模块不依赖上层，也方便单测。
 */
let _lastUsedSegs = new Set();
let _segCycle = 0;

// —— SEG_USED_DISK_V1（m14679）：一轮内用过的 /64 落盘 ——
// 面板/后台预热是不同时刻调 farmWarpAccounts 的，光靠内存里的 Set 传不下去，
// 所以按轮次存到 .warp/seg-used.json，轮次变了自动作废。
const SEG_USED_PATH = path.join(WARP_DIR, 'seg-used.json');

function readSegUsed() {
  try {
    const o = JSON.parse(fs.readFileSync(SEG_USED_PATH, 'utf8'));
    return { cycle: Math.max(0, Number(o.cycle) || 0), segs: Array.isArray(o.segs) ? o.segs.filter(Boolean) : [] };
  } catch { return { cycle: -1, segs: [] }; }
}

function writeSegUsed(cycle, segs) {
  try {
    fs.mkdirSync(WARP_DIR, { recursive: true });
    fs.writeFileSync(SEG_USED_PATH, JSON.stringify({ cycle, segs: [...segs], at: Date.now() }));
  } catch { /* ignore */ }
}

/**
 * SEG64_IMPORT_V1（m18448）：用户导入「出口 IP 的格式」（IPv6 /64）时，把这些段
 * 登记进本轮的去重记录 —— 它们代表「这些额度桶已经有主了」，
 * 重抽时撞上就直接换一个，不会又把同一个桶抽回来。
 * 返回真正新增的个数。
 */
export function noteImportedSegs(list) {
  const arr = Array.isArray(list) ? list : [];
  if (!arr.length) return 0;
  const cycle = readAccountCycle();
  const disk = readSegUsed();
  const set = disk.cycle === cycle ? new Set(disk.segs || []) : new Set();
  let n = 0;
  for (const raw of arr) {
    const seg = String(raw || '').trim().toLowerCase();
    if (!seg || set.has(seg)) continue;
    set.add(seg);
    n += 1;
  }
  if (n) {
    writeSegUsed(cycle, set);
    // 正在跑的那次 farmWarpAccounts 用的是内存里那个 Set，也一起补上。
    if (_segCycle === cycle) for (const seg of arr) { const t = String(seg || '').toLowerCase(); if (t) _lastUsedSegs.add(t); }
  }
  return n;
}

export async function farmWarpAccounts(opts = {}) {
  const want = Math.max(1, Math.min(Number(opts.want) > 0 ? Number(opts.want) : 3, 20));
  const maxTries = Math.max(want, Math.min(Number(opts.maxTries) > 0 ? Number(opts.maxTries) : want * 4, 120));
  const probeExit = typeof opts.probeExit === 'function' ? opts.probeExit : null;
  if (!probeExit) throw Object.assign(new Error('farmWarpAccounts 需要 probeExit 回调'), { code: 'NO_PROBE' });

  // WARP_FARM_PARALLEL_V1（m13220）——
  // 原来是一次试一个账号：起出口 13 秒 + 探活 6 秒，试到第 5 个能用的就是 57 秒，
  // 「一键配置」等到用户以为卡死。实际上这些账号互不相干，完全可以并排跑。
  // 现在按批并发（默认 4 路），每批里谁先能用就算数，够了就把剩下的停掉。
  const found = [];
  let farmEpCursor = Math.max(0, Number(opts._rotCursor) || 0);
  const nextFarmEndpoint = (avoid) => pickEndpoint(farmEpCursor++, avoid);
  // BATCH_DEDUPE_V1（m18203）：一批 = 一个账号。上层要「第二批换别的号」时，
  // 把上一批用过的账号塞进来，这里直接当已用过 —— 否则两批可能抽到同一个号，
  // 而同一个号在同一个 /64 上就是同一个额度桶，两批等于一批。
  const usedAccounts = new Set(
    (Array.isArray(opts.skipAccounts) ? opts.skipAccounts : []).map((x) => String(x || '')).filter(Boolean),
  ); // 同一账号不能同时开两条隧道，试过的也不再挑
  let tried = 0;
  let registered = 0;
  const rtFarm = readRuntime();
  const wantExitsPerAccount = Math.max(1, Math.min(Number(opts.exitsPerAccount) > 0 ? Number(opts.exitsPerAccount) : (Number(rtFarm.exitsPerAccount) || 1), 5));
  opts.exitsPerAccount = wantExitsPerAccount;
  // 并发按「账号数」算，但每条账号内部还要起 exitsPerAccount 条隧道，别把进程数乘爆。
  const laneCount = Math.max(1, Math.min(Number(opts.lanes) > 0 ? Number(opts.lanes) : (Number(rtFarm.exitLanes) || 6), 20));
  const maxExitsCap = Math.max(10, Number(rtFarm.maxExits) || 80);
  // SETUP_BUDGET_V1（m15338）：调用方给了预算就照办 —— 到点不再开新账号、
  // 也不再重抽，手上抽通的照样收。不给（平时后台预热）就照旧无限跑。
  const shouldStop = typeof opts.shouldStop === 'function' ? opts.shouldStop : () => false;
  // BUDGET_BUGFIX_V1（m17200）：botgetOver 原来只看 opts.shouldStop，**完全没看
  // deadlineAt** —— 于是「传了 deadlineAt 就会到点收工」这件事从来没发生过：
  // 实测 25 秒预算跑了 72.7 秒，while 循环一直在开新账号批次。
  // deadlineAt 只被用来做重抽的 redrawDeadline，批次层根本没停。
  // 现在两者都算：外部显式 shouldStop 优先，其次看绝对截止时刻。
  const _deadlineAt = Number(opts.deadlineAt) > 0 ? Number(opts.deadlineAt) : 0;
  const budgetOver = () => {
    try { if (shouldStop()) return true; } catch { /* ignore */ }
    return _deadlineAt > 0 && Date.now() > _deadlineAt;
  };
  // SETUP_DEADLINE_ABS_V1（m15338）：预算必须是「同一个绝对时刻」，不是「每条隧道各给
  // 15 秒」。原来 redrawBudgetMs 是相对值、且每条隧道在自己开始重抽时才起算，
  // 于是三条并发隧道各抽各的，总耗时远超预算（实测 15 秒预算跑了 36 秒）。
  const deadlineAt = Number(opts.deadlineAt) > 0 ? Number(opts.deadlineAt) : 0;

  // SEG_DEDUPE_V1：跨账号共享「一轮内已用掉的 /64」。
  // opts._usedSegs 传进来就复用（同一轮多批接着去重），否则从磁盘读上一轮留下的。
  // CYCLE_SCOPE_V1（m14679）：集合按 cycle 隔离 —— 轮次变了就清空重来。
  const curCycle = readAccountCycle();
  let usedSegs;
  if (opts._usedSegs instanceof Set) {
    usedSegs = opts._usedSegs;
  } else {
    const disk = readSegUsed();
    usedSegs = disk.cycle === curCycle ? new Set(disk.segs || []) : new Set();
  }
  _lastUsedSegs = usedSegs;
  _segCycle = curCycle;

  // 一个账号可以开多条隧道（EXITS_PER_ACCOUNT_V1，m14077）。
  //
  // 为什么值得多开：额度实际按隧道拿到的 **IPv6 /64** 计。
  // 实测同一个账号开 8 条隧道 → 7 个不同 /64，其中 3 条可用；
  // 而同一个 /64 上的多条隧道结论必然一致（都 quota 或都 usable）。
  // 也就是说每条隧道都是一次独立的「额度抽签」，命中率约 37%。
  // 开 N 条 → 至少中一条的概率 = 1-(1-0.37)^N（2 条 60%、3 条 75%、4 条 84%）。
  //
  // 返回这个账号名下所有能用的出口（可能 0~N 条）。
  const runAccount = async (acc) => {
    usedAccounts.add(acc.id);
    tried += 1;
    // BUDGET_IN_LOOP_V1：预算已经过了就别再起隧道（起一次就是端口等待 + 隧道 + 探活）。
    if (budgetOver()) return [];
    // ACC_ROTATE_V1：记住这一次上场的时间，下一批就轮到别人。
    markAccountState(acc.id, { usedAt: Date.now() });
    const lanes = Math.max(1, Math.min(Number(opts.exitsPerAccount) > 0 ? Number(opts.exitsPerAccount) : 1, 5));
    // BUDGET_WAITPORT_V1（m17200）：等端口的时间不能长过剩余预算 —— 默认 9 秒，
    // 预算只剩 3 秒时再等 9 秒就是净超时。
    const waitMs0 = Number(opts.waitMs) > 0 ? Number(opts.waitMs) : 9000;
    const leftForBoot = _deadlineAt > 0 ? _deadlineAt - Date.now() : Number.POSITIVE_INFINITY;
    const waitMs = Math.max(1500, Math.min(waitMs0, leftForBoot));

    // STANDBY_NO_CLASH_V1：端口由分配器给，跳过 RUNNING 里已有的 ——
    // 后台预热不能把正在用的那条顶掉。
    // eslint-disable-next-line no-await-in-loop
    const myPorts = await allocPorts(lanes);

    // 先把这个账号的 N 条隧道一起起起来（并发，别串行等）。
    const boots = [];
    for (let k = 0; k < lanes; k += 1) {
      boots.push(
        startWarpExit({
          accountFile: acc.file,
          accountId: acc.id,
          port: myPorts[k],
          // ENDPOINT_MEMORY_V1：避开本轮已抽到过的 /64 对应的端点，少撞桶。
          endpoint: nextFarmEndpoint(opts._seenSegs || []),
          waitMs,
        })
          .then((ex) => ({ ex, k }))
          .catch((e) => ({ err: e, k })),
      );
    }
    const ready = [];
    for (const r of await Promise.all(boots)) {
      if (r && r.ex && r.ex.ready) ready.push(r.ex);
      else if (r && r.ex) await stopWarpExit(r.ex.port);
    }
    if (!ready.length) {
      // ACC_STATE_V2：同 startWarpExit，起不来只记时间戳，不把账号判死。
      markAccountState(acc.id, { lastStartFailAt: Date.now() });
      opts.onLog?.({ kind: 'start-fail', account: acc.id });
      return [];
    }

    // 逐条探（并发探会互相抢同一份额度时更难看，串行更准）。
    //
    // REDRAW_V1（m14182）+ REDRAW_AUTO_V1（m14324）：
    // 额度桶 = 隧道拿到的 IPv6 /64，而 /64 是每条隧道建立时随机分的 ——
    // 关掉重开就换一个新的 /64、换一个新的额度桶，账号一点都不消耗。
    // 所以抽到 quota 时不要换账号，就原地重开重抽，直到这条出口能用为止。
    //
    // 用户要求（m14324 / m14341 / m14412）：
    //   「这个重抽机制就自动吧，就争取让所有的出口 ip 都可以用」
    //   「这个重抽次数不用自己设置就自动重抽，直到抽中可用的额度」
    //   「他这个重抽是可以等的不用留预算，反正是优先用有额度的出口 IP」
    //
    // 所以自动模式 = **没有次数上限、也没有时间预算**，一直重抽到 usable 为止。
    // 只有这几种情况提前放手：
    //   1) 探测结果不是 quota 而是 network（真连不上，重开大概率还是连不上）
    //   2) 重开的隧道起不来（端口/进程层失败）
    //   3) 上层显式传了 signal（用户点停止）或显式给了 redrawBudgetMs
    //
    // 为什么不设预算：抽不到只是这条隧道没抽中，删掉换下一条即可；
    // 而「优先用有额度的出口」意味着多等一会儿抽中一条可用的，
    // 比省下这几秒、拿一条注定 quota 的出口更划算 —— 用户明确接受等待。
    const rtRun = readRuntime();
    // REDRAW_ONE_KNOB_V1：exitRedraw 现在是唯一旋钮 —— 0 就是不重抽，
    // 20（上限）等于「一直抽到这个桶能用」。
    const manualRedraw = Math.max(0, Math.min(Number(opts.redraw) > 0 ? Number(opts.redraw) : rtRun.exitRedraw, 20));
    const autoRedraw = manualRedraw >= 20;
    // BUDGET_ANY_MODE_V1（m15338）：预算跟 autoRedraw 无关 —— 调用方（一键配置）
    // 传了 redrawBudgetMs 就该在到点时收工。原来写成 `autoRedraw && ...`，
    // 于是 exitRedraw=3（非 auto）时预算被忽略，实测 15 秒预算跑到 36 秒。
    // 优先用外层给的绝对截止时刻（一键配置的总预算），否则按相对预算现算。
    const redrawDeadline = deadlineAt > 0
      ? deadlineAt
      : (Number(opts.redrawBudgetMs) > 0 ? Date.now() + Number(opts.redrawBudgetMs) : 0);
    const redrawCap = autoRedraw ? Number.POSITIVE_INFINITY : manualRedraw;
    const redrawSignal = opts.signal || null;
    const stopped = () => !!(redrawSignal && redrawSignal.aborted);

    const out = [];
    let best = null;
    // 本轮已经见过的 /64，用来让 pickEndpoint 避开容易撞桶的端点。
    const seenSegs = opts._seenSegs || [];

    // SEG_DEDUPE_V1（m14679）：一轮账号循环里，出口 IP（IPv6 /64）不许重复。
    //
    // 用户原话：
    //   「一批的出口 IP，第二批出口 IP 有几个跟第一批相同，那就自动剔除掉
    //     这些出口 IP，并自动开通通道直至与前面出现过的出口 IP 完全不同，
    //     第三批也是这个逻辑，要让一轮账号循环出现的所有出口 IP 都不同」
    //
    // 为什么：额度按 /64 计，同一个 /64 的两条隧道共用一份额度 ——
    // 撞桶等于白开一条隧道，还占一个端口一份内存。
    // 所以撞了就当场关掉重开，直到抽出没见过的那段 /64 为止。
    // （usedSegs 在外层定义，整个 farmWarpAccounts 调用期间共享。）

    // EXIT_PARALLEL_V1（m14412）：一个账号的多条隧道互不相干（各自独立端口、
    // 各自独立抽签），串行重抽等于把等待时间乘上条数。并排跑。
    const runOneExit = async (ex) => {
      let cur = ex;
      let kind = 'network';
      // 安全阀：极端情况下（端点池撞得太狠）别把进程池拖死。
      const MAX_LOOP = 500;
      for (let attempt = 0; attempt < MAX_LOOP; attempt += 1) {
        // BUDGET_IN_LOOP_V1（m17200）：到点就停手 —— 这个循环每转一圈要
        // 关隧道 + 等端口 + 重连 + 探活，最坏 30 秒。只在批次层检查预算，
        // 25 秒的预算会跑成 57 秒（实测）。
        if (budgetOver()) { opts.onLog?.({ kind: 'budget', text: '到时间了，停手' }); break; }
        // —— 第一步：这条隧道分到了哪个 /64 ——
        // BUDGET_SEG_V1（m17200）：查 /64 一次最多 12 秒，预算不够时按剩余时间缩短，
        // 查不到就当「没见过」直接往下探 —— 撞桶判断可以让步，超时不能让。
        const segMs = _deadlineAt > 0 ? Math.max(2000, Math.min(12000, _deadlineAt - Date.now())) : 12000;
        // eslint-disable-next-line no-await-in-loop
        const seg = (await segOfProxy(cur.proxy, segMs)) || '';
        if (seg && usedSegs.has(seg)) {
          // 撞桶：直接关掉重开，连额度都不用探（省一次请求，也省一份额度）。
          opts.onLog?.({ kind: 'seg-dup', account: acc.id, proxy: cur.proxy, seg, attempt: attempt + 1 });
          if (stopped()) break;
          if (redrawDeadline && Date.now() > redrawDeadline) break;
          if (!autoRedraw && attempt >= manualRedraw) break;
          // eslint-disable-next-line no-await-in-loop
          await stopWarpExit(cur.port);
          try {
            // eslint-disable-next-line no-await-in-loop
            const again = await startWarpExit({
              accountFile: acc.file,
              accountId: acc.id,
              port: cur.port,
              endpoint: nextFarmEndpoint(seenSegs),
              waitMs,
            });
            if (!again.ready) { await stopWarpExit(cur.port); break; }
            cur = again;
            opts.onLog?.({ kind: 'redraw', account: acc.id, port: cur.port, attempt: attempt + 1, prevSeg: seg });
          } catch { break; }
          continue;
        }
        // 没见过的 /64 —— 立刻占住它，后面任何一条都不能再用。
        if (seg) {
          usedSegs.add(seg);
          if (!seenSegs.includes(seg)) seenSegs.push(seg);
          markEndpointSeg(cur.endpoint, seg);
        }

        // —— 第二步：探这条出口还有没有额度 ——
        let res = null;
        try {
          // BUDGET_PROBE_V1（m17200）：探活本身也要受预算约束 —— 一次探活 8~20 秒，
          // 预算刚好在探活中间到点的话，收工时间照样被拖过预算（实测 25 秒预算跑 30.6 秒）。
          const probeP = Promise.resolve().then(() => probeExit(cur.proxy))
            .catch((e) => ({ kind: 'network', detail: String(e && e.message) }));
          const leftMs = _deadlineAt > 0 ? _deadlineAt - Date.now() : 0;
          res = leftMs > 500
            ? await Promise.race([probeP, new Promise((r) => setTimeout(() => r({ kind: 'budget', detail: '探活没在预算内完成' }), leftMs))])
            : await probeP;
        } catch (e) { res = { kind: 'network', detail: String(e && e.message) }; }
        kind = (res && res.kind) || 'network';
        if (kind === 'usable') best = { kind, resetInMs: res && res.resetInMs, ms: res && res.ms };
        else if (!best) best = { kind, resetInMs: res && res.resetInMs, ms: res && res.ms };
        // EXIT_STATE_V1：把这次的探测结论落到出口上，双缓冲靠它挑「备好的」。
        markExitState(cur.port, { kind, ms: (res && res.ms) || 0, resetInMs: (res && res.resetInMs) || 0 });
        opts.onLog?.({ kind, account: acc.id, proxy: cur.proxy, ms: res && res.ms, attempt: attempt + 1, seg });
        if (kind === 'usable') break;
        // network（真连不上）没必要重抽 —— 重开大概率还是连不上。
        if (kind === 'network') break;
        if (!autoRedraw && attempt >= manualRedraw) break;
        if (redrawDeadline && Date.now() > redrawDeadline) break;
        if (stopped()) break;
        // 额度用完：关掉重开换一个 /64（也就换了一个额度桶）。
        // 端口不参与额度计算（额度只看 /64），所以复用端口不影响抽签。
        //
        // REDRAW_LOCK_V1（m18043）：重抽只干一件事 —— 把这一批出口全打通。
        //
        // 用户原话：
        //   「就是刚开始一批出口 IP 连接的时候，会有的连不上，有的能连上，
        //     然后经过第一轮重抽机制使得所有的出口 IP 的 deepseek flash 都能连接，
        //     这时候让重抽机制失效，然后就会有额度耗完的情况」
        //
        // 所以：只要这一批还没全打通（有出口连不上/没额度），就继续重抽；
        // 一旦全部出口都能连上 deepseek flash，立刻锁死重抽 ——
        // 之后再遇到 quota 就是额度正常消耗，该做的是换批，不是继续烧 /64。
        // 锁是粘性的（落盘），换批/重新起通道时才解开。
        const lock = redrawLockedFor(cur.port);
        if (lock) {
          opts.onLog?.({ kind: 'hold', account: acc.id, port: cur.port, reason: lock.reason });
          blog(`重抽已锁（${lock.reason || '这一批已全打通'}），不再重抽 socks5://127.0.0.1:${cur.port}`);
          return;
        }
        const prevSeg = segOfPort(cur.port);
        // eslint-disable-next-line no-await-in-loop
        await stopWarpExit(cur.port);
        try {
          // eslint-disable-next-line no-await-in-loop
          const again = await startWarpExit({
            accountFile: acc.file,
            accountId: acc.id,
            port: cur.port,
            endpoint: nextFarmEndpoint(seenSegs),
            waitMs,
          });
          if (!again.ready) { await stopWarpExit(cur.port); break; }
          cur = again;
          opts.onLog?.({ kind: 'redraw', account: acc.id, port: cur.port, attempt: attempt + 1, prevSeg });
        } catch { break; }
      }
      if (kind === 'usable') { out.push({ account: acc.id, proxy: cur.proxy, port: cur.port }); return; }
      // eslint-disable-next-line no-await-in-loop
      await stopWarpExit(cur.port);
    };

    // 先把每条 ready 出口当前的 /64 并行探一遍（只为了让「前桶」有值、记忆有底），
    // 探不到就算了，不阻塞。
    // 先把每条 ready 出口当前的 /64 并行探一遍：既给「前桶」垫底，
    // 也让它们立刻占住额度桶（同一账号的其它隧道不能再撞过来）。
    const segMsAll = _deadlineAt > 0 ? Math.max(2000, Math.min(12000, _deadlineAt - Date.now())) : 12000;
    await Promise.all(ready.map((ex) => segOfProxy(ex.proxy, segMsAll).then((seg) => {
      if (!seg) return;
      usedSegs.add(seg);
      if (!seenSegs.includes(seg)) seenSegs.push(seg);
      markEndpointSeg(ex.endpoint, seg);
    }).catch(() => {})));

    // BUDGET_RACE_V1（m17200）：整段「逐条重抽 + 探活」用绝对截止时刻兜底。
    // 前面在循环里各点分别检查预算，但一次 seg(12s) + 一次探活(8~20s) 加起来
    // 照样能冲过预算（实测 25 秒预算跑 30.6 秒，差 5.6 秒全耗在这段）。
    // 到点就带着手上已确认为 usable 的出口返回，剩下的隧道留到下一轮。
    const exitWork = Promise.all(ready.map((ex) => runOneExit(ex).catch(() => {})));
    if (_deadlineAt > 0) {
      const leftMs = Math.max(0, _deadlineAt - Date.now());
      await Promise.race([
        exitWork,
        new Promise((r) => setTimeout(() => {
          opts.onLog?.({ kind: 'budget', text: '到时间了，先交出手上的' });
          r();
        }, leftMs)),
      ]);
    } else {
      await exitWork;
    }
    opts._seenSegs = seenSegs;
    // REDRAW_LOCK_V1（m18043）：这一批（ready 里的端口）全打通了就上锁。
    // 之后这批出口再遇到 quota 只标状态，不再关掉重开烧 /64 ——
    // 那点时间该让发送端直接切到还有额度的出口上，或者整批换掉。
    // 「这一批」= 轮次结束时还在跑的所有出口。已经关掉的不算（stopWarpExit 会把
    // 它的状态一起清掉），所以这里只要看活着的那些是不是都 usable ——
    // 都连得上就上锁；还有连不上的，下一轮继续重抽。
    // LOCK_AT_END_V1：上锁已移到 dualBatchSetup 终点（去重+登记完成后）。
    // 这里不再上锁 —— 否则「起通道中途上锁 → 去重 stopWarpExit 又解锁」。
    if (best) markAccountState(acc.id, best);
    // 每处理完一个账号就落盘一次，中途进程挂了也不丢去重记录。
    writeSegUsed(_segCycle, usedSegs);
    return out;
  };

  while (found.length < want && tried < maxTries) {
    // CYCLE_SEG_RESET_V1（m18364）：账号池走完一轮（游标绕回开头）时轮次会 +1，
    // 这时本轮记录的所有 /64 必须立刻作废 —— 不然「新一轮」还在拿上一轮的记录
    // 去撞桶，抽签空间被上一轮吃掉的桶占着，越到后面越抽不到。
    // 轮次可能在本次调用内部被 pickAccountsRoundRobin 推进（一批就跨过池尾），
    // 所以每轮循环都要复查一次，不能只在函数入口判。
    const liveCycle = readAccountCycle();
    if (liveCycle !== _segCycle) {
      usedSegs.clear();
      // 但「现在还在跑的隧道」占的 /64 必须留下 —— 它们不在「上一轮的记录」里，
      // 而是活着的出口。双缓冲下 A 批在跑、B 批正在抽；若此时恰好走完一轮池子，
      // 把 A 批的 /64 也清掉，B 批就会抽到 A 批同一个桶，「备好」当场变成假的。
      try {
        for (const r of warpStatus().running) {
          const sg = segOfPort(r.port);
          if (sg) usedSegs.add(sg);
        }
      } catch { /* ignore */ }
      _segCycle = liveCycle;
      writeSegUsed(liveCycle, usedSegs);
      blog(`去重记录重置：账号池走完一轮（第 ${liveCycle + 1} 轮），上一轮记录的 /64 作废，保留在跑出口 ${usedSegs.size} 个 /64`);
      opts.onLog?.({ kind: 'cycle', text: `账号池走完一轮，去重记录清零（第 ${liveCycle + 1} 轮，在跑 ${usedSegs.size} 个 /64）` });
    }
    // SETUP_BUDGET_V1：到点收工。已经找到的照样返回（是能用才收下），只是不再开新的。
    if (budgetOver()) {
      opts.onLog?.({ kind: 'budget', text: '到时间了，先用手上这些' });
      break;
    }
    // 已经开着太多隧道就不再开新的（内存 15MB/条，80 条约 1.2GB 已经够多了）。
    if (warpStatus().running.length >= maxExitsCap) {
      opts.onLog?.({ kind: 'exit-cap', running: warpStatus().running.length, cap: maxExitsCap });
      break;
    }
    // 攒一批候选（现成账号优先，不够再注册补）
    // 每个账号能贡献 exitsPerAccount 条出口，所以「还差 want-found 条」
    // 只需要大概 ceil(缺口 / exitsPerAccount) 个账号，别一次拉满 laneCount 个白白开一堆隧道。
    const accNeed = Math.max(1, Math.ceil((want - found.length) / wantExitsPerAccount));
    const batchWant = Math.min(laneCount, Math.max(1, accNeed + laneCount - 1));
    // ROUND_ROBIN_V1：从游标位置往后取，取完绕回开头 —— 每批都换不同的号。
    const batch = pickAccountsRoundRobin(batchWant, opts.accountFilter ? { used: usedAccounts, filter: opts.accountFilter } : { used: usedAccounts });
    // 排到末尾绕回时，可能会撞上本轮已经试过的号（usedAccounts 已排除，放心）。
    while (batch.length < Math.min(laneCount, want - found.length) && registered < maxTries) {
      try {
        // REG_ROTATE_IP_V1（m13399）：注册换源 IP —— 用已经起好的 WARP 出口
        // 当 HTTPS 代理去注册下一个账号，这样 CF 看到的注册来源不是同一条 IP，
        // 既降低被限流的概率，也降低「一批设备同源」的关联风险。
        const rotProxy = (() => {
          const ups = warpStatus().running.filter((x) => x.ready && x.proxy);
          if (!ups.length) return '';
          const pick = ups[opts._rotCursor % ups.length];
          opts._rotCursor = ((opts._rotCursor || 0) + 1) % ups.length;
          return pick.proxy; // 形如 socks5://127.0.0.1:x
        })();
        // BUDGET_REGISTER_V1（m17200）：注册一个账号要 5~15 秒、还带 2 次重试，
        // 是整条链路最大的时间黑洞。预算快用完了就别再注册 —— 用户要的是
        // 「到点把手上的交出来」，不是「到点还在后台闷头注册」。
        if (_deadlineAt > 0 && _deadlineAt - Date.now() < 8000) {
          opts.onLog?.({ kind: 'budget', text: '快到时间了，不再注册新账号' });
          break;
        }
        await registerWarpAccount({ retries: 2, proxy: opts.regProxy || rotProxy });
        registered += 1;
      } catch (e) {
        // 限流不是「没账号」——只是暂时注册不了。把手头剩下的账号都拿来试，
        // 别因为一次注册失败就整批放弃（实测会白白浪费掉能用的老账号）。
        opts.onLog?.({ kind: 'register-fail', code: e && e.code, error: String(e && e.message) });
        const rest = rankedWarpAccounts().filter((a) => !usedAccounts.has(a.id) && !batch.some((b) => b.id === a.id));
        for (const a of rest) { if (batch.length >= laneCount) break; batch.push(a); }
        break;
      }
      const more = pickAccountsRoundRobin(1, { used: usedAccounts, filter: opts.accountFilter || ((a) => a.rank === 2) })
        .filter((a) => !batch.some((b) => b.id === a.id));
      if (!more.length) break;
      batch.push(more[0]);
      if (batch.length >= laneCount) break;
    }
    if (!batch.length) break;
    const results = await Promise.all(batch.map((acc) => runAccount(acc)));
    for (const arr of results) {
      for (const r of arr || []) {
        if (r && found.length < want) found.push(r);
        else if (r) await stopWarpExit(r.port); // 攒够了，多出来的出口别留着占端口
      }
    }
  }

  return {
    want,
    got: found.length,
    tried,
    registered,
    exits: found,
    stats: warpAccountStats(),
    // SEG_DEDUPE_V1：这一轮用掉的 /64，调用方可以继续传回来接着去重。
    segs: _lastUsedSegs,
    cycle: _segCycle,
  };
}

// —— STANDBY_V1（m14451）：双缓冲，一批在用、一批在后面备好 ——
//
// 用户原话：
//   「我先用着一批，然后他那边先探测一批，等我这批用完了，
//     就可以用他探测的那一批，就一次往复」
//
// 为什么需要：换号续接要现场抽签（37% 命中率），一次 15~30 秒，
// 用户点完发送就在那干等。而后台空着的时候完全可以把下一批先抽好。
//
// 规则：
//   · 「在用的一批」= 当前 running 里 kind=usable 的出口（bridgeSend 直接用）
//   · 「备好的一批」= 后台抽到 kind=usable、但还没被用过的出口
//   · 备好的一批够数了就停手（默认备 3 条），不无限占地开进程
//   · 在用的那批全废了 → 打标记，让上层立刻拿备好的顶上
let _standbyRunning = false;
let _standbyLast = { at: 0, got: 0, reason: '' };

export function standbyLast() { return { ..._standbyLast }; }

/**
 * 后台预热一批可用出口。
 * opts: { want, probeExit, onLog, signal }
 * 返回 { ran, got, reason, exits }
 */
export async function warmStandby(opts = {}) {
  if (_standbyRunning) return { ran: false, got: 0, reason: 'busy' };
  const want = Math.max(1, Math.min(Number(opts.want) > 0 ? Number(opts.want) : 3, 10));
  const probeExit = opts.probeExit;
  if (typeof probeExit !== 'function') return { ran: false, got: 0, reason: 'no-probe' };
  // 已经有足够的可用出口就不用再抽。
  const haveUsable = readyWarpProxies().length;
  if (haveUsable >= want) {
    _standbyLast = { at: Date.now(), got: 0, reason: 'enough' };
    return { ran: false, got: 0, reason: 'enough', have: haveUsable };
  }
  _standbyRunning = true;
  try {
    const need = want - haveUsable;
    const r = await farmWarpAccounts({
      want: need,
      maxTries: Math.max(6, need * 4),
      lanes: Math.max(2, Math.min(Number(opts.lanes) > 0 ? Number(opts.lanes) : 3, 6)),
      probeExit,
      signal: opts.signal,
      onLog: opts.onLog,
    });
    _standbyLast = { at: Date.now(), got: r.got, reason: r.got ? 'grown' : 'none' };
    // DUAL_BATCH_V1：后台预热备出来的这批就是 B 批，登记一下，
    // 换批时 rotateBatches 才认得它。
    if (r.got) {
      const bt = readBatches();
      if (!bt.standby) {
        const ports = (r.exits || []).map((x) => Number(x.port)).filter(Boolean);
        if (ports.length) {
          markBatch('standby', ports, {
            segs: ports.map((p) => segOfPort(p)).filter(Boolean),
            accounts: (r.exits || []).map((x) => String(x.account || '')).filter(Boolean),
          });
          blog(`后台预热登记为 B 批：${ports.length} 条`);
        }
      }
    }
    return { ran: true, got: r.got, reason: _standbyLast.reason, exits: r.exits, have: haveUsable + r.got };
  } catch (e) {
    _standbyLast = { at: Date.now(), got: 0, reason: String((e && e.message) || e).slice(0, 80) };
    return { ran: false, got: 0, reason: _standbyLast.reason };
  } finally {
    _standbyRunning = false;
  }
}

/**
 * AUTO_REG_TICK_V1（m13260）：到点了就自己注册并攒出口。
 * 由上层每 5 秒调一次；不在跑的时候调用才生效（_autoRegRunning 防重入）。
 * 返回 { ran, got, error }，ran=false 表示还没到点或没开启。
 */
let _autoRegRunning = false;
export function autoRegRunning() { return _autoRegRunning; }
export async function autoRegTick(opts = {}) {
  const cfg = readAutoReg();
  if (cfg.enabled === false) return { ran: false, reason: 'disabled' };
  if (!cfg.everyMinutes) return { ran: false, reason: 'off' };
  if (_autoRegRunning) return { ran: false, reason: 'busy' };
  if (autoRegCountdown() > 0) return { ran: false, reason: 'not-due' };
  const probeExit = opts.probeExit;
  if (typeof probeExit !== 'function') return { ran: false, reason: 'no-probe' };
  _autoRegRunning = true;
  writeAutoReg({ lastRunAt: Date.now(), lastResult: '正在注册…' });
  try {
    // REG_ONLY_V1（m19040）：自动注册只管「往账号池里加账号」，不再顺手接出通道。
    // 原来它注册完立刻 farmWarpAccounts 开一批，用户没点「起通道」却看见通道自己起来了
    // （实测 30 分钟一轮，一次注册 5 个账号就带出 5 条通道，还绕开了 A/B 双缓冲 ——
    //  这些是批次之外的散通道，换批时没人管）。通道的生死现在只归「起通道」。
    const accounts = Math.max(1, Math.min(Number(opts.want) || cfg.count || 2, 8));
    let registered = 0;
    let lastErr = '';
    for (let i = 0; i < accounts; i += 1) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const acc = await registerWarpAccount({});
        if (acc && acc.id) registered += 1;
      } catch (e) {
        lastErr = String((e && e.message) || e);
        break; // 被 Cloudflare 限流时继续试着注册只会更糟
      }
    }
    const msg = registered
      ? `新注册 ${registered} 个账号，等「起通道」时启用`
      : `这次没注册成功${lastErr ? '：' + lastErr.slice(0, 40) : ''}`;
    writeAutoReg({ lastResult: msg });
    return { ran: true, registered, got: 0, exits: [], msg };
  } catch (e) {
    const msg = String((e && e.message) || e);
    writeAutoReg({ lastResult: msg });
    return { ran: true, got: 0, error: msg };
  } finally {
    _autoRegRunning = false;
  }
}

// —— DUAL_BATCH_V1（m18155）：起通道就是一次起两批 ——
//
// 用户原话：
//   「起通道就是起了两批的通道，由于是双缓冲。当触发了换批机制，
//     第一批通道失效，第三批通道开启」
//
// 所以「起通道」这个动作的语义不是「攒够 N 条」，而是「备齐两批、轮换着用」：
//   · A 批 = 在用（bridgeSend 优先吃它）
//   · B 批 = 备好（保持在后备，A 批额度耗尽时瞬时切换）
//   · A 批触发换批 → A 批失效，B 批上台成为新 A，同时补起 C 批做新 B
// 两批各自独立「打通」（各批内的重抽锁由 REDRAW_LOCK_V1 负责），
// 首批打通后就不再来回烧 /64。
const BATCH_STATE_PATH = path.join(WARP_DIR, 'batches.json');

function readBatchesRaw() {
  try {
    const data = JSON.parse(fs.readFileSync(BATCH_STATE_PATH, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function writeBatches(obj) {
  try {
    fs.mkdirSync(WARP_DIR, { recursive: true });
    fs.writeFileSync(BATCH_STATE_PATH, JSON.stringify(obj, null, 1), 'utf8');
  } catch { /* ignore */ }
}

/**
 * 读两批的登记：{ active: {id, ports, at}, standby: {id, ports, at} }
 * ports 里的端口如果已经没在跑了，读的时候就不算数（隧道死了票作废）。
 */
export function readBatches() {
  const raw = readBatchesRaw();
  const live = new Set(warpStatus().running.map((r) => Number(r.port)));
  const clean = (b) => {
    if (!b || typeof b !== 'object') return null;
    const ports = (Array.isArray(b.ports) ? b.ports : []).map(Number).filter((p) => live.has(p));
    if (!ports.length) return null;
    return {
      id: String(b.id || ''),
      at: Number(b.at) || 0,
      ports,
      segs: (Array.isArray(b.segs) ? b.segs : []).map(String).filter(Boolean),
      // BATCH_SEGMAP_V1：端口 → /64 的映射也带出来，换批去重要用。
      segMap: (b.segMap && typeof b.segMap === 'object') ? b.segMap : {},
      accounts: (Array.isArray(b.accounts) ? b.accounts : []).map(String).filter(Boolean),
    };
  };
  return { active: clean(raw.active), standby: clean(raw.standby) };
}

/**
 * 把一串端口登记成某一批（active / standby）。它只是「记一笔谁是谁」，
 * 不负责起隧道 —— 起隧道由 farmWarpAccounts / startWarpExit 干。
 */
export function markBatch(slot, ports, extra = {}) {
  const raw = readBatchesRaw();
  const list = (Array.isArray(ports) ? ports : []).map(Number).filter(Boolean);
  if (!list.length) {
    delete raw[slot];
    writeBatches(raw);
    return null;
  }
  // BATCH_SEGMAP_V1：额外按「端口 → /64」存一份。
  // 原来只有一份扁平 segs 数组，换批时拿它跟「上台那批的端口」比对，
  // 对不上号（哪个段属于哪条出口不知道），桥接一重启 _portSeg 又空了，
  // 去重就彻底失效。存成 map 才是可比的。
  const segMap = {};
  // 调用方同时传了 segs 且长度对得上时优先用它（那份是「起这条隧道时探到的」，
  // 比重启后已经清空的 _portSeg 可靠）。
  const given = (extra && Array.isArray(extra.segs)) ? extra.segs : [];
  for (let i = 0; i < list.length; i += 1) {
    const sg = String(given[i] || segOfPort(list[i]) || '').toLowerCase();
    if (sg) segMap[String(list[i])] = sg;
  }
  const rec = {
    id: `${slot}-${Date.now()}-${list.length}`,
    at: Date.now(),
    ports: list,
    segMap: { ...segMap, ...((extra && extra.segMap) || {}) },
    ...extra,
  };
  raw[slot] = rec;
  writeBatches(raw);
  return rec;
}

/**
 * BATCH_SEGS_LIVE_V1：把某一批的 segs / segMap 按「此刻真实在跑的 /64」刷新一遍。
 *
 * 原来 segs 只在 markBatch（起批那一刻）写一次，此后：
 *   · 撞桶重抽换了 /64 → segs 还是旧值；
 *   · 运行期换账号重抽换了 /64 → 同样不更新。
 * 面板的跨批撞桶是拿 segs 现算的（CROSS_BATCH_DUP_V1），于是它一直报着
 * **起通道时的旧撞桶**，用户看到「撞桶 3 个」却怎么等都不归零 —— 其实早就抽干净了。
 *
 * 这里重算一次：优先用 segOfPort（本进程刚探到的），探不到就保留原值。
 * 返回 { changed, segs }。
 */
export function refreshBatchSegs(slot) {
  const raw = readBatchesRaw();
  const rec = raw[slot];
  if (!rec || !Array.isArray(rec.ports) || !rec.ports.length) return { changed: false, segs: [] };
  const oldSegs = Array.isArray(rec.segs) ? rec.segs.map((x) => String(x || '')) : [];
  const oldMap = (rec.segMap && typeof rec.segMap === 'object') ? rec.segMap : {};
  const segs = [];
  const segMap = {};
  for (const p of rec.ports) {
    const mapSeg = String(oldMap[String(p)] || '').toLowerCase();
    const liveSeg = String(segOfPort(p) || '').toLowerCase();
    const sg = liveSeg || mapSeg;
    segs.push(sg);
    if (sg) segMap[String(p)] = sg;
  }
  const changed = segs.join('|') !== oldSegs.join('|');
  if (changed) {
    raw[slot] = { ...rec, segs, segMap, segsAt: Date.now() };
    writeBatches(raw);
  }
  return { changed, segs };
}

/**
 * 换批那一刻调：工作的一批（active）失效下台，备好的一批（standby）上台，
 * 然后把失效那批的隧道关掉、返回它腾出来的名额，交给上层补起「第三批」。
 *
 * 返回 { promote: 上台的那批, retire: 下台的那批（端口已关）, wantNext: 该补几条 }
 */
export async function rotateBatches() {
  const { active, standby } = readBatches();
  const retirePorts = active ? active.ports.slice() : [];
  let promotePorts = standby ? standby.ports.slice() : [];

  // ROTATE_DEDUPE_V1（m18517）：换批那一刻再查一次「两批有没有撞同一个出口 IP」。
  // 用户原话：「假如说第二批抽中了第一批的相同出口 IP，那等到换批的时候也就是第一批的
  // 全部出口 IP 的 deepflash 连不上，则去除第二批的出口 IP 同时启动第三批的出口 IP」。
  //
  // 为什么建批时已经去过重、这里还要再查一遍：建 B 批时 A 批的 /64 是「当时」探到的，
  // 而 /64 只有隧道活着才拿得到；抽签阶段探不到 /64 的出口是按「未知」放行的，
  // 换批时它可能已经通了、且正好跟 A 批撞桶。撞桶的那条一旦被推上台，
  // 它跟刚下台那批就是同一个额度桶 —— 表现就是「换批了但还是一条都用不了」。
  // 所以推上台前去重；撞了就扔掉（关掉隧道），并让上层补第三批。
  // 端口 → /64：优先用进程内实测值，退回建批时存的 segMap（桥接重启后进程内是空的）。
  const segFor = (batch, port) => {
    const live = String(segOfPort(port) || '').toLowerCase();
    if (live) return live;
    const m = batch && batch.segMap && typeof batch.segMap === 'object' ? batch.segMap[String(port)] : '';
    return String(m || '').toLowerCase();
  };
  const retireSegs = new Set((active && Array.isArray(active.segs) ? active.segs : []).map((x) => String(x || '').toLowerCase()).filter(Boolean));
  // 下台那批的实时 /64 也补进来（segs 记录可能不全）。
  for (const p of retirePorts) {
    const sg = segFor(active, p);
    if (sg) retireSegs.add(sg);
  }
  const droppedPorts = [];
  // ROTATE_DEDUPE_INNER_V1：内部重复的排查**无条件**做 —— 原来整段包在
  // `if (retireSegs.size)` 里，而下台那批的 segs 经常是空的、segOfPort 又探不到
  // （隧道已断），于是「备批里自己就有两条同桶」这种情况永远不会被剔掉。
  //
  // DEDUPE_REDRAW_V1（m18622）：撞桶时**先重抽**，抽不到新桶才剔掉。
  // 用户原话：「第二批出现了与第一批相同的出口IP触发去重机制时也要进行重抽操作」。
  {
    const keep = [];
    const seenPromote = new Set();
    const redrawDeadline = Date.now() + 15000;   // 换批这一步别拖太久
    for (const p of promotePorts) {
      let sg = segFor(standby, p);
      if (!sg || (!retireSegs.has(sg) && !seenPromote.has(sg))) {
        if (sg) seenPromote.add(sg);
        keep.push(p);
        continue;
      }
      const why = retireSegs.has(sg) ? '与下台那批同桶' : '这批内部重复';
      blog(`换批去重：${p} 的 /64 ${sg} ${why}，先重抽`);
      // eslint-disable-next-line no-await-in-loop
      const rd = await redrawForDedupe({
        port: p,
        seg: sg,
        accountId: (standby && Array.isArray(standby.accounts) ? standby.accounts[0] : '') || '',
        usedSegs: new Set([...retireSegs, ...seenPromote]),
        maxTries: 6,
        deadlineAt: redrawDeadline,
      });
      if (rd.ok && (!rd.seg || (!retireSegs.has(rd.seg) && !seenPromote.has(rd.seg)))) {
        sg = rd.seg || '';
        if (sg) seenPromote.add(sg);
        keep.push(p);
        blog(`换批去重：${p} 重抽成功${sg ? `，换成 /64 ${sg}` : '（探不到 /64，放行）'}`);
        continue;
      }
      if (rd.timeout) {
        // 换批这一步的 15 秒宽限用完了 —— 保留这条（上台总比少一条好），
        // 上台后真撞桶会由 runOneExit 接着重抽。
        seenPromote.add(sg);
        keep.push(p);
        blog(`换批去重：${p} 重抽宽限到点，先保留（/64 ${sg} 仍与已被占用的相同）`);
        continue;
      }
      droppedPorts.push({ port: p, seg: sg, why: `${why}（重抽 ${rd.tries} 次未换桶）` });
    }
    promotePorts = keep;
  }
  // NO_EMPTY_RETIRE_V1：备批没有可上台的通道时，绝不能退役在用那批。
  // 否则一轮换批会把整批在用隧道全关掉，台上直接变 0 条（实测 10 条→2 条）。
  if (!promotePorts.length) {
    try {
      const raw0 = readBatchesRaw();
      delete raw0.standby;
      writeBatches(raw0);
    } catch { /* ignore */ }
    for (const item of droppedPorts) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await stopWarpExit(item.port, { keepLock: false });
        blog(`换批去重：${item.port}（${item.seg}）${item.why}，不推上台`);
      } catch { /* ignore */ }
    }
    return {
      promote: null,
      retire: { ports: [], accounts: [] },
      dropped: droppedPorts,
      fromStart: false,
      wantNext: 0,
    };
  }
  const raw = readBatchesRaw();
  delete raw.active;
  if (promotePorts.length) {
    raw.active = {
      id: `active-${Date.now()}-${promotePorts.length}`,
      at: Date.now(),
      ports: promotePorts,
      // 剔掉撞桶的那几条之后，segs 也得跟着重算 —— 否则这份记录里还留着
      // 已经被关掉的出口的 /64，下一轮换批会把它们当成「下台那批用过的桶」误伤。
      // 注意不能只用 segOfPort 重算：它是进程内的 Map，桥接重启后是空的，
      // 那样整批就丢了 /64 记录，下一轮去重直接失效。所以跟备批建批时
      // 记下的那份取并集，再把刚剔掉的桶减掉。
      segs: [...new Set(
        promotePorts.map((p) => segFor(standby, p)).filter(Boolean),
      )],
      segMap: Object.fromEntries(promotePorts.map((p) => [String(p), segFor(standby, p)]).filter(([, sg]) => sg)),
      accounts: standby.accounts,
    };
  }
  delete raw.standby;
  writeBatches(raw);
  // 先登记再关端口：关的过程中有别的请求进来，看到的是新的一批。
  for (const p of retirePorts) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await stopWarpExit(p, { keepLock: false });  // 退役下台：该拆锁
    } catch { /* ignore */ }
  }
  // 撞桶被剔掉的那几条也关掉 —— 留着只是白占端口和内存，额度也不会回来。
  for (const item of droppedPorts) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await stopWarpExit(item.port, { keepLock: false });  // 撞桶剔除：该拆锁
      blog(`换批去重：${item.port}（${item.seg}）${item.why}，不推上台`);
    } catch { /* ignore */ }
  }
  // CURSOR_WRAP_V1：判断「这一批是不是池子里最后一批」。
  // 游标 + 账号池大小一起看：游标走到池尾 → 下一批该从头开始（第一个账号）。
  let wrapFromStart = false;
  try {
    const total = listWarpAccounts().length;
    const cursor = readAccountCursor();
    if (total > 0 && cursor >= total) {
      wrapFromStart = true;
      // 绕回开头的同时把轮次 +1：新一轮的 /64 去重记录重新开始。
      bumpAccountCycle();
      blog(`换批：游标已到池尾（${cursor}/${total}），下一批从第 1 个账号重新开始（第 ${readAccountCycle() + 1} 轮）`);
    }
  } catch { /* ignore */ }
  if (retirePorts.length || droppedPorts.length) {
    blog(`换批：下台 ${retirePorts.length} 条 [${retirePorts.join(',')}]，上台 ${promotePorts.length} 条 [${promotePorts.join(',')}]${droppedPorts.length ? `，剔掉撞桶 ${droppedPorts.length} 条` : ''}`);
  }
  return {
    promote: promotePorts.length ? (readBatches().active || null) : null,
    retire: { ports: retirePorts, accounts: active ? active.accounts : [] },
    dropped: droppedPorts,
    // 需要从账号池第一个账号重新开始时为 true，上层转给 dualBatchSetup。
    fromStart: wrapFromStart,
    // 下台几条就该补几条；撞桶剔掉的那几条同样要补 —— 不然台上就少了几条，
    // 双缓冲的「两批」当场退化成一批半。用户要求的是「去除第二批的出口 IP
    // 同时启动第三批的出口 IP」。
    wantNext: (retirePorts.length || 0) + droppedPorts.length || promotePorts.length || 0,
  };
}

/**
 * DEDUPE_REDRAW_V1（m18622）：撞桶的那条出口**重抽**，而不是直接扔掉。
 *
 * 用户原话：「假如说第二批出现了与第一批相同的出口IP触发去重机制时也要进行重抽操作，
 *   所以我之前说第二批重抽机制失效的说法是错误的，当然，这是一种特殊情况」。
 *
 * 也就是说 REDRAW_LOCK_V1 的「打通就锁死重抽」有一个例外：
 * **撞桶**（跟另一批 /64 相同）时仍然要重抽 —— 因为这条出口在任何一批里
 * 都不可能探出 usable，锁着它只是白占一个端口，还让这批永远凑不齐。
 * 重抽靠的是「关掉重开换一个 /64」，账号本身不消耗。
 *
 * 返回 { ok, port, seg, tries, why }：ok=true 表示这条已经落到一个没被占用的 /64。
 */
// ACCOUNT_SWAP_REDRAW_V1：本批重抽过程中已经拿到的账号，避免几个端口同时换到同一个号。
const usedAccountsInRedraw = new Set();

async function redrawForDedupe(cfg = {}) {
  const port = Number(cfg.port) || 0;
  if (!port) return { ok: false, port, seg: '', tries: 0, why: '没有端口' };
  const used = cfg.usedSegs instanceof Set ? cfg.usedSegs : new Set();
  const maxTries = Math.max(1, Math.min(Number(cfg.maxTries) || 8, 30));
  const deadlineAt = Number(cfg.deadlineAt) > 0 ? Number(cfg.deadlineAt) : 0;
  let seg = String(cfg.seg || '').toLowerCase();

  // ACCOUNT_SWAP_REDRAW_V1：撞桶重抽连撞几次之后，**换账号**再抽。
  //
  // 为什么必须换号：usque socks 没有端点参数（见 NO_ENDPOINT_FLAG_V1），端点由
  // 账号文件里的 endpoint_h2_v4 决定、注册时就固定了。所以「关掉重开同一条隧道」
  // 换的只是连接，账号与端点都没变 —— 实测重抽 8 次仍反复抽回同一批 /64
  // （1f92:78 / 1f92:281e / 19a1:a0 / 19e1:a0 循环出现）。
  // 换账号会拿到新的端点分配，才有机会落到一个没被占用的桶里。
  //
  // 用「本轮账号池循环里还没用过的号」（pickAccountsRoundRobin + used），
  // 不额外注册；池子空了就退回原地重抽（不会因此失败）。
  let accFile = String(cfg.accountFile || '');
  let accId = String(cfg.accountId || '');
  const triedAcc = new Set([accId].filter(Boolean));
  const swapAfter = Math.max(1, Math.min(Number(cfg.swapAccountAfter) || 2, 10));
  const swapAccount = () => {
    try {
      const skip = new Set([...usedAccountsInRedraw, ...triedAcc]);
      const next = pickAccountsRoundRobin(1, { used: skip });
      if (!next.length) return false;
      const a = next[0];
      accFile = a.file;
      accId = a.id;
      triedAcc.add(a.id);
      blog(`撞桶重抽换账号：${port} → ${a.id.slice(0, 8)}`);
      return true;
    } catch { return false; }
  };

  for (let i = 0; i < maxTries; i += 1) {
    if (deadlineAt && Date.now() > deadlineAt) {
      // 预算到点 ≠ 确认撞桶。调用方必须区别对待：这种情况**保留**这条出口，
      // 不能当成「重抽失败」剔掉（剔掉等于白抽一条可用通道）。
      return { ok: false, port, seg, tries: i, why: '预算到点', timeout: true };
    }
    // 连撞 swapAfter 次就换一个没用过的账号再抽。
    if (i > 0 && i % swapAfter === 0) swapAccount();
    // eslint-disable-next-line no-await-in-loop
    await stopWarpExit(port);
    let again = null;
    try {
      // eslint-disable-next-line no-await-in-loop
      again = await startWarpExit({
        accountId: accId,
        accountFile: accFile,
        port,
        // 换端点 = 换一条出站路径，抽到同一个 /64 的概率更低。
        endpoint: pickEndpoint(_endpointCursor++, []),
        waitMs: 9000,
      });
    } catch { again = null; }
    if (!again || !again.ready) {
      if (again) { try { await stopWarpExit(port); } catch { /* ignore */ } }
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    seg = String((await segOfProxy(again.proxy, 10000)) || '').toLowerCase();
    if (!seg) {
      // 探不到 /64：按老规矩放行（重抽锁那边也一样），不把「查不到」当成撞桶。
      return { ok: true, port, seg: '', tries: i + 1, why: '探不到 /64，放行' };
    }
    if (!used.has(seg)) return { ok: true, port, seg, tries: i + 1, why: '' };
    blog(`撞桶重抽：${port} 又抽到 ${seg}（已被占用），第 ${i + 1} 次`);
    // eslint-disable-next-line no-await-in-loop
    optsLog(cfg, { kind: 'dedupe-redraw', port, seg, attempt: i + 1 });
  }
  try { await stopWarpExit(port); } catch { /* ignore */ }
  return { ok: false, port, seg, tries: maxTries, why: '重抽用完仍撞桶' };
}

function optsLog(cfg, payload) {
  try { if (cfg && typeof cfg.onLog === 'function') cfg.onLog(payload); } catch { /* ignore */ }
}

/**
 * 按端口反查它属于哪一批：'active' / 'standby' / ''。
 * bridgeSend 用它决定「这次吃哪一批」。
 */
export function batchOfPort(port) {
  const key = Number(port);
  const { active, standby } = readBatches();
  if (active && active.ports.includes(key)) return 'active';
  if (standby && standby.ports.includes(key)) return 'standby';
  return '';
}

/**
 * 只取某一批里已经备好（usable）的出口。
 * slot 省略时按 active → standby 的顺序合并，active 排前面。
 */
export function batchProxies(slot = '', freshMs = EXIT_STATE_FRESH_MS) {
  const { active, standby } = readBatches();
  const all = readExitState();
  const now = Date.now();
  const usable = (b) => {
    if (!b) return [];
    return b.ports
      .filter((p) => {
        const rec = all[String(p)];
        return rec && rec.kind === 'usable' && now - (Number(rec.at) || 0) < freshMs;
      })
      .map((p) => `socks5://127.0.0.1:${p}`);
  };
  if (slot === 'active') return usable(active);
  if (slot === 'standby') return usable(standby);
  return [...usable(active), ...usable(standby)];
}

/**
 * DUAL_SETUP_V1：一次起两批。
 * opts: { perBatch, probeExit, onLog, signal, deadlineAt }
 * 返回 { active, standby, batches:{active:[ports], standby:[ports]} }
 */
/**
 * TWO_PHASE_SETUP_V1：两阶段起通道（用户明确要求的清晰流程）。
 *
 * 用户逻辑（逐字对齐）：
 *   ① 先攒够 A/B 两批共 20 条（只起隧道、只拿 /64，**不探测模型、不重抽、不去重**）；
 *   ② 探测全部，不可用的重抽（换账号），循环到 20 条全 usable；
 *   ③ 全部可用后**才去重**：A 全可用，B 若与 A 重复就重抽 B，循环到无撞桶；
 *   ④ 上锁（锁平衡达成）。
 *
 * 旧的 dualBatchSetup 把「抽签/去重/探测/重抽」搅在一起，导致起通道过程混乱。
 * 这里单独写一套顺序清晰的两阶段流程，只给「起通道」用（lockAtEnd && freshRound）。
 */
function ipv6Works(timeoutSec = 4) {
  return new Promise((resolve) => {
    const ch = spawn('curl', ['-6', '-sS', '-m', String(timeoutSec), '-o', '/dev/null', '-w', '%{http_code}', 'https://ipv6.icanhazip.com']);
    let out = '';
    ch.stdout.on('data', (d) => { out += String(d); });
    ch.on('error', () => resolve(false));
    ch.on('close', (code) => resolve(code === 0 && out.trim() === '200'));
  });
}

async function twoPhaseSetup(opts = {}) {
  const perBatch = Math.max(1, Math.min(Number(opts.perBatch) > 0 ? Number(opts.perBatch) : 10, 10));
  const probeExit = opts.probeExit;
  // BOOT_DEADLINE_V1：阶段① 现在 30 秒左右就凑满，要给阶段②/③ 留够重抽时间；
  // 原来 240 秒常被阶段② 吃光，阶段③ 一进来就超时退出。
  const deadlineAt = Number(opts.deadlineAt) > 0 ? Number(opts.deadlineAt) : Date.now() + 300000;
  const want = perBatch * 2;  // A+B 总数
  const onLog = opts.onLog || (() => {});
  const accountFilter = typeof opts.accountFilter === 'function' ? opts.accountFilter : null;
  // ENDPOINT_ROTATE_V1：给每条隧道轮换一个端点，换 /64 桶。
  // MASQUE_H2_POOLS_V1：端点池已扩到 512 个 IPv4（198.0/24 + 199.0/24）。
  // MASQUE_H2_POOLS_V6_V1：IPv6 池（两个 /48）按需随机生成，地址近乎无限。
  // MASQUE_H2_PORTS_V1：连接端口也轮换（7 主端口 + 50 扩展端口 = 57 个）。
  const endpoints = WARP_ENDPOINTS;
  let epCursor = 0;
  // VERIFIED_PORT_V1（本机实测修正）：57 个候选端口里只有 443 / 8443 能跑通 MASQUE。
  // 实测 12 条并发 -P 443 → 4/12 建成（33%）；换 -P 500/4443/8095/854 → 0/4 建成；
  // 1701/854/2371/5279/1843 连 TCP 都不通。之前 57 个端口全轮换，约 90% 浪费在死端口。
  const allPorts = [443, 8443];
  let portCursor = 0;
  const nextConnectPort = () => allPorts[portCursor++ % allPorts.length];
  // V6_LIVE_CHECK_V1：有全局 IPv6 地址不等于有 IPv6 出口（当前 WiFi 只有地址、
  // 没有默认路由，curl -6 直接 unreachable）。不实地探一次，就会把一半端点
  // 浪费在必失败的 IPv6 上。
  const HAS_GLOBAL_V6 = await ipv6Works();
  blog(`两阶段起通道：IPv6 可用=${HAS_GLOBAL_V6}，端点按 IPv4${HAS_GLOBAL_V6 ? ' + 50% IPv6' : ''} 轮换`);
  // IPv4 用互质步长轮换；有 IPv6 时每 2 条混 1 条（实测 v6 端点 3/3 通）。
  // ENDPOINT_STRIDE_V1：实测一轮 8 条并发的重抽全落到 162.159.198.2（账号里 CF 写死的
  // 默认端点，恰好被墙），整轮全灭。原因是用 `epCursor++ % len` 取端点时并发调用
  // 会退化成同一个值。改成互质步长 43（与 512 互质）：连续取必不重复。
  // V6_SHARE_V1：实测 IPv6 端点 3/3 通、IPv4 只有 13/27，把 IPv6 占比从 25% 提到 50%。
  const nextEndpoint = () => {
    epCursor += 1;
    if (HAS_GLOBAL_V6 && epCursor % 2 === 0) return randomWarpEndpointV6();
    return endpoints[(epCursor * 43) % endpoints.length];
  };

  // 阶段①：纯攒够 20 条隧道（只起 + 拿 /64，不探测模型）
  const collected = [];   // { port, proxy, account, accountId, file }
  const usedAccounts = new Set();
  let cursor = 0;
  blog(`两阶段起通道：阶段① 攒够 ${want} 条隧道（不探测、不重抽、不去重）`);
  // FAST_POOL_V1（提速）：原来是「每批 6 条，Promise.all 等最慢一条」。
  // 一条坏隧道要等 waitMs(8s)×(1+3 次重试)=32s，加 fallback 还能到 40s，
  // 整批就被这一条拖到 39 秒（日志里每批固定 39 秒就是这么来的）。
  // 现在改成「连续并发池」：
  //   1) 坏隧道快速失败（waitMs 4s、retries 0），不拖别人；
  //   2) BOOT_CONCURRENCY 条常驻在飞，谁失败立刻补一条，不等整批；
  //   3) 探 /64 超时压到 3.5s，探不到立刻换下一条。
  // 公共网络上建连成功率低，靠"持续并发补位"而不是"整批等"，总时长大幅下降。
  const BOOT_CONCURRENCY = 6;
  // 上限压在账号池一半左右（228 号的池子里最多烧 120 次），给运行期重抽留余量。
  // 39% 建连率下 120 次足够攒到 20 条；网络全坏时也不会把账号一次烧光。
  const BOOT_ATTEMPT_CAP = 120;
  let attempts = 0;
  await new Promise((resolve) => {
    let inflight = 0;
    let settled = false;
    const finish = () => {
      if (!settled && inflight === 0) { settled = true; resolve(); }
    };
    const canLaunch = () => !settled
      && collected.length < want
      && attempts < BOOT_ATTEMPT_CAP
      && Date.now() < deadlineAt
      // NET_DEAD_FASTFAIL_V1：前 14 条隧道一条都没建起来，基本就是本机网络把
      // MASQUE 拦了（开全局 VPN 时常见）。继续烧 120 个账号没意义，早点停。
      && !(attempts >= 14 && collected.length === 0);
    const launch = () => {
      while (inflight < BOOT_CONCURRENCY && canLaunch()) {
        const accs = pickAccountsRoundRobin(1, accountFilter ? { used: usedAccounts, filter: accountFilter } : { used: usedAccounts });
        if (!accs.length) break;
        const acc = accs[0];
        usedAccounts.add(acc.id);
        const port = 28100 + (cursor++);
        attempts += 1;
        inflight += 1;
        (async () => {
          try {
            const ex = await startWarpExit({
              accountFile: acc.file, accountId: acc.id, port,
              waitMs: 4000, retries: 0,
              endpoint: nextEndpoint(), connectPort: nextConnectPort(),
            });
            if (!ex || !ex.ready) { await stopWarpExit(port).catch(()=>{}); return; }
            // SEG_VERIFY_BOOT_V1：阶段① 必须验证隧道真能出站（探 /64）。
            const seg = await segOfProxy(ex.proxy, 3500).catch(()=> '');
            if (!seg) {
              blog(`两阶段起通道：端口 ${port} 隧道未真正建起（探不到 /64），关掉重试`);
              await stopWarpExit(port).catch(()=>{});
              return;
            }
            if (collected.length >= want) { await stopWarpExit(port).catch(()=>{}); return; }
            const rec = { port, proxy: ex.proxy, account: acc.id, accountId: acc.id, file: acc.file, seg };
            collected.push(rec);
            onLog({ kind: 'collected', port, seg });
          } catch { /* 单条失败不影响池子 */ }
          finally {
            inflight -= 1;
            launch();
            finish();
          }
        })();
      }
      finish();
    };
    launch();
  });
  blog(`两阶段起通道：阶段① 攒到 ${collected.length} 条（目标 ${want}，共尝试 ${attempts} 条）`);
  // WARP_UNREACHABLE_V1：一条都没建起来时，直接给用户看得懂的结论，别再往下空跑。
  if (collected.length === 0) {
    throw Object.assign(new Error(
      attempts === 0
        ? '起通道失败：没有可用账号，先注册/补充 WARP 账号'
        : `起通道失败：${attempts} 次建隧道全部失败，本机网络连不上 WARP（MASQUE/HTTP2 被拦截）。开着全局 VPN 时必现，先关掉 VPN 再试。`,
    ), { code: attempts === 0 ? 'NO_WARP_ACCOUNT' : 'WARP_UNREACHABLE' });
  }
  if (collected.length < want) {
    // 攒不够也继续后面的流程（有多少算多少），但达不到锁平衡。
    blog(`两阶段起通道：没攒够 ${want} 条，只有 ${collected.length} 条，继续后续流程`);
  }

  // 阶段②：首轮全量探测；之后只复探坏的/新重抽的，usable 在 TTL 内跳过。
  // 关键（实测证实）：额度是按出口 IP（/64 额度桶）分的，不是全局共享 ——
  // 全新账号抽到有额度的 /64 就能出字。所以 quota 也要重抽，换到有额度的桶才算命中。
  // 防死循环兜底：usedAccounts 持续累积，账号池耗尽时 pickAccountsRoundRobin 返回空、
  // 该条停止重抽保持原状，不会无限烧账号。
  // PROBE_RESULT_V2：探活结果只代表“这一次请求”。notext 已在 probeExit 内重试，
  // 这里统一记录 checkedAt，供阶段② TTL 跳过刚验过的好隧道。
  const recordProbe = (c, pr) => {
    const k = pr && pr.kind ? pr.kind : 'network';
    c.kind = k;
    c.checkedAt = Date.now();
    c.resetInMs = Number((pr && pr.resetInMs) || 0);
    markExitState(c.port, { kind: k, ms: (pr && pr.ms) || 0, resetInMs: c.resetInMs });
    // ACC_STATE_V2：探活是账号状态唯一可信的来源 —— 这个账号产出的隧道真能出字，
    // 就记 usable。以前只有「起隧道失败」会写状态（一律写 network），
    // 结果每轮启动烧掉几十个账号，账号池显示「0 个还能用」，
    // 而实际 20 条隧道跑得好好的 —— 这就是 20/20 与 0/238 并存的原因。
    if (c.accountId) {
      if (k === 'usable') markAccountState(c.accountId, { kind: 'usable' });
      else if (k === 'quota') markAccountState(c.accountId, { kind: 'quota', resetInMs: c.resetInMs });
      else markAccountState(c.accountId, { lastProbe: k });
    }
    return k;
  };
  const probeAndRecord = async (c) => {
    try { return recordProbe(c, await probeExit(c.proxy)); }
    catch {
      c.kind = 'network';
      c.checkedAt = Date.now();
      markExitState(c.port, { kind: 'network' });
      return 'network';
    }
  };
  // USABLE_TTL_V1：已经 usable 的隧道在 TTL 内不再重复打模型。
  // 以前每轮全量复探，20 条 × 多轮本身就在烧额度/触发软限流，越筛越坏。
  const USABLE_TTL_MS = 90000;
  const allUsable = async () => {
    const now = Date.now();
    const stale = collected.filter((c) => c.kind !== 'usable' || !c.checkedAt || now - c.checkedAt > USABLE_TTL_MS);
    if (stale.length) {
      blog(`两阶段起通道：阶段② 复探 ${stale.length} 条（其余 ${collected.length - stale.length} 条在 TTL 内）`);
      await Promise.all(stale.map(probeAndRecord));
    }
    return collected.every((c) => c.kind === 'usable');
  };
  // REDRAW_POOL_V1：阶段②/③ 重抽不能再用 usedAccounts 当过滤条件 —— 阶段① 每次尝试
  // 都消耗一个账号（实测 68 次尝试 = 68 个），一轮下来可用号就空了，
  // pickAccountsRoundRobin 静默返回空、12 条永远卡住（日志里连续 4 轮都是 12 条）。
  // 这里只避开「当前正被某条活隧道占用」的账号；rank 5（网络失败）也允许再用，
  // 因为那种失败是瞬时的，账号本身没坏。
  const redrawReserved = new Set();
  const pickForRedraw = (selfId) => {
    const busy = new Set(redrawReserved);
    for (const c of collected) {
      if (c && c.accountId && c.accountId !== selfId) busy.add(c.accountId);
    }
    const accs = pickAccountsRoundRobin(1, { used: busy, filter: accountFilter || (() => true) });
    if (accs.length) redrawReserved.add(accs[0].id);
    return accs;
  };
  let redrawPoolEmpty = false;
  blog(`两阶段起通道：阶段② 探测 + 重抽，直到全部 usable`);
  for (let round = 0; round < 8; round += 1) {
    if (Date.now() > deadlineAt) break;
    const okAll = await allUsable();
    if (okAll) break;
    // 非 usable（quota/额度用完 + model + 连不上）一律换账号重抽。
    const bad = collected.filter((c) => c.kind !== 'usable');
    // QUOTA_ALL_V1：额度按出口 /64 分桶，但整批都撞 quota 时继续重抽只会
    // 一条条 stop 掉已建好的隧道、把池子清成 0，还白烧账号。保留现状等重置。
    const quotaBad = bad.filter((c) => c.kind === 'quota');
    if (bad.length === collected.length && quotaBad.length === bad.length) {
      const resetMs = Math.max(...quotaBad.map((c) => Number(c.resetInMs) || 0));
      const mins = resetMs > 0 ? Math.ceil(resetMs / 60000) : 0;
      blog(`两阶段起通道：阶段② ${bad.length} 条全部额度用完，${mins ? `${mins} 分钟后重置` : '等待额度重置'}，停止重抽（保留现有隧道）`);
      break;
    }
    blog(`两阶段起通道：阶段② 第 ${round + 1} 轮，${bad.length} 条不是 usable，重抽`);
    await Promise.all(bad.map(async (c) => {
      c.kind = 'unknown';
      c.checkedAt = 0;
      try {
        // REDRAW_RETRY_V1：一轮里最多试 3 次（每次换账号 + 换端点），
        // 拿不到 /64 立刻换下一条，而不是干等下一轮 ~57 秒。
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (Date.now() > deadlineAt) return;
          const accs = pickForRedraw(c.accountId);
          if (!accs.length) { redrawPoolEmpty = true; return; }
          const acc = accs[0];
          usedAccounts.add(acc.id);
          await stopWarpExit(c.port).catch(()=>{});
          const ex = await startWarpExit({ accountFile: acc.file, accountId: acc.id, port: c.port, waitMs: 4000, retries: 0, endpoint: nextEndpoint(), connectPort: nextConnectPort() });
          if (!ex || !ex.ready) continue;
          const seg = await segOfProxy(ex.proxy, 6000).catch(()=> '');
          c.proxy = ex.proxy; c.account = acc.id; c.accountId = acc.id; c.file = acc.file; c.seg = seg;
          c.kind = 'unknown'; c.checkedAt = 0;
          if (seg) { await probeAndRecord(c); return; }
        }
      } catch { /* ignore */ }
      // 3 次都没拿到 /64：旧隧道已经被 stop，别让下一轮再探它；直接标 network 触发重抽。
      c.kind = 'network';
      c.checkedAt = Date.now();
    }));
    if (redrawPoolEmpty) {
      blog('两阶段起通道：阶段② 账号池没有可用账号了，停止重抽（保持现状）');
      break;
    }
  }

  // 阶段③：去重 + 换有额度的桶。目标 = 20 个互不相同的 /64，且每条 deepseek usable。
  // 方向规则（用户口径）：
  //   · 跨批撞 → 重抽 B（A 是锚，固定不动）；
  //   · A 批内撞 → 重抽「后出现」的那条 A（保留第一条）；
  //   · B 批内撞 → 重抽「后出现」的那条 B（保留第一条）；
  //   · seg 为空 / 非 usable（quota/model/network）→ 重抽（换到有额度的桶为止）。
  // 防死循环兜底：usedAccounts 持续累积，账号池耗尽则停止重抽保持原状。
  blog(`两阶段起通道：阶段③ 去重（批内 + 跨批，目标 ${want} 个不同 /64 且全 usable）`);
  const aItems = collected.slice(0, perBatch);
  const bItems = collected.slice(perBatch, want);
  // 单条重抽：换账号 → 起隧道 → 拿 /64 → 探活。换到新 /64 即算成功，
  // 撞不撞 / 额度够不够交给下一轮重新判定（循环直到无撞桶且全 usable）。
  const redrawOne = async (c) => {
    c.kind = 'unknown'; c.checkedAt = 0;
    try {
      // REDRAW_RETRY_V1：同一条最多试 3 次（换账号 + 换端点），拿不到 /64 就再换一条。
      let got = false;
      for (let attempt = 0; attempt < 3 && !got; attempt += 1) {
        if (Date.now() > deadlineAt) return false;
        const accs = pickForRedraw(c.accountId);
        if (!accs.length) { redrawPoolEmpty = true; return false; }
        const acc = accs[0];
        usedAccounts.add(acc.id);
        await stopWarpExit(c.port).catch(()=>{});
        const ex = await startWarpExit({ accountFile: acc.file, accountId: acc.id, port: c.port, waitMs: 4000, retries: 0, endpoint: nextEndpoint(), connectPort: nextConnectPort() });
        if (!ex || !ex.ready) continue;
        const seg = await segOfProxy(ex.proxy, 6000).catch(()=> '');
        if (!seg) continue;
        c.proxy = ex.proxy; c.account = acc.id; c.accountId = acc.id; c.file = acc.file; c.seg = seg;
        got = true;
      }
      if (!got) { c.kind = 'network'; c.checkedAt = Date.now(); return false; }
      // 重抽后确认这条能不能用（usable 才算命中；notext 已在 probeExit 内重试两次）。
      await probeAndRecord(c);
      return true;
    } catch { return false; }
  };
  for (let round = 0; round < 10; round += 1) {
    if (Date.now() > deadlineAt) break;
    const seenA = new Set();
    const aSegs = new Set();
    const toRedraw = [];
    const dupA = [];
    const dupB = [];
    const crossB = [];
    const notUsable = [];
    // A 批：非 usable（quota/model/network）/ 空桶 / 批内撞的，一律重抽（后出现的）。
    for (const c of aItems) {
      if (c.kind !== 'usable') { notUsable.push(c); toRedraw.push(c); continue; }
      const sg = String(c.seg || '').toLowerCase();
      if (!sg) { toRedraw.push(c); continue; }
      if (seenA.has(sg)) { dupA.push(c); toRedraw.push(c); continue; }
      seenA.add(sg);
      aSegs.add(sg);
    }
    // B 批：非 usable / 空桶 / 批内撞 / 与 A 跨批撞的，一律重抽。
    const seenB = new Set();
    for (const c of bItems) {
      if (c.kind !== 'usable') { notUsable.push(c); toRedraw.push(c); continue; }
      const sg = String(c.seg || '').toLowerCase();
      if (!sg) { toRedraw.push(c); continue; }
      if (seenB.has(sg)) { dupB.push(c); toRedraw.push(c); continue; }
      if (aSegs.has(sg)) { crossB.push(c); toRedraw.push(c); continue; }
      seenB.add(sg);
    }
    if (!toRedraw.length) break;
    // 阶段② 已判定整批 quota 时，阶段③ 不要再把 20 条全部 stop 重抽一遍。
    if (toRedraw.length === collected.length && toRedraw.every((c) => c.kind === 'quota')) {
      const resetMs = Math.max(...toRedraw.map((c) => Number(c.resetInMs) || 0));
      const mins = resetMs > 0 ? Math.ceil(resetMs / 60000) : 0;
      blog(`两阶段起通道：阶段③ 全部额度用完，${mins ? `${mins} 分钟后重置` : '等待额度重置'}，停止重抽`);
      break;
    }
    const why = [];
    if (notUsable.length) why.push(`不可用 ${notUsable.length}`);
    if (dupA.length) why.push(`A 批内 ${dupA.length}`);
    if (dupB.length) why.push(`B 批内 ${dupB.length}`);
    if (crossB.length) why.push(`跨批 ${crossB.length}`);
    blog(`两阶段起通道：阶段③ 第 ${round + 1} 轮，${toRedraw.length} 条需重抽（${why.join(' · ') || '空桶'}）`);
    await Promise.all(toRedraw.map(redrawOne));
  }

  // 阶段④：上锁（锁平衡 = 20 个互不相同的 /64 且全部连得上）
  const aPorts = aItems.map((c) => c.port);
  const bPorts = bItems.map((c) => c.port);
  markBatch('active', aPorts, { segs: aItems.map((c) => c.seg || ''), accounts: aItems.map((c) => c.account) });
  markBatch('standby', bPorts, { segs: bItems.map((c) => c.seg || ''), accounts: bItems.map((c) => c.account) });
  const aSegArr = aItems.map((c) => String(c.seg || '').toLowerCase()).filter(Boolean);
  const bSegArr = bItems.map((c) => String(c.seg || '').toLowerCase()).filter(Boolean);
  const setA = new Set(aSegArr);
  const cross = bSegArr.filter((sg) => setA.has(sg));
  const dupA = aSegArr.length - setA.size;
  const dupB = bSegArr.length - new Set(bSegArr).size;
  // 上锁条件 = 撞桶归零 + 每条 deepseek 都 usable（quota/model/network 都不行）。
  // 额度按 /64 分桶，抽到有额度的桶才算「这 20 条真的能打」。
  const notUsable = [...aItems, ...bItems].filter((c) => c.kind !== 'usable').length;
  const totalBad = dupA + dupB + cross.length + notUsable;
  blog(`两阶段起通道：A ${aPorts.length} 条（批内撞 ${dupA}）/ B ${bPorts.length} 条（批内撞 ${dupB}），跨批撞 ${cross.length} 个，不可用 ${notUsable} 条`);
  if (totalBad) {
    blog(`两阶段起通道：阶段③ 仍有 ${totalBad} 处未达标（A 批内 ${dupA} · B 批内 ${dupB} · 跨批 ${cross.length} · 不可用 ${notUsable}），未达锁平衡`);
  }
  const finalPorts = [...aPorts, ...bPorts];
  if (finalPorts.length >= want && totalBad === 0) {
    const rec = lockRedraw(`这一批 ${finalPorts.length} 个出口 IP 互不重复且全部 usable（两阶段完成，锁平衡）`, finalPorts);
    blog(`重抽上锁：${rec.ports.length} 条出口 IP 互不重复且全部 usable，两阶段起通道完成 [${rec.ports.join(',')}]`);
    onLog({ kind: 'lock', text: `AB 批无重复 IP 且全部 usable，达到锁平衡（${rec.ports.length} 条）` });
  } else {
    blog(`两阶段起通道：未达锁平衡（${finalPorts.length}/${want}，撞桶 ${dupA + dupB + cross.length} · 不可用 ${notUsable}），不上锁`);
  }
  return {
    ok: aPorts.length > 0,
    active: aPorts.map((p) => `socks5://127.0.0.1:${p}`),
    standby: bPorts.map((p) => `socks5://127.0.0.1:${p}`),
    batches: { active: aPorts, standby: bPorts },
  };
}

export async function dualBatchSetup(opts = {}) {
  // TWO_PHASE_ROUTE_V1：起通道（lockAtEnd && freshRound）走两阶段清晰流程。
  // 旧逻辑只保留给补批/换批补第三批（它们不传这两个标志）。
  if (opts.lockAtEnd && opts.freshRound) {
    return twoPhaseSetup(opts);
  }
  // CURSOR_WRAP_V1（m18863）：换批时如果上一批已经是池尾，这里要从第 1 个账号重新开始。
  if (opts.fromStart) {
    try {
      writeAccountCursor(0, readAccountCycle());
      blog('补批：从账号池第 1 个账号重新开始');
    } catch { /* ignore */ }
  }
  const perBatch = Math.max(1, Math.min(Number(opts.perBatch) > 0 ? Number(opts.perBatch) : 2, 10));
  const probeExit = opts.probeExit;
  if (typeof probeExit !== 'function') return { ok: false, reason: 'no-probe', active: [], standby: [] };
  const rt = readRuntime();
  // 两批共用同一个绝对截止时刻，免得一批吃到饱、另一批没时间。
  const deadlineAt = Number(opts.deadlineAt) > 0 ? Number(opts.deadlineAt) : Date.now() + Math.max(10000, Number(rt.setupBudgetMs) || 45000);
  const mid = Math.floor((deadlineAt - Date.now()) / 2);
  const firstDeadline = Date.now() + Math.max(8000, mid);
  // BATCH_DEDUPE_V1（m18203）：双缓冲的去重是**跨批**的 ——
  //   · 不同账号抽到的 /64 有可能重复，而重复的 /64 就是同一个额度桶；
  //     两批共用一个桶时，「第二批备好」是假的（第一批额度一没，第二批一起没）。
  //   · 所以两批必须共用同一个 usedSegs 集合：第二批抽到第一批用过的 /64
  //     会当场关掉重抽（runOneExit 里的撞桶分支），抽到互不相同的才留下。
  //   · 同时第二批不挑第一批用过的账号（skipAccounts）—— 一批一个号。
  // 这既是「去重」，也是「保证每一批的出口 IP 的 deepseek 全都连得上」的前提：
  // 撞桶的隧道探出来必然是 quota，留着它这批就永远算不上「全打通」。
  // skipSegs：上一批（或刚下台那批）已经占用的 /64 —— 第三批要把它们也算成「用过」，
  // 否则补起来的新一批可能又抽到同一个桶。BATCH_DEDUPE_V1（m18203）
  const sharedSegs = new Set((Array.isArray(opts.skipSegs) ? opts.skipSegs : []).map(String).filter(Boolean));
  // RUNNING_SEGS_V1：正在跑的隧道（多半是 A 批）的 /64 也必须算「已占用」——
  // 补第三批时如果只传了 skipSegs（刚上台那批），在跑的另一批就会被漏掉。
  //
  // FRESH_ROUND_SEGS_V1：「起通道」是第 1 轮，**不该**跟任何在跑出口去重。
  // 用户口径：「每次启通道意味着账号池轮数重置为第一批，也就不会有去重，
  // 因为它是第一批」。原来的无条件吸收，让「全新起一批」退化成了「接着上一轮回填」：
  // 新批要先跟旧批 10~20 个 /64 撞一轮、反复换账号重抽，既慢又不是第 1 轮。
  // opts.freshRound=true 时跳过这一段（调用方已先停掉旧隧道）。
  if (!opts.freshRound) {
    for (const r of warpStatus().running) {
      const sg = String(segOfPort(r.port) || '').toLowerCase();
      if (sg) sharedSegs.add(sg);
    }
  }
  const grow = async (want, deadlineAtInner, skipAccounts) => {
    // BATCH_LANES_V1（m18203）：「一批」的宽度必须够 —— lanes 是并发试几个账号，
    // exitsPerAccount 是每个账号开几条隧道。一批要 N 条出口时，需要
    // ceil(N / exitsPerAccount) 个账号的机会；lanes 给少了（原来固定 6）时，
    // 撞桶重抽一轮就把窗口吃满，抽到 0 条很常见。
    const lanesForBatch = Math.max(
      4,
      Math.min(Number(rt.exitLanes) || 6, 12),
      Math.ceil(want / Math.max(1, Number(rt.exitsPerAccount) || 1)) + 2,
    );
    const r = await farmWarpAccounts({
      want,
      maxTries: Math.max(8, want * 6),
      lanes: lanesForBatch,
      exitsPerAccount: rt.exitsPerAccount,
      deadlineAt: deadlineAtInner,
      probeExit,
      onLog: opts.onLog,
      signal: opts.signal,
      _usedSegs: sharedSegs,
      skipAccounts,
      accountFilter: opts.accountFilter,
    });
    // 只统计这一批真正起来的账号（runAccount 里可能试过好几个号才凑够）。
    const accs = [];
    for (const x of r.exits || []) {
      const id = String((x && x.account) || '');
      if (id && !accs.includes(id)) accs.push(id);
    }
    return { ports: (r.exits || []).map((x) => Number(x.port)).filter(Boolean), accs };
  };
  // 第三批补位时（skipAccounts 非空 = 只有一批要补），直接当「备好那批」补。
  const seedAccs = (Array.isArray(opts.skipAccounts) ? opts.skipAccounts : []).map(String).filter(Boolean);
  // DUAL_PARALLEL_V1（m18820）：两批**并行**起，不串行。
  // 原来 await grow(A) 再 await grow(B)，A 批就把整个预算吃掉了 ——
  // 实测 45 秒预算下 A 抽到 1 条、B 批 0 条（时间用完了），双缓冲等于没有。
  // 并行之后两批共享同一个截止时刻，各自有机会。
  //
  // 账号不强制错开：同账号开多条隧道本来就是设计的一部分（exitsPerAccount），
  // 而且不同隧道拿到的 /64 不同，去重是按 /64 走的，靠 sharedSegs 就够。
  const [a, b] = seedAccs.length
    ? [await grow(perBatch, deadlineAt, seedAccs), { ports: [], accs: [] }]
    : await Promise.all([
      grow(perBatch, deadlineAt, []),
      grow(perBatch, deadlineAt, []),
    ]);
  // SEED_SLOT_V1（m18960）：补批（skipAccounts 非空）时，grow 出来的其实是
  // **备用那批**，不是 A 批。原来一律塞进 activePorts，导致：
  //   · 返回值里 active = 新补的那批、standby = 空（调用方看到「备批 0 条」）；
  //   · markBatch 靠 seedAccs.length 才勉强写对位置。
  // 这里直接交换，让 activePorts/standbyPorts 名副其实。
  const seeded = seedAccs.length > 0;
  const activePorts = seeded ? [] : a.ports;
  const standbyPorts = seeded ? a.ports : b.ports;
  // 兜底校验：万一上游逻辑漏了（比如探 /64 全超时、seg 为空），这里再按现有
  // exit-state 对一遍 —— 同一 /64 的两条只留一条，绝不把撞桶的当「备好」。
  //
  // DEDUPE_REDRAW_V1（m18622）：撞桶的那条**先重抽，抽不到才剔掉**。
  // 用户原话：「假如说第二批出现了与第一批相同的出口IP触发去重机制时也要进行重抽操作，
  // 所以我之前说第二批重抽机制失效的说法是错误的，当然，这是一种特殊情况」。
  // 重抽靠关掉重开换一个 /64，账号不消耗；只有重抽也没抽到新桶时才真正扔掉。
  const segMap = new Map();          // seg -> port（本轮已占用的桶）
  const portSeg = new Map();         // port -> seg（这条出口当前落在哪个桶）
  const portOwner = new Map();       // port -> accountId（重抽时用哪个号）
  for (const p of activePorts) portOwner.set(p, a.accs[0] || '');
  for (const p of standbyPorts) portOwner.set(p, b.accs[0] || '');
  // BATCH_DEDUPE_V1 的 sharedSegs 也要算进来：那是「上一批用过的桶」，
  // 复核时不能只跟本批两两比。
  for (const sg of sharedSegs) if (!segMap.has(sg)) segMap.set(sg, 0);
  // DEDUPE_GRACE_V1（m18890）：兜底去重**不能借用批次预算**。
  // 原来 dedupeDeadline = deadlineAt，而兜底复核恰恰是在批次预算用完之后才跑到，
  // 于是 redrawForDedupe 第一次检查就「预算到点」返回 ok:false，
  // 把刚抽出来的、本来好好的可用出口当成撞桶废品移出这批 ——
  // 日志里「重抽 0 次仍撞桶（预算到点），移出这批」然后「A 批 0 条」就是这么来的。
  // 去重只是收尾校验，给它独立的宽限窗口，且**预算到点时不允许删东西**。
  const dedupeDeadline = Date.now() + 20000;
  // DEDUPE_PARALLEL_V1（m18930）：兜底去重改成**两阶段并行**。
  // 原来是 for 循环里 await segOfProxy + await redrawForDedupe —— 串行。
  // 一条撞桶的重抽 = 关隧道 + 开隧道 + 复探 ≈ 7 秒，20 秒宽限只够 3 次，
  // 而同时撞桶的往往有六七条，于是日志里一排「去重宽限到点，先保留」，
  // 去重实际上没做完（两批留下了重复 /64）。
  // 现在：① 并行探全部端口；② 把撞桶的那几条**同时**重抽；③ 汇总复核。
  const allPorts = [...activePorts, ...standbyPorts];
  const probeOne = async (p) => {
    try { return String((await segOfProxy('socks5://127.0.0.1:' + p, 6000)) || '').toLowerCase(); }
    catch { return ''; }
  };
  const segList = await Promise.all(allPorts.map(probeOne));
  const segOf = new Map();
  allPorts.forEach((p, i) => segOf.set(p, segList[i]));

  // ② 先到先得地占桶，找出撞桶的
  const collisions = [];
  for (const p of allPorts) {
    const seg = segOf.get(p);
    if (!seg) { portSeg.set(p, ''); continue; }
    if (!segMap.has(seg)) { segMap.set(seg, p); portSeg.set(p, seg); continue; }
    collisions.push({ port: p, seg, keep: segMap.get(seg) });
  }
  if (collisions.length) {
    blog('双缓冲去重：' + collisions.length + ' 条撞桶，并发重抽');
    // ACCOUNT_SWAP_REDRAW_V1：新一轮重抽，清空本批换过的账号记录。
    usedAccountsInRedraw.clear();
    const occupied = new Set([...segMap.keys()].filter(Boolean));
    const results = await Promise.all(collisions.map((c) => redrawForDedupe({
      port: c.port,
      seg: c.seg,
      accountId: portOwner.get(c.port) || '',
      usedSegs: occupied,
      maxTries: 8,
      deadlineAt: dedupeDeadline,
      onLog: opts.onLog,
    }).catch(() => ({ ok: false, timeout: true, tries: 0, why: '异常' }))));

    collisions.forEach((c, i) => {
      const rd = results[i];
      if (rd.ok && rd.seg && !segMap.has(rd.seg)) {
        segMap.set(rd.seg, c.port);
        sharedSegs.add(rd.seg);
        portSeg.set(c.port, rd.seg);
        blog('双缓冲去重：' + c.port + ' 重抽成功，换成 /64 ' + rd.seg);
        return;
      }
      // 没换到桶：保留这条（可用出口不能白扔），并把「重复」如实记下来。
      portSeg.set(c.port, c.seg);
      blog('双缓冲去重：' + c.port + ' 未换到新桶（' + (rd.why || '重抽用完') + '），保留（/64 ' + c.seg + ' 与 ' + c.keep + ' 相同）');
    });
  }
  const segsOf = (ports) => ports.map((p) => portSeg.get(p) || '').filter(Boolean);
  if (activePorts.length) {
    markBatch('active', activePorts, { segs: segsOf(activePorts), accounts: a.accs });
  }
  if (standbyPorts.length) {
    // SEED_SLOT_V1：补批时备用那批来自 a（seed 分支），账号也记 a.accs。
    markBatch('standby', standbyPorts, { segs: segsOf(standbyPorts), accounts: seeded ? a.accs : b.accs });
  }
  blog(`双缓冲去重：两批共占 ${new Set([...portSeg.values()].filter(Boolean)).size} 个互不相同的 /64`);
  blog(`双缓冲：A 批 ${activePorts.length} 条 [${activePorts.join(',')}] / B 批 ${standbyPorts.length} 条 [${standbyPorts.join(',')}]`);
  // LOCK_AT_END_V1：**上锁必须在这里 —— 去重完成、markBatch 登记完之后**。
  // 但只有「起通道」才上锁（opts.lockAtEnd === true）。补批 / 换批补第三批
  // 只是补缺，不该重写锁 —— 否则补批一跑又把锁从 20 条改写/拆掉，循环萎缩。
  //
  // 用户架构：「去重的目的（每批不同 /64）达到 + 重抽的目的（每批都可用）达到
  // → 上锁 → 之后停止一切重抽去重机制」。
  // 原来锁在 runAccount 内部上（起通道中途），那时去重还没做、批次还没登记，
  // 而且上锁后去重 redrawForDedupe 一 stopWarpExit 就 unlockRedrawPort 把锁拆了，
  // 锁形同虚设。现在锁在 dualBatchSetup 的**终点**上。
  //
  // LOCK_LOOP_V1：**探测→quota就换账号重抽→再探测，循环直到全 usable 才上锁**。
  //
  // 实测（当前 colo）：换账号抽 /64，deepseek 可用率约 45%。一次探测必然凑不齐
  // 20 条全 usable，所以「探一次不上锁」等于永远上不了锁。用户要求：
  // 「探测模型要反复开启直到上锁」。
  //
  // 所以这里循环：找出不是 usable 的端口 → runtimeRedrawExit 换账号重抽 →
  // 再探 → 直到全部 usable 或超过轮数上限（防死循环）。
  if (opts.lockAtEnd && (activePorts.length || standbyPorts.length)) {
    const finalPorts = [...activePorts, ...standbyPorts].map(Number).filter(Boolean);
    if (finalPorts.length) {
      // 轮数上限：deepseek 可用率 45%，20 条全 usable 大概需要几轮重抽。
      // 设 6 轮，每轮把 quota 的换掉，理论上能逼近全 usable；到顶仍不齐就放弃上锁，
      // 交给换批/下一次起通道再试（绝不无限循环）。
      const MAX_LOCK_ROUNDS = 6;
      let locked = false;
      for (let round = 0; round < MAX_LOCK_ROUNDS && !locked; round += 1) {
        // 探测当前所有端口
        const badPorts = [];
        await Promise.all(finalPorts.map(async (p) => {
          try {
            const pr = await probeExit(`socks5://127.0.0.1:${p}`);
            const k = pr && pr.kind ? pr.kind : 'network';
            markExitState(p, { kind: k, ms: (pr && pr.ms) || 0, resetInMs: (pr && pr.resetInMs) || 0 });
            if (k !== 'usable') badPorts.push(p);
          } catch { markExitState(p, { kind: 'network' }); badPorts.push(p); }
        }));
        if (!badPorts.length) {
          if (portsAllUsable(finalPorts)) {
            const rec = lockRedraw('这一批全部出口都能连上 deepseek flash（去重+重抽完成）', finalPorts);
            blog(`重抽上锁：${rec.ports.length} 条出口全部可用，去重+重抽完成，停止一切重抽去重 [${rec.ports.join(',')}]`);
            opts.onLog?.({ kind: 'lock', text: `全部打通，关掉重抽（${rec.ports.length} 条）` });
            locked = true;
          }
          break;
        }
        if (round === MAX_LOCK_ROUNDS - 1) break;
        // 把不是 usable 的换账号重抽（runtimeRedrawExit 已实现换账号+探测）。
        blog(`上锁前重抽：${badPorts.length} 条不是 usable，换账号重抽（第 ${round + 1} 轮）`);
        await Promise.all(badPorts.map(async (p) => {
          try {
            const own = String(segOfPort(p) || '').toLowerCase();
            const segs = [...new Set(finalPorts.map((x) => String(segOfPort(x) || '').toLowerCase()).filter(Boolean))];
            const usedSegs = own ? segs.filter((sg) => sg !== own) : segs;
            await runtimeRedrawExit({
              port: p,
              probeExit,
              swapLimit: 10,
              waitMs: 12000,
              usedSegs,
            });
          } catch { /* ignore */ }
        }));
      }
    }
  }
  return {
    ok: (seeded ? standbyPorts.length : activePorts.length) > 0,
    active: activePorts.map((p) => `socks5://127.0.0.1:${p}`),
    standby: standbyPorts.map((p) => `socks5://127.0.0.1:${p}`),
    batches: { active: activePorts, standby: standbyPorts },
  };
}
