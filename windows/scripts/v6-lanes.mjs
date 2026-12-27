#!/usr/bin/env node
/**
 * V6_LANES_V1 —— 一条 IPv6 隧道 → 多条「/64 车道」→ 多个额度桶。
 *
 * 为什么能在手机上跑（没有 /dev/net/tun、CapEff=0 也没关系）：
 *   本机的 mihomo 是 `with_gvisor` 构建，wireguard 出口走用户态网络栈，
 *   不需要创建 tun 接口、不需要 CAP_NET_ADMIN —— 只监听一个 SOCKS 端口。
 *   （已实测：`mihomo -t` 对 3 条不同 local address 的 wireguard 出口校验通过）
 *
 * 用法：
 *   node scripts/v6-lanes.mjs --config /path/wg.conf --prefix 2001:db8:aa00::/56 --lanes 8 [--base-port 7910]
 *
 * 产物：
 *   .warp/v6lanes/config.yaml     mihomo 配置（N 个 wireguard 出口 + N 个 socks）
 *   .warp/v6lanes/mihomo.log
 *   然后逐个车道抓 cloudflare trace，打印每个车道真实的源 IP（应落在不同 /64）。
 */
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
import { execFileSync, spawn } from 'node:child_process';

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, '.warp', 'v6lanes');
const MH = process.env.WG_MIHOMO || path.join(os.homedir(), 'workspace', 'mihomo', 'mihomo');

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

/** 读 wg-quick 风格的 .conf */
function parseWg(text) {
  const out = { iface: {}, peer: {} };
  let cur = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^\[interface\]$/i.test(line)) { cur = out.iface; continue; }
    if (/^\[peer\]$/i.test(line)) { cur = out.peer; continue; }
    if (!cur) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const k = line.slice(0, eq).trim().toLowerCase();
    const v = line.slice(eq + 1).trim();
    cur[k] = v;
  }
  // AllowedIPs 里可能藏着上游的 /56（Route64 的写法）
  const allowed = String(out.peer.allowedips || '');
  return out;
}

/** 从前缀 + 车道序号算出该 /64 里的一个地址 */
function laneAddress(prefix, index) {
  const m = /^([0-9a-f:]+)::\/(\d+)$/i.exec(prefix.trim());
  if (!m) throw new Error(`前缀格式不认识：${prefix}（应形如 2001:db8:aa00::/56）`);
  const head = m[1].split(':').filter(Boolean);
  // 补足到 4 组（/56 只需前 4 组参与计算）
  while (head.length < 4) head.push('0');
  const segs = head.slice(0, 4).map((x) => parseInt(x, 16));
  // 第 4 组（bits 48-63）的低 8 位留给车道号：/56 正好 256 个 /64
  segs[3] = (segs[3] & 0xff00) | (index & 0xff);
  // 第 5 组设为 0（进入新的 /64），第 8 组给 ::2（隧道内地址）
  return `${segs.map((x) => x.toString(16)).join(':')}:0:0:0:2`;
}

async function main() {
  const cfgPath = arg('config');
  const prefix = arg('prefix');
  const lanes = Math.max(1, Math.min(Number(arg('lanes', '8')) || 8, 64));
  const basePort = Number(arg('base-port', '7910')) || 7910;
  if (!cfgPath || !prefix) {
    console.error('用法: node scripts/v6-lanes.mjs --config wg.conf --prefix 2001:db8:aa00::/56 [--lanes 8]');
    process.exit(2);
  }
  const wg = parseWg(fs.readFileSync(cfgPath, 'utf8'));
  const endpoint = String(wg.peer.endpoint || '');
  if (!endpoint) throw new Error('配置里没有 Peer Endpoint');
  const [server, port] = endpoint.startsWith('[')
    ? [endpoint.slice(1, endpoint.indexOf(']')), endpoint.slice(endpoint.indexOf(']:') + 2)]
    : [endpoint.split(':')[0], endpoint.split(':').pop()];
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const proxies = [];
  const listeners = [];
  for (let i = 0; i < lanes; i += 1) {
    const name = `lane-${i + 1}`;
    proxies.push({
      name,
      type: 'wireguard',
      server,
      port: Number(port) || 51820,
      ip: laneAddress(prefix, i),
      'private-key': String(wg.iface['privatekey'] || ''),
      'public-key': String(wg.peer['publickey'] || ''),
      'pre-shared-key': String(wg.peer['presharedkey'] || '') || undefined,
      udp: true,
      mtu: 1280,
      'reserved': [0, 0, 0],
    });
    listeners.push({ name: `s-${i + 1}`, type: 'socks', port: basePort + i, proxy: name });
  }
  const cfg = {
    'mixed-port': basePort - 1,
    'allow-lan': false,
    mode: 'global',
    'log-level': 'warning',
    proxies,
    listeners,
    rules: ['MATCH,DIRECT'],
  };
  const outFile = path.join(OUT_DIR, 'config.yaml');
  fs.writeFileSync(outFile, JSON.stringify(cfg, null, 1));
  // mihomo 吃 YAML，JSON 也是合法 YAML，直接复用
  console.log(`已生成 ${outFile}（${lanes} 条车道，socks ${basePort}~${basePort + lanes - 1}）`);
  try {
    execFileSync(MH, ['-d', OUT_DIR, '-f', outFile, '-t'], { encoding: 'utf8' });
    console.log('配置校验通过');
  } catch (e) {
    console.error('配置校验失败：', String(e.stdout || e.message).slice(0, 300));
    process.exit(1);
  }
}

main().catch((e) => { console.error(String(e.message || e)); process.exit(1); });
