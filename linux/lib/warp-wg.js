/**
 * WARP_WG_V2：用 WireGuard(UDP) 起 WARP 出口，并套上「起通道」那套双缓冲。
 *
 * V1 只是一次性起 N 条平铺出口；V2 把 warp-egress 里起通道的结构搬过来：
 *   · 双缓冲   active 批（在用，28901-28908）+ standby 批（备好，28911-28914）。
 *              active 可用数掉到一半以下，standby 立刻上台，再补一批备好。
 *   · 去重      两批共用一个 endpoint 集合和出口 /24 集合：不重复钉同一 endpoint，
 *              出口 IP 撞了只标 dupIp（CF 的 NAT 让换 endpoint 也常落同一 /24，
 *              硬拒就凑不够条数）。colo / 出口 IP 记录在每条上供面板看。
 *   · 重抽      某条端口死了，换账号 + 换 endpoint 重起；重抽有粘性锁，
 *              打通一条就解锁，不会在同一条上反复烧账号。
 *   · 起通道    默认只把 active 批真跑起来（每条 mihomo 约 30MB，两批都跑会顶到
 *              Android 低内存线）；standby 批先注册好账号 + 写好配置，换批时
 *              并发拉起（8 条约 10 秒）。要两批都常驻时传 startStandby=true。
 *
 * 出口仍然登记为静态 socks 出口（static-exits.json），池子/面板不用改判定逻辑。
 */
import os from 'node:os';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const WG_DIR = path.join(ROOT, '.warp', 'wg');
const STATE_PATH = path.join(WG_DIR, 'state.json');
const LOCK_PATH = path.join(WG_DIR, 'cycle.lock');
const STATIC_PATH = path.join(ROOT, '.warp', 'static-exits.json');
const WARP_PUB = 'bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=';
// COLO_POOL_V1：候选 endpoint 取自 bepass-org/warp-plus 的 WarpPrefixes/WarpPorts
// （github.com/bepass-org/warp-plus · warp/endpoint.go）。实测同一 endpoint 下所有
// 账号共享一个出口 IP（CF 侧 NAT），所以「换 IP」只能靠钉不同 endpoint 落不同 colo。
const WARP_PREFIXES = ['162.159.192', '162.159.195', '188.114.96', '188.114.97', '188.114.98', '188.114.99'];
const WARP_PORTS = [2408, 500, 1701, 4500];
const FALLBACK_EP = ['162.159.192.1', 2408];
function endpointPool() {
  const out = [];
  // 前缀放在内层：相邻端口先跨前缀，保证相邻出口落不同 colo 的概率最大。
  for (const port of WARP_PORTS) {
    for (const prefix of WARP_PREFIXES) {
      for (const host of [1, 2]) out.push([`${prefix}.${host}`, port]);
    }
  }
  return out;
}
const ENDPOINTS = endpointPool();
const ACTIVE_BASE = 28901;
const STANDBY_BASE = 28911;
const MAX_PER_BATCH = 10;
const DEFAULT_ACTIVE = 8;
const DEFAULT_STANDBY = 4;

function mihomoBin() {
  const cands = [
    process.env.EAGENT_MIHOMO || '',
    path.join(ROOT, '.warp', 'mihomo', 'mihomo'),
    path.join(os.homedir(), 'workspace', 'mihomo', 'mihomo'),
    '/usr/local/bin/mihomo',
  ].filter(Boolean);
  for (const p of cands) { try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* next */ } }
  return '';
}

const epKey = (ep) => (Array.isArray(ep) ? `${ep[0]}:${ep[1]}` : '');
const ipKey = (ip) => { const p = String(ip || '').split('.'); return p.length === 4 ? p.slice(0, 3).join('.') : String(ip || ''); };

function readState() {
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch { /* ignore */ }
  // V1 迁移：旧文件只有一个 exits 平铺数组，当成 active 批读进来。
  if (raw && Array.isArray(raw.exits) && !raw.active) {
    return { version: 2, active: { id: 'migrated', at: Date.now(), exits: raw.exits }, standby: null, locked: {}, bad: [] };
  }
  return {
    version: 2,
    active: raw && raw.active && Array.isArray(raw.active.exits) ? raw.active : null,
    standby: raw && raw.standby && Array.isArray(raw.standby.exits) ? raw.standby : null,
    locked: raw && raw.locked && typeof raw.locked === 'object' ? raw.locked : {},
    bad: raw && Array.isArray(raw.bad) ? raw.bad.slice(-200) : [],
  };
}

