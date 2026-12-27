/**
 * EXIT_POOL_REFRESH_V1：把 VPN Gate 变成「多条能出字的额度桶」。
 *
 * 为什么要它：opencode 的免费额度按出口 IP 分桶，本机只有一个 IP，用完就没了。
 * VPN Gate 提供大量日本/韩国节点，各自是不同 IP —— 每一条就是一个新桶。
 * 但节点会轮换（今天活的明天可能死），所以必须「定期重新探测 + 重建 + 验证」。
 *
 * 流程：读清单 → 并发 TCP 探测 → 取最快的 N 台生成 mihomo 配置 → 重启 mihomo
 *      → 逐条用 socks 打 cloudflare trace 验证出口国家 → 只保留真的能出去的
 *      → 写 static-exits.json —— 出口只有这一个出口。
 *
 * 用法：node exit-pool-refresh.mjs [--want 4] [--ports 7911]
 */
import os from 'node:os';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
import { spawn, execFileSync } from 'node:child_process';

const PLUGIN = path.resolve(__dirname, '..');
const VG_DIR = path.join(PLUGIN, '.warp', 'vpngate');
const SERVERS = path.join(VG_DIR, 'servers.json');
const CONFIG = path.join(VG_DIR, 'config.yaml');
const MAP = path.join(VG_DIR, 'map.json');
const PIDFILE = path.join(VG_DIR, 'mihomo.pid');
const LOG = path.join(VG_DIR, 'refresh.log');
const STATIC_EXITS = path.join(PLUGIN, '.warp', 'static-exits.json');


const MIHOMO = process.env.WG_MIHOMO || path.join(os.homedir(), 'workspace', 'mihomo', 'mihomo');
const TPL = process.env.WG_TPL || path.join(os.homedir(), 'workspace', 'proxytest', 'config-multi.yaml');

const argv = process.argv.slice(2);
const argOf = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? Number(argv[i + 1]) : dflt;
};
const WANT = Math.max(1, Math.min(argOf('--want', 4), 8));
const PORT_BASE = argOf('--ports', 7911);

const say = (msg) => {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log(line);
  try { fs.appendFileSync(LOG, line + '\n'); } catch { /* ignore */ }
};

/*
 * 边界（PART_ISOLATION_V1）：出口 IP 池只负责产出口 —— 写 .warp/vpngate/* 与
 * .warp/static-exits.json，别的一律不碰。
 *   · 账号池的网关配置（bin/opencode2api-config.json）由账号池自己管；
 *   · 站点/通道的出口（config.json sites[].proxies）由网页端与通道自己管；
 *   · 消费者读 static-exits.json 即可（lib/warp-egress.js 会同步进 RUNNING）。
 * 以前这里顺手改写网关 proxies 并重启网关，又把 socks 塞进站点配置：
 * 出口节点一死，账号池和网页端全跟着 502 —— 三块代码互相拖累，已拆掉。
 */
/* ---------------- 1. 清单 ---------------- */
function loadServers() {
  try {
    const j = JSON.parse(fs.readFileSync(SERVERS, 'utf8'));
    const list = Array.isArray(j) ? j : j.servers || [];
    if (list.length) return list;
  } catch { /* ignore */ }
  return [];
}

