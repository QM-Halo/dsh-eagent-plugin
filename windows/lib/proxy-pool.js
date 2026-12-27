/**
 * PROXY_POOL_V2：把 WARP 出口那套「双缓冲 / 跨批去重 / 重抽」搬到免费代理上。
 *
 * 与 WARP 的对应关系：
 *   · 双缓冲   active（28970-28977 在跑） + standby（28978-28985 备好），
 *              active 可用数掉到一半以下就换批，备好的那批立刻上台。
 *   · 去重     两批共用一个 usedKeys 集合（代理 host + /24），第二批抽到第一批
 *              用过的代理当场跳过 —— 同一出口 IP 的两批不算「备好」。
 *   · 重抽     某个端口死了就把这条代理换掉重抽；重抽有粘性锁，一条出口打通后
 *              就解锁，不会反复烧候选。
 *   · 状态     每条出口写进 EXIT_STATE（kind=usable/quota/network），面板能看。
 *
 * 端口固定，static-exits.json 只需登记一次（28970-28985）。
 */
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { markExitState, addStaticExit, readStaticExits } from './warp-egress.js';

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(HERE, '..');
const DIR = path.join(PLUGIN, '.warp', 'proxy-pool');
const CFG = path.join(DIR, 'cfg.yaml');
const BATCHES = path.join(DIR, 'batches.json');
const CAND = path.join(DIR, 'candidates.json');
const LOCK = path.join(DIR, 'redraw.lock');
const SRC = path.join(DIR, 'source.txt');
const LOG = path.join(DIR, 'pool.log');
const MIHOMO = process.env.WG_MIHOMO || path.join(os.homedir(), 'workspace', 'mihomo', 'mihomo');
// 本地 opencode 桥真正读的出口清单（优先级高于 config.json 的 proxies）。
const DSH_HOME_ = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const BRIDGE_PROXIES = path.join(DSH_HOME_, 'data', 'dsh-opencode-bridge', 'proxies.json');

/**
 * 把活着的出口发布给 opencode 桥 —— 池子模型请求就是从这份清单里轮换出口的。
 * 这是两块拼起来的接缝：双缓冲管「哪条出口活着」，桥管「每条请求用哪条」。
 */
export function publishToBridge(ports) {
  const list = [...new Set(ports.map(Number).filter(Boolean))]
    .map((p) => `socks5://127.0.0.1:${p}`);
  try {
    fs.mkdirSync(path.dirname(BRIDGE_PROXIES), { recursive: true });
    fs.writeFileSync(BRIDGE_PROXIES, JSON.stringify({ version: 1, proxies: list }, null, 2) + '\n');
  } catch { /* ignore */ }
  return list.length;
}
const BASE = 28970;
const PER_BATCH = 8;
const TARGET = 'https://chat.deepseek.com/';

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  try { fs.appendFileSync(LOG, line + '\n'); } catch { /* ignore */ }
  return line;
}

const readJson = (p, dflt) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return dflt; } };
const writeJson = (p, v) => { try { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 1)); } catch { /* ignore */ } };

export const ACTIVE_PORTS = Array.from({ length: PER_BATCH }, (_, i) => BASE + i);
export const STANDBY_PORTS = Array.from({ length: PER_BATCH }, (_, i) => BASE + PER_BATCH + i);
const ALL_PORTS = [...ACTIVE_PORTS, ...STANDBY_PORTS];

export function readPoolBatches() {
  const raw = readJson(BATCHES, {});
  const clean = (b) => (b && Array.isArray(b.ports) && b.ports.length
    ? { id: String(b.id || ''), at: Number(b.at) || 0, ports: b.ports.map(Number), proxies: b.proxies || {}, keys: b.keys || [] }
    : null);
  return { active: clean(raw.active), standby: clean(raw.standby) };
}

function writePoolBatches(obj) { writeJson(BATCHES, obj); }

export function proxyUrlForPort(port) {
  const { active, standby } = readPoolBatches();
  for (const b of [active, standby]) if (b && b.proxies[String(port)]) return b.proxies[String(port)];
  return '';
}

const hostKey = (u) => { const m = /^https?:\/\/([^:/]+):(\d+)/.exec(u || ''); return m ? `${m[1]}:${m[2]}` : ''; };
const netKey = (u) => { const h = hostKey(u).split(':')[0]; const p = h.split('.'); return p.length === 4 ? p.slice(0, 3).join('.') : h; };