function writeState(st) {
  fs.mkdirSync(WG_DIR, { recursive: true });
  fs.writeFileSync(STATE_PATH, JSON.stringify(st, null, 1));
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function portOpen(port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = (ok) => { try { s.destroy(); } catch { /* ignore */ } resolve(ok); };
    s.setTimeout(timeoutMs);
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });
}

async function registerOnce() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const pub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
  const pri = privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32).toString('base64');
  const res = await fetch('https://api.cloudflareclient.com/v0i1909051800/reg', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'okhttp/3.12.1', 'CF-Client-Version': 'a-6.11-2223' },
    body: JSON.stringify({ key: pub, install_id: '', fcm_token: '', tos: '2021-09-14T00:00:00.000Z', model: 'PC', serial_number: '', locale: 'en_US' }),
    signal: AbortSignal.timeout(20000),
  });
  const txt = await res.text();
  if (res.status !== 200) throw Object.assign(new Error(`注册失败 HTTP ${res.status}`), { status: res.status, body: txt.slice(0, 80) });
  const c = JSON.parse(txt).result.config;
  const cid = c.client_id || '';
  return {
    pri,
    v4: String((c.interface && c.interface.addresses && c.interface.addresses.v4) || '').split('/')[0],
    reserved: cid ? [...Buffer.from(cid, 'base64').subarray(0, 3)] : [0, 0, 0],
  };
}

/** 注册一个新 WARP 设备；429/5xx 是 Cloudflare 限流，退避重试。 */
async function registerAccount() {
  let last = null;
  for (let i = 0; i < 5; i += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return await registerOnce();
    } catch (e) {
      last = e;
      const st = Number(e && e.status) || 0;
      if (st !== 429 && st < 500 && st !== 0) break;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 6000 + i * 4000));
    }
  }
  throw last || new Error('注册失败');
}

function ipv6RouteUsable(server) {
  try {
    const r = spawnSync('ip', ['-6', 'route', 'get', String(server)], { stdio: 'ignore', timeout: 2000 });
    return r.status === 0;
  } catch { return false; }
}

function loadUpstream() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(WG_DIR, 'upstream.json'), 'utf8'));
    if (!j || j.enabled === false || !j.proxy || !j.proxy.type) return null;
    // UPSTREAM_V6_ROUTE_V1：配置写的是 IPv6 入口，但当前网络只有 IPv6 地址、
    // 没有 IPv6 默认路由时，挂上去只会 network unreachable，直接当没配。
    const server = String(j.proxy.server || '').replace(/^\[|\]$/g, '');
    if (server.includes(':') && !ipv6RouteUsable(server)) return null;
    return j;
  } catch { return null; }
}

function yamlValue(v) {
  const s = String(v);
  return /^[A-Za-z0-9_.:@/-]+$/.test(s) ? s : JSON.stringify(s);
}

// WARP_CHAIN_V1：UDP 到 WARP 被拦时，把 WG 出站挂到一条能用的上游代理后面
// （mihomo 的 dialer-proxy）。这样 WG 的 UDP 包都从上游隧道里出去，CF 那头
// 看到的来源 IP 变了，出口 colo 也跟着变。
function configText(port, acct, ep, upstream) {
  const up = upstream && upstream.proxy ? upstream.proxy : null;
  const head = [
    `mixed-port: ${port}`,
    'allow-lan: false',
    `ipv6: ${up && upstream.ipv6 ? 'true' : 'false'}`,
    'mode: rule',
    'log-level: warning',
    'dns:',
    '  enable: true',
    '  enhanced-mode: normal',
    '  ipv6: false',
    "  nameserver: ['https://dns.alidns.com/dns-query', 'https://1.1.1.1/dns-query']",
    "  proxy-server-nameserver: ['223.5.5.5']",
    'proxies:',
  ];
  if (up) {
    head.push(`  - name: ${yamlValue(up.name)}`);
    for (const [k, v] of Object.entries(up)) {
      if (k === 'name') continue;
      head.push(`    ${k}: ${typeof v === 'number' ? v : yamlValue(v)}`);
    }
  }
  head.push(
    '  - name: wg',
    '    type: wireguard',
    `    server: ${yamlValue(ep[0])}`,
    `    port: ${ep[1]}`,
    `    ip: ${acct.v4}/32`,
    `    private-key: ${yamlValue(acct.pri)}`,
    `    public-key: ${WARP_PUB}`,
    `    reserved: [${acct.reserved.join(', ')}]`,
    '    udp: true',
    '    mtu: 1280',
  );
  if (up) head.push(`    dialer-proxy: ${yamlValue(up.name)}`);
  head.push('rules:', '  - MATCH,wg', '');
  return `${head.join('\n')}`;
}