/* ---------------- 2. TCP 探测 ---------------- */
function probeTcp(server, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const sock = net.connect({ host: server.ip, port: server.port || 443 });
    let done = false;
    const finish = (ok) => {
      if (done) return; done = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(ok ? { ...server, ms: Date.now() - t0 } : null);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

async function probeAll(list, concurrency = 20) {
  const out = [];
  let cursor = 0;
  const lane = async () => {
    for (;;) {
      const i = cursor++;
      if (i >= list.length) return;
      const r = await probeTcp(list[i]);
      if (r) out.push(r);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, lane));
  // 存活优先按握手延迟，其次按 vpngate score
  out.sort((a, b) => a.ms - b.ms || b.score - a.score);
  return out;
}

/* ---------------- 3. 生成 mihomo 配置 ---------------- */
function buildConfig(alive) {
  if (!fs.existsSync(TPL)) throw new Error('缺少证书模板 ' + TPL);
  const tpl = fs.readFileSync(TPL, 'utf8');
  const grab = (name) => {
    const re = new RegExp('^    ' + name + ': \\|\\n((?:      .*\\n)+)', 'm');
    const m = re.exec(tpl);
    return m ? m[1] : '';
  };
  const ca = grab('ca');
  const cert = grab('cert');
  const key = grab('key');
  if (!ca || !cert || !key) throw new Error('模板里证书块缺失');
  const picked = alive.slice(0, WANT);
  const proxies = picked.map((r, i) => `  - name: "vg${i + 1}"
    type: openvpn
    server: ${r.ip}
    port: ${r.port || 443}
    proto: ${r.proto === 'udp' ? 'udp' : 'tcp'}
    cipher: ${r.cipher || 'AES-128-CBC'}
    auth: ${r.auth || 'SHA1'}
    ca: |
${ca}    cert: |
${cert}    key: |
${key}`).join('\n');
  const listeners = picked.map((r, i) => `  - name: "in-vg${i + 1}"
    type: socks
    port: ${PORT_BASE + i}
    listen: 127.0.0.1
    proxy: "vg${i + 1}"`).join('\n');
  const yaml = `mixed-port: 7999
allow-lan: false
mode: global
log-level: warning
proxies:
${proxies}
listeners:
${listeners}
`;
  fs.mkdirSync(VG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG, yaml);
  const map = picked.map((r, i) => ({ name: 'vg' + (i + 1), port: PORT_BASE + i, ip: r.ip, cc: r.cc, ms: r.ms }));
  fs.writeFileSync(MAP, JSON.stringify(map, null, 1));
  return map;
}

/* ---------------- 4. 重启 mihomo ---------------- */
function killMihomo() {
  try {
    const pid = Number(fs.readFileSync(PIDFILE, 'utf8').trim());
    if (pid) process.kill(pid, 'SIGKILL');
  } catch { /* ignore */ }
  // 兜底：按 cmdline 找（不碰自己）
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    const pid = Number(d);
    if (pid === process.pid || pid === process.ppid) continue;
    try {
      const parts = fs.readFileSync('/proc/' + d + '/cmdline', 'utf8').split('\0').filter(Boolean);
      if (parts.length && parts[0].endsWith('/mihomo')) { process.kill(pid, 'SIGKILL'); }
    } catch { /* ignore */ }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const hasRunner = () => {
  // 只有「守护」在跑时，杀 mihomo 就等于让它换配置重启 —— 绝不能再自己起第二个，
  // 否则两个实例抢同一批监听端口，谁都通不了（这个坑实际踩过）。
  try {
    for (const d of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const parts = fs.readFileSync('/proc/' + d + '/cmdline', 'utf8').split('\0').filter(Boolean);
        if (parts.length === 2 && parts[0] === 'node' && parts[1].endsWith('vpngate-mihomo-supervisor.mjs')) return true;
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return false;
};

async function restartMihomo() {
  const supervised = hasRunner();
  killMihomo();
  if (supervised) {
    // 等守护自己拉起来（它 4 秒一轮）
    for (let i = 0; i < 12; i += 1) {
      await sleep(800);
      try {
        for (const d of fs.readdirSync('/proc')) {
          if (!/^\d+$/.test(d)) continue;
          try {
            const exe = fs.readlinkSync('/proc/' + d + '/exe');
            if (exe.endsWith('/mihomo')) return Number(fs.readFileSync(PIDFILE, 'utf8').trim()) || -1;
          } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    }
  }
  await sleep(800);
  const out = fs.openSync(path.join(VG_DIR, 'mihomo.log'), 'a');
  const ch = spawn(MIHOMO, ['-d', VG_DIR, '-f', CONFIG], { detached: true, stdio: ['ignore', out, out] });
  ch.unref();
  try { fs.writeFileSync(PIDFILE, String(ch.pid)); } catch { /* ignore */ }
  return ch.pid;
}

/* ---------------- 5. 用 socks 验证出口 ---------------- */
function shOut(cmd, timeout = 15000) {
  try { return execFileSync('sh', ['-c', cmd], { timeout, encoding: 'utf8' }); } catch (e) { return (e && e.stdout) || ''; }
}

function verifyPort(port) {
  const tr = shOut(`curl -s -m 12 --socks5-hostname 127.0.0.1:${port} https://www.cloudflare.com/cdn-cgi/trace`);
  const ip = (tr.match(/^ip=(.+)$/m) || [])[1] || '';
  const loc = (tr.match(/^loc=(.+)$/m) || [])[1] || '';
  return { ip, loc };
}

/* ---------------- 6. 写登记 ---------------- */
function writeStaticExits(verified) {
  const exits = verified.map((v) => ({
    port: v.port,
    label: 'VPN Gate ' + (v.cc || '') + ' · ' + v.ip,
    note: 'mihomo openvpn 出口，实测 loc=' + (v.loc || '?'),
    kind: 'vpngate',
  }));
  fs.writeFileSync(STATIC_EXITS, JSON.stringify({ exits }, null, 1));
  return exits.length;
}

/* ---------------- main ---------------- */
const servers = loadServers();
if (!servers.length) { say('没有可用清单（.warp/vpngate/servers.json）'); process.exit(1); }
// 上一轮验证通过的节点优先复测：它们最可能还活着，也避免了每次换一批陌生节点。
try {
  const prev = JSON.parse(fs.readFileSync(MAP, 'utf8'));
  const prevIps = new Set((Array.isArray(prev) ? prev : []).map((x) => x && x.ip).filter(Boolean));
  if (prevIps.size) {
    const front = servers.filter((s) => prevIps.has(s.ip));
    const rest = servers.filter((s) => !prevIps.has(s.ip));
    servers.length = 0;
    servers.push(...front, ...rest);
    say('优先复测上一轮节点 ' + front.length + ' 台');
  }
} catch { /* ignore */ }
say(`清单 ${servers.length} 台，开始探测…`);
const alive = await probeAll(servers.slice(0, 60));
say(`TCP 存活 ${alive.length} 台；取最快 ${Math.min(alive.length, WANT)} 台建隧道`);
if (!alive.length) { say('没有一台存活，保留现有配置不动'); process.exit(0); }

// 先备份当前「已知能用」的配置与登记：新一批验证失败就原样回滚，
// 绝不能像刚才那样——新节点全是死的、旧的还被顶掉，直接把出口池打空。
const LAST_GOOD = path.join(VG_DIR, 'config.last-good.yaml');
try { if (fs.existsSync(CONFIG)) fs.copyFileSync(CONFIG, LAST_GOOD); } catch { /* ignore */ }
const prevExitsRaw = (() => { try { return fs.readFileSync(STATIC_EXITS, 'utf8'); } catch { return ''; } })();

const map = buildConfig(alive);
const pid = await restartMihomo();
say('mihomo 已启动 pid=' + pid + '，等待隧道建立…');

const verified = [];
for (let attempt = 0; attempt < 3 && verified.length === 0; attempt += 1) {
  await sleep(attempt === 0 ? 7000 : 6000);
  for (const m of map) {
    const r = verifyPort(m.port);
    if (r.ip && r.loc && r.loc !== 'CN') {
      if (!verified.some((v) => v.port === m.port)) verified.push({ ...m, ...r });
      say(`  :${m.port} ${m.cc} → ${r.ip} loc=${r.loc} ✓`);
    } else {
      say(`  :${m.port} ${m.cc} → ${r.ip || '无响应'} loc=${r.loc || '-'} ✗`);
    }
  }
}

if (!verified.length) {
  say('本轮没有验证通过的出口 → 回滚到上一份配置，不破坏现有出口');
  try {
    if (fs.existsSync(LAST_GOOD)) {
      fs.copyFileSync(LAST_GOOD, CONFIG);
      await restartMihomo();
      say('已回滚并重启 mihomo');
    }
  } catch (e) { say('回滚失败：' + (e && e.message)); }
  try { if (prevExitsRaw) fs.writeFileSync(STATIC_EXITS, prevExitsRaw); } catch { /* ignore */ }
  process.exit(0);
}

const socks = verified.map((v) => 'socks5://127.0.0.1:' + v.port);
writeStaticExits(verified);
say('static-exits 写入 ' + verified.length + ' 条');
say('完成：可用出口 ' + socks.join(', '));