async function probeVia(proxyUrl, timeout = 5) {
  const args = proxyUrl
    ? ['-s', '-m', String(timeout), '-x', proxyUrl, '-o', '/dev/null', '-w', '%{http_code} %{time_total}', TARGET]
    : ['-s', '-m', String(timeout), '--socks5-hostname', '127.0.0.1:' + proxyUrl.port, '-o', '/dev/null', '-w', '%{http_code} %{time_total}', TARGET];
  try {
    const { stdout } = await execFileAsync('curl', args, { timeout: (timeout + 2) * 1000 });
    const [code, t] = String(stdout || '').trim().split(' ');
    return { code: code || '000', t: Number(t) || 0 };
  } catch { return { code: '000', t: 0 }; }
}

const probeLocal = (port, timeout = 5) => probeVia({ port }, timeout);

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length || 1) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

function writeCfg(batches) {
  const out = ['mixed-port: 0', 'allow-lan: false', 'mode: rule', 'log-level: warning', 'proxies:'];
  const lst = ['listeners:'];
  const seen = new Set();
  for (const [slot, ports] of [['active', ACTIVE_PORTS], ['standby', STANDBY_PORTS]]) {
    const b = batches[slot];
    if (!b) continue;
    for (const port of ports) {
      const url = b.proxies[String(port)];
      if (!url) continue;
      const m = /^https?:\/\/([^:/]+):(\d+)/.exec(url);
      if (!m) continue;
      const name = `p${port}`;
      if (seen.has(name)) continue;
      seen.add(name);
      out.push(`  - {name: ${name}, type: http, server: ${m[1]}, port: ${m[2]}}`);
      lst.push(`  - {name: l${port}, type: socks, port: ${port}, listen: 127.0.0.1, proxy: ${name}}`);
    }
  }
  out.push(...lst, 'rules:', '  - MATCH,DIRECT');
  fs.writeFileSync(CFG, out.join('\n') + '\n');
}

function killMihomo() {
  try {
    const r = spawn('ps', ['-eo', 'pid,args'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let buf = '';
    r.stdout.on('data', (d) => { buf += d; });
    r.on('close', () => {
      for (const line of buf.split('\n')) {
        if (line.includes(`mihomo -d ${DIR}`)) {
          const pid = Number(line.trim().split(/\s+/)[0]);
          if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ } }
        }
      }
    });
  } catch { /* ignore */ }
}

function startMihomo() {
  const fd = fs.openSync(path.join(DIR, 'mihomo.log'), 'a');
  const p = spawn(MIHOMO, ['-d', DIR, '-f', CFG], { detached: true, stdio: ['ignore', fd, fd] });
  p.unref();
}

/** 候选池：good 按延迟排序，seen 里记着已经试过（含失败）的。 */
function readCand() {
  const d = readJson(CAND, { good: [], seen: [] });
  return { good: Array.isArray(d.good) ? d.good : [], seen: Array.isArray(d.seen) ? d.seen : [] };
}
const writeCand = (c) => writeJson(CAND, { good: c.good.slice(0, 80), seen: c.seen.slice(-3000) });