function probeSocks(port, timeoutSec = 8) {
  return new Promise((resolve) => {
    const ch = spawn('curl', ['-s', '-m', String(timeoutSec), '--socks5-hostname', `127.0.0.1:${port}`, '-o', '/dev/null', '-w', '%{http_code}', 'http://www.gstatic.com/generate_204']);
    let out = '';
    ch.stdout.on('data', (d) => { out += String(d); });
    ch.on('error', () => resolve(''));
    ch.on('exit', () => resolve(String(out).trim()));
  });
}

/** 读出这条隧道实际落到的 Cloudflare 机房（colo）和出口 IP。 */
function probeColoTry(port, url, timeoutSec) {
  return new Promise((resolve) => {
    const ch = spawn('curl', ['-s', '-m', String(timeoutSec), '--socks5-hostname', `127.0.0.1:${port}`, url]);
    let out = '';
    ch.stdout.on('data', (d) => { out += String(d); });
    ch.on('error', () => resolve({ colo: '', exitIp: '' }));
    ch.on('exit', () => resolve({
      colo: (String(out).match(/^colo=(.*)$/m) || [])[1] || '',
      exitIp: (String(out).match(/^ip=(.*)$/m) || [])[1] || '',
    }));
  });
}

// COLO_RETRY_V1：trace 站偶发超时（实测两条里有条空手），换备用地址再试一轮，
// 免得一条出口因为「不知道 colo」被当成不能去重、也不能和备批比较。
async function probeColo(port, timeoutSec = 10) {
  const urls = ['https://www.cloudflare.com/cdn-cgi/trace', 'http://cp.cloudflare.com/cdn-cgi/trace', 'https://1.1.1.1/cdn-cgi/trace'];
  for (let round = 0; round < 2; round += 1) {
    for (const url of urls) {
      // eslint-disable-next-line no-await-in-loop
      const r = await probeColoTry(port, url, timeoutSec);
      if (r.colo) return r;
    }
  }
  return { colo: '', exitIp: '' };
}

async function startOne(port, acct, pinned, upstream) {
  const bin = mihomoBin();
  if (!bin) throw new Error('找不到 mihomo 可执行文件');
  const dir = path.join(WG_DIR, `e${port}`);
  fs.mkdirSync(dir, { recursive: true });
  let lastErr = '';
  // 先试钉住的 endpoint（为了换 colo），失败再退回已知可用的那个。
  const tries = pinned && (pinned[0] !== FALLBACK_EP[0] || pinned[1] !== FALLBACK_EP[1]) ? [pinned, FALLBACK_EP] : [FALLBACK_EP];
  // 上代理链时握手是「WG 套 WG」，一次不通常见，多试两轮。
  const rounds = upstream ? 3 : 1;
  for (let round = 0; round < rounds; round += 1) {
    for (const ep of tries) {
      fs.writeFileSync(path.join(dir, 'config.yaml'), configText(port, acct, ep, upstream));
      const log = fs.openSync(path.join(dir, 'mihomo.log'), 'a');
      // eslint-disable-next-line no-await-in-loop
      const p = spawn(bin, ['-d', dir, '-f', path.join(dir, 'config.yaml')], { detached: true, stdio: ['ignore', log, log] });
      p.unref();
      let up = false;
      for (let i = 0; i < 30; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        if (await portOpen(port)) { up = true; break; }
        // eslint-disable-next-line no-await-in-loop
        await new Promise((r) => setTimeout(r, 200));
      }
      if (up) {
        // eslint-disable-next-line no-await-in-loop
        const code = await probeSocks(port, upstream ? 22 : 15);
        if (code === '204') return p.pid;
        lastErr = `${ep[0]}:${ep[1]} 隧道不通（${code || '超时'}）`;
      } else {
        lastErr = `${ep[0]}:${ep[1]} 端口没起来`;
      }
      try { process.kill(p.pid, 'SIGKILL'); } catch { /* ignore */ }
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 600));
    }
  }
  throw new Error(`mihomo 端口 ${port} 起不来：${lastErr}`);
}