async function refillCandidates(limit = 500) {
  let src = [];
  try { src = fs.readFileSync(SRC, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean); } catch { return 0; }
  const c = readCand();
  const seen = new Set(c.seen);
  // 源里都快试完了就重来一轮：代理会复活，死名单不能永久作废。
  if (seen.size > src.length * 0.9) { seen.clear(); }
  const batch = [];
  for (let guard = 0; guard < limit * 8 && batch.length < limit; guard += 1) {
    const u = src[(Math.random() * src.length) | 0];
    if (!u || seen.has(u) || !/^https?:\/\//.test(u)) continue;
    seen.add(u); batch.push(u);
  }
  log(`回源探测 ${batch.length} 条候选`);
  const hits = (await mapLimit(batch, 24, async (u) => ({ u, t: (await probeVia(u, 3)).t })))
    .filter((x) => x.t > 0).sort((a, b) => a.t - b.t);
  for (const h of hits) if (!c.good.some((g) => g.u === h.u)) c.good.push({ u: h.u, t: h.t });
  c.good.sort((a, b) => a.t - b.t);
  c.seen = [...seen];
  writeCand(c);
  log(`候选 +${hits.length}（池内 ${c.good.length}）`);
  return hits.length;
}

/** 抽一条没被两批用过的代理（跨批去重：host 与 /24 都查）。 */
/** 抽一条没被两批用过的代理（跨批去重：host 与 /24 都查），不再当场探活。 */
function drawOne(usedKeys, usedNets) {
  const c = readCand();
  for (const g of c.good) {
    const k = hostKey(g.u);
    if (!k || usedKeys.has(k) || usedNets.has(netKey(g.u))) continue;
    usedKeys.add(k); usedNets.add(netKey(g.u));
    return { url: g.u, t: g.t || 1 };
  }
  return null;
}

/** 并行验一批候选，留下能连的（这一步才是「重抽」的来源）。 */
async function verifyCandidates(want = 20) {
  const c = readCand();
  const slice = c.good.slice(0, Math.max(want * 3, 50));
  const res = await mapLimit(slice, 24, async (g) => ({ g, t: (await probeVia(g.u, 4)).t }));
  const alive = res.filter((x) => x.t > 0).map((x) => ({ u: x.g.u, t: x.t })).sort((a, b) => a.t - b.t);
  const rest = c.good.filter((g) => !slice.some((s) => s.u === g.u));
  c.good = alive.concat(rest);
  writeCand(c);
  return alive.length;
}

function readLock() { const d = readJson(LOCK, null); return d && typeof d === 'object' ? d : null; }
function lockPorts(ports, reason) {
  const prev = readLock();
  const set = new Set([...(prev && Array.isArray(prev.ports) ? prev.ports.map(Number) : []), ...ports.map(Number)]);
  writeJson(LOCK, { locked: true, at: Date.now(), reason: reason || '', ports: [...set] });
}
function unlockPort(port) {
  const prev = readLock();
  if (!prev || !Array.isArray(prev.ports)) return;
  const left = prev.ports.map(Number).filter((p) => p !== Number(port));
  if (!left.length) { try { fs.rmSync(LOCK, { force: true }); } catch { /* ignore */ } }
  else writeJson(LOCK, { ...prev, ports: left });
}
const lockedFor = (port) => { const l = readLock(); return Boolean(l && l.locked && Array.isArray(l.ports) && l.ports.map(Number).includes(Number(port))); };

async function fillBatch(slot, ports, batches) {
  const key = slot === 'a' ? 'active' : 'standby';
  const usedKeys = new Set();
  const usedNets = new Set();
  for (const b of [batches.active, batches.standby]) {
    if (!b) continue;
    for (const u of Object.values(b.proxies || {})) { usedKeys.add(hostKey(u)); usedNets.add(netKey(u)); }
  }
  let alive = await verifyCandidates(60);
  if (alive < ports.length * 2) {
    await refillCandidates(800);
    alive = await verifyCandidates(80);
  }
  const proxies = {};
  const keys = [];
  for (const port of ports) {
    const got = drawOne(usedKeys, usedNets);
    if (!got) { log(`抽不到代理，${key} 批只凑到 ${Object.keys(proxies).length} 条`); break; }
    proxies[String(port)] = got.url;
    keys.push(hostKey(got.url));
  }
  const rec = { id: `${slot}-${Date.now()}-${Object.keys(proxies).length}`, at: Date.now(), ports: Object.keys(proxies).map(Number), proxies, keys };
  batches[key] = rec;
  writePoolBatches(batches);
  return rec;
}

function registerExits() {
  const known = new Set(readStaticExits().map((x) => Number(x.port)));
  let added = 0;
  for (const p of ALL_PORTS) {
    if (known.has(p)) continue;
    addStaticExit(p, `free-proxy ${p}`, '免费代理双缓冲出口');
    added += 1;
  }
  return added;
}

function stateOf(res) {
  if (res.code === '000' || !res.code) return 'network';
  if (res.code === '429') return 'quota';
  return 'usable';
}

/** 一轮：探测 → 重抽 → 换批。 */
async function poolCycleInner({ verbose = true } = {}) {
  fs.mkdirSync(DIR, { recursive: true });
  registerExits();
  let batches = readPoolBatches();
  // 候选不够就先从源里补一大把（并行探测，几秒）。双缓冲要有货可换。
  if (readCand().good.length < 40) await refillCandidates(800);
  if (!batches.active) {
    await fillBatch('a', ACTIVE_PORTS, batches);
    batches = readPoolBatches();
    await fillBatch('s', STANDBY_PORTS, batches);
    batches = readPoolBatches();
    writeCfg(batches);
    killMihomo();
    await new Promise((r) => setTimeout(r, 800));
    startMihomo();
    await new Promise((r) => setTimeout(r, 5000));
  }

  batches = readPoolBatches();
  const active = batches.active;
  if (!active) { if (verbose) log('active 批为空，跳过'); return { active: 0, rotated: false }; }

  const results = await mapLimit(active.ports, 6, async (port) => ({ port, res: await probeLocal(port) }));
  let usable = 0;
  for (const { port, res } of results) {
    const kind = stateOf(res);
    markExitState(port, { kind, upstream: proxyUrlForPort(port), ms: Math.round(res.t * 1000) });
    if (kind === 'usable') { usable += 1; unlockPort(port); }
  }
  // 活着的出口立刻同步给桥：池子模型下一次请求就能用上。
  publishToBridge(results.filter(({ res }) => stateOf(res) !== 'network').map(({ port }) => port));

  // 重抽：死掉的端口换一条新代理（粘性锁只防止同一条反复抽）。
  const dead = results.filter(({ res }) => stateOf(res) === 'network').map(({ port }) => port);
  if (dead.length) {
    await verifyCandidates(20);
    const c = readCand();
    const usedKeys = new Set();
    const usedNets = new Set();
    for (const b of [batches.active, batches.standby]) {
      for (const u of Object.values((b && b.proxies) || {})) { usedKeys.add(hostKey(u)); usedNets.add(netKey(u)); }
    }
    let redrawn = 0;
    for (const port of dead) {
      if (lockedFor(port) && !proxyUrlForPort(port)) continue;
      const got = await drawOne(usedKeys, usedNets);
      if (!got) { if (c.good.length < 12) await refillCandidates(400); break; }
      batches.active.proxies[String(port)] = got.url;
      batches.active.keys = Object.values(batches.active.proxies).map(hostKey);
      redrawn += 1;
      lockPorts([port], 'redraw');
    }
    if (redrawn) {
      writePoolBatches(batches);
      writeCfg(batches);
      killMihomo();
      await new Promise((r) => setTimeout(r, 800));
      startMihomo();
      await new Promise((r) => setTimeout(r, 4000));
      if (verbose) log(`重抽 ${redrawn} 条，重启 mihomo`);
    }
  }

  // 换批：active 可用不到一半，standby 直接上台。
  const half = Math.floor(active.ports.length / 2);
  if (usable <= half && batches.standby && batches.standby.ports.length) {
    const retired = batches.active;
    batches.active = batches.standby;
    batches.standby = null;
    writePoolBatches(batches);
    if (verbose) log(`换批：${retired.id} 下台（可用 ${usable}/${active.ports.length}），${batches.active.id} 上台`);
    // 备好第三批，去重时把刚上台那批也算成已用。
    await fillBatch('s', STANDBY_PORTS, batches);
    batches = readPoolBatches();
    writeCfg(batches);
    killMihomo();
    await new Promise((r) => setTimeout(r, 800));
    startMihomo();
    await new Promise((r) => setTimeout(r, 5000));
    publishToBridge(batches.active.ports);
    return { active: usable, rotated: true };
  }

  if (usable === 0) { await refillCandidates(400); }

  if (verbose) log(`active ${usable}/${active.ports.length} 可用${dead.length ? `，重抽 ${dead.length}` : ''}`);
  return { active: usable, rotated: false };
}

/** 同一时刻只跑一轮，避免两个进程互相覆盖 candidates.json。 */
export async function poolCycle(opts = {}) {
  const lockDir = path.join(DIR, 'cycle.lock');
  try {
    fs.mkdirSync(lockDir);
  } catch {
    let st = null;
    try { st = fs.statSync(lockDir); } catch { /* ignore */ }
    if (!st || Date.now() - st.mtimeMs < 600000) return { active: -1, rotated: false, busy: true };
    try { fs.rmSync(lockDir, { recursive: true, force: true }); fs.mkdirSync(lockDir); } catch { return { active: -1, rotated: false, busy: true }; }
  }
  try { return await poolCycleInner(opts); } finally { try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* ignore */ } }
}
export function poolStatus() {
  const b = readPoolBatches();
  const summarize = (x) => (x ? { id: x.id, ports: x.ports.length, at: x.at } : null);
  return { active: summarize(b.active), standby: summarize(b.standby), lock: readLock() };
}

export async function startPoolDaemon(intervalMs = 60000) {
  for (;;) {
    try { await poolCycle(); } catch (e) { log('cycle 出错：' + String((e && e.message) || e)); }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const once = process.argv.includes('--once');
  if (once) {
    const r = await poolCycle();
    console.log(JSON.stringify({ ...r, status: poolStatus() }, null, 1));
  } else {
    log('双缓冲代理池守护启动');
    await startPoolDaemon();
  }
}