function killPort(rec) {
  try { process.kill(Number(rec && rec.pid), 'SIGKILL'); } catch { /* ignore */ }
}

function batchId(tag) { return `${tag}-${Date.now()}-${crypto.randomUUID().slice(0, 4)}`; }

/** 两批共用的去重集合：出口 /24 + endpoint。colo 只记录展示，不参与去重。 */
function dedupeOf(st) {
  const colos = new Set();
  const ips = new Set();
  const eps = new Set();
  for (const b of [st.active, st.standby]) {
    for (const e of (b && b.exits) || []) {
      if (e.colo) colos.add(String(e.colo));
      if (e.exitIp) ips.add(ipKey(e.exitIp));
      const k = epKey(e.ep);
      if (k) eps.add(k);
    }
  }
  for (const k of st.bad || []) eps.add(String(k));
  return { colos, ips, eps };
}

function pickEndpoint(dd) {
  for (const ep of ENDPOINTS) if (!dd.eps.has(epKey(ep))) return ep;
  return null;
}

/**
 * 在指定端口上抽一条「没被两批用过」的出口：换账号、换 endpoint，
 * 起来后探 colo/IP，撞了别的出口就换 endpoint 重抽（最多 3 次）。
 */
async function drawExit(port, dd, upstream, { timeoutSec = 15 } = {}) {
  let lastErr = '';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const ep = pickEndpoint(dd);
    if (!ep) { dd.eps.clear(); continue; }
    dd.eps.add(epKey(ep));
    try {
      // eslint-disable-next-line no-await-in-loop
      const acct = await registerAccount();
      // eslint-disable-next-line no-await-in-loop
      const pid = await startOne(port, acct, ep, upstream);
      // eslint-disable-next-line no-await-in-loop
      const { colo, exitIp } = await probeColo(port, upstream ? Math.max(timeoutSec, 20) : timeoutSec);
      // DEDUPE_BY_ENDPOINT_V1：真正能去重的是 endpoint（一个 endpoint 一个出口）；
      // CF 的 NAT 会让很多 endpoint 共用同一个出口 /24（实测换 3 个仍是
      // 104.28.227.x），所以出口 IP 重复只标注 dupIp，不因此拒绝——否则凑不够条数。
      const dupIp = Boolean(exitIp) && dd.ips.has(ipKey(exitIp));
      if (exitIp) dd.ips.add(ipKey(exitIp));
      if (colo) dd.colos.add(colo);
      return { port, pid, ep, colo, exitIp, dupIp, id: crypto.randomUUID().slice(0, 8), at: Date.now() };
    } catch (e) {
      lastErr = String((e && e.message) || e).slice(0, 120);
      dd.bad = dd.bad || [];
    }
  }
  throw new Error(lastErr || '抽不到可用出口');
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length || 1) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

/** 备批只备账号 + 配置：换批时并发拉起，不在平时白占 30MB×N。 */
async function prepareStandby(ports, dd, upstream) {
  const out = [];
  for (const port of ports) {
    const ep = pickEndpoint(dd);
    if (!ep) break;
    dd.eps.add(epKey(ep));
    try {
      // eslint-disable-next-line no-await-in-loop
      const acct = await registerAccount();
      const dir = path.join(WG_DIR, `e${port}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'config.yaml'), configText(port, acct, ep, upstream));
      out.push({ port, ep, acct, colo: '', exitIp: '', pid: 0, at: Date.now() });
    } catch { /* 单条备不上不影响备批其他条 */ }
  }
  return out;
}

async function startPrepared(rec, dd, upstream) {
  const pid = await startOne(Number(rec.port), rec.acct, rec.ep, upstream);
  const { colo, exitIp } = await probeColo(Number(rec.port), upstream ? 20 : 10);
  const dupIp = Boolean(exitIp) && dd.ips.has(ipKey(exitIp));
  if (exitIp) dd.ips.add(ipKey(exitIp));
  if (colo) dd.colos.add(colo);
  return { ...rec, pid, colo, exitIp, dupIp, at: Date.now() };
}

function clampCount(v, dflt, max = MAX_PER_BATCH) {
  const n = Number(v);
  return Math.max(1, Math.min(max, Number.isFinite(n) && n > 0 ? n : dflt));
}

/**
 * 起 / 补齐 WARP-over-WireGuard 出口（双缓冲）：
 *   active 批先真跑起来（起通道等这个），standby 批注册好账号备着。
 */
export async function ensureWarpWgExits(opts = {}) {
  const count = clampCount(opts.count, DEFAULT_ACTIVE);
  const standbyCount = clampCount(opts.standby, Math.min(DEFAULT_STANDBY, count), MAX_PER_BATCH);
  const startStandby = opts.startStandby === true || process.env.EAGENT_WARP_WG_STANDBY_STARTED === '1';
  // WG_PARALLEL_V1：mihomo 起一条要 3~8 秒，串行起 10 条要一两分钟，
  // 「起通道」等不起。改成并发 3 条一档，谁失败不影响其他条。
  const concurrency = Math.max(1, Math.min(6, Number(opts.concurrency) || 3));
  const deadlineAt = Number(opts.deadlineAt) > 0 ? Number(opts.deadlineAt) : Date.now() + 180000;
  const upstream = loadUpstream();
  let st = readState();

  // FRESH_ROUND_V1：起通道 = 第 1 轮，不继承上一轮的 colo 去重；
  // 但旧进程要先收掉，否则端口被占、去重也把新批挤成第二轮。
  if (opts.freshRound) {
    for (const b of [st.active, st.standby]) for (const e of (b && b.exits) || []) killPort(e);
    st = { version: 2, active: null, standby: null, locked: {}, bad: [] };
    writeState(st);
  }

  const dd = dedupeOf(st);
  const live = [];
  for (const e of (st.active && st.active.exits) || []) {
    // eslint-disable-next-line no-await-in-loop
    if (pidAlive(e.pid) && await portOpen(Number(e.port))) { live.push(e); if (e.colo) dd.colos.add(e.colo); if (e.exitIp) dd.ips.add(ipKey(e.exitIp)); }
    else killPort(e);
  }
  const used = new Set(live.map((e) => Number(e.port)));
  // PORT_ALTERNATE_V1：两批换着用 2890x / 2891x；换批后台上的那批端口正好空出来，
  // 否则新备批会和刚上台的那批抢同一个端口。
  const base = (live[0] && Number(live[0].port) >= STANDBY_BASE) ? STANDBY_BASE : ACTIVE_BASE;
  const otherBase = base === ACTIVE_BASE ? STANDBY_BASE : ACTIVE_BASE;
  const queue = [];
  for (let i = 0; live.length + queue.length < count; i += 1) {
    let port = base + i;
    while (used.has(port)) { i += 1; port = base + i; }
    used.add(port);
    queue.push(port);
  }

  const started = [];
  let failed = 0;
  let lastError = '';
  const worker = async () => {
    while (queue.length) {
      if (Date.now() > deadlineAt) return;
      const port = queue.shift();
      try {
        started.push(await drawExit(port, dd, upstream));
      } catch (e) {
        failed += 1;
        lastError = String((e && e.message) || e).slice(0, 120);
        // WG_FAILFAST_V1：一条都起不来时，别再挨个烧端口 —— 网络把 UDP 也拦了。
        if (started.length === 0 && failed >= Math.max(2, concurrency)) { queue.length = 0; return; }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));

  const activeExits = [...live, ...started];
  let standby = null;
  const keepStandby = (st.standby && st.standby.exits || []).filter((e) => !used.has(Number(e.port)) && !activeExits.some((a) => Number(a.port) === Number(e.port)));
  if (keepStandby.length >= standbyCount) {
    standby = { id: st.standby.id, at: st.standby.at, exits: keepStandby.slice(0, standbyCount) };
  } else {
    const standbyPorts = Array.from({ length: standbyCount }, (_, i) => otherBase + i);
    const prepared = await prepareStandby(standbyPorts, dd, upstream);
    standby = prepared.length ? { id: batchId('s'), at: Date.now(), exits: prepared } : null;
  }
  if (startStandby && standby) {
    const up = [];
    for (const rec of standby.exits) {
      // eslint-disable-next-line no-await-in-loop
      const r = await startPrepared(rec, dd, upstream).catch(() => null);
      if (r) up.push(r);
    }
    if (up.length) standby = { ...standby, exits: up };
    else standby = standby.exits.filter((e) => e.pid);
  }

  st = { ...st, version: 2, active: { id: st.active && st.active.id || batchId('a'), at: Date.now(), exits: activeExits }, standby };
  writeState(st);
  mergeStaticPorts(activeExits.map((e) => Number(e.port)));
  const colos = [...new Set(activeExits.map((e) => e.colo).filter(Boolean))];
  return {
    exits: activeExits,
    started: started.length,
    reused: live.length,
    failed,
    lastError,
    colos,
    active: activeExits.length,
    standby: standby ? standby.exits.length : 0,
  };
}

/**
 * 维护一轮：探活 active → 死的重抽 → 可用掉到一半以下就换批（standby 上台）。
 * 由 startWarpWgCycle 定期调用，也可以在面板上手点。
 */
export async function warpWgCycle(opts = {}) {
  const st = readState();
  const act = st.active;
  if (!act || !act.exits.length) return { active: 0, rotated: false, standby: 0 };
  const count = clampCount(opts.count, act.exits.length);
  const standbyCount = clampCount(opts.standby, DEFAULT_STANDBY);
  const upstream = loadUpstream();
  const dd = dedupeOf(st);

  const probes = await mapLimit(act.exits, 4, async (e) => {
    const alive = pidAlive(e.pid) && await portOpen(Number(e.port));
    const code = alive ? await probeSocks(Number(e.port), 6) : '';
    return { e, ok: code === '204' };
  });
  const alive = probes.filter((p) => p.ok).map((p) => p.e);
  const dead = probes.filter((p) => !p.ok).map((p) => p.e);

  // 换批：可用不到一半，standby 直接上台（先拉起备好的配置）。
  const half = Math.floor(act.exits.length / 2);
  if (alive.length <= half && st.standby && st.standby.exits.length) {
    // 上台批要跟旧 active 的 IP 比的是「空集」——旧批马上要收掉，别把自己的 IP 当重复。
    const pdd = dedupeOf({ active: null, standby: st.standby });
    const promoted = [];
    for (const rec of st.standby.exits) {
      // eslint-disable-next-line no-await-in-loop
      const r = await startPrepared(rec, pdd, upstream).catch(() => null);
      if (r) promoted.push(r);
    }
    if (promoted.length) {
      for (const e of [...dead, ...alive]) killPort(e);
      const exits = promoted.slice(0, count);
      const nextBase = (exits[0] && Number(exits[0].port) >= STANDBY_BASE) ? STANDBY_BASE : ACTIVE_BASE;
      const nextOther = nextBase === ACTIVE_BASE ? STANDBY_BASE : ACTIVE_BASE;
      const prepared = await prepareStandby(
        Array.from({ length: standbyCount }, (_, i) => nextOther + i),
        dedupeOf({ active: { exits }, standby: null }),
        upstream,
      );
      const next = { ...st, active: { id: batchId('a'), at: Date.now(), exits }, standby: prepared.length ? { id: batchId('s'), at: Date.now(), exits: prepared } : null };
      writeState(next);
      mergeStaticPorts(exits.map((e) => Number(e.port)));
      return { active: exits.length, rotated: true, standby: prepared.length, promoted: promoted.length, retired: dead.length + alive.length };
    }
  }

  // 重抽：死掉的端口换账号 + 换 endpoint（粘性锁防止同一条反复烧）。
  const locked = st.locked || {};
  let redrawn = 0;
  for (const e of dead) {
    const port = Number(e.port);
    if (locked[String(port)] && Date.now() - Number(locked[String(port)]) < 5 * 60 * 1000) continue;
    try {
      // eslint-disable-next-line no-await-in-loop
      const rec = await drawExit(port, dd, upstream);
      const idx = act.exits.findIndex((x) => Number(x.port) === port);
      if (idx >= 0) act.exits[idx] = rec;
      delete locked[String(port)];
      redrawn += 1;
    } catch {
      killPort(e);
      locked[String(port)] = Date.now();
      act.exits = act.exits.filter((x) => Number(x.port) !== port);
    }
  }
  if (redrawn || dead.length) {
    const next = { ...st, active: act, locked };
    writeState(next);
    mergeStaticPorts(act.exits.map((e) => Number(e.port)));
  }
  return { active: alive.length + redrawn, rotated: false, redrawn, standby: st.standby ? st.standby.exits.length : 0 };
}

let cycleTimer = null;
/** 开了出口之后才跑的维护循环；窗口外一次只允许一轮，避免两个进程打架。 */
export function startWarpWgCycle(intervalMs = 120000, opts = {}) {
  if (cycleTimer) return false;
  cycleTimer = setInterval(() => {
    const st = readState();
    if (!st.active || !st.active.exits.length) { clearInterval(cycleTimer); cycleTimer = null; return; }
    const now = Date.now();
    let locked = false;
    try {
      const s = fs.statSync(LOCK_PATH);
      if (now - s.mtimeMs < 90000) locked = true;
    } catch { /* 没有锁文件 = 没人在跑 */ }
    if (locked) return;
    try { fs.writeFileSync(LOCK_PATH, String(now)); } catch { /* ignore */ }
    warpWgCycle(opts).catch(() => {}).finally(() => { try { fs.rmSync(LOCK_PATH, { force: true }); } catch { /* ignore */ } });
  }, intervalMs);
  cycleTimer.unref?.();
  return true;
}

function mergeStaticPorts(ports) {
  let raw = { exits: [] };
  try { raw = JSON.parse(fs.readFileSync(STATIC_PATH, 'utf8')); } catch { /* ignore */ }
  const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.exits) ? raw.exits : []);
  const keep = list.filter((it) => !String((it && it.note) || '').includes('WARP-WG'));
  const add = ports.map((p) => ({ port: p, label: `WARP-WG · :${p}`, note: 'WARP-WG · WireGuard(UDP) 出口，由 eagent 托管' }));
  const merged = [...keep, ...add];
  fs.writeFileSync(STATIC_PATH, JSON.stringify({ exits: merged }, null, 1));
}

/** 停掉所有 WARP-WG 出口（两批都收）并从静态出口表里摘掉。 */
/** 只保留 keepPorts 里的 WARP-WG active 出口，其余进程和静态登记一并摘掉。 */
export function pruneWarpWgExits(keepPorts) {
  const keep = new Set((Array.isArray(keepPorts) ? keepPorts : []).map((p) => Number(p)).filter(Boolean));
  const st = readState();
  const before = (st.active && st.active.exits) || [];
  const kept = [];
  for (const e of before) {
    if (keep.has(Number(e.port))) kept.push(e);
    else killPort(e);
  }
  const next = { ...st, active: st.active ? { ...st.active, exits: kept } : null };
  writeState(next);
  mergeStaticPorts(kept.map((e) => Number(e.port)));
  return { kept: kept.length, removed: before.length - kept.length };
}

/** 停掉所有 WARP-WG 出口（两批都收）并从静态出口表里摘掉。 */
export function stopWarpWgExits() {
  const st = readState();
  let n = 0;
  for (const b of [st.active, st.standby]) {
    for (const e of (b && b.exits) || []) {
      if (e.pid) { try { process.kill(Number(e.pid), 'SIGKILL'); n += 1; } catch { /* ignore */ } }
    }
  }
  writeState({ version: 2, active: null, standby: null, locked: {}, bad: [] });
  if (cycleTimer) { clearInterval(cycleTimer); cycleTimer = null; }
  mergeStaticPorts([]);
  return n;
}

export function warpWgStatus() {
  const st = readState();
  const summarize = (b) => (b ? {
    id: b.id,
    at: b.at,
    exits: b.exits.map((e) => ({ port: Number(e.port), pid: e.pid, alive: pidAlive(e.pid), colo: e.colo || '', exitIp: e.exitIp || '' })),
  } : null);
  return { active: summarize(st.active), standby: summarize(st.standby), locked: st.locked, mihomo: mihomoBin() };
}
