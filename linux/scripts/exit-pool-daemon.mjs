/**
 * EXIT_POOL_DAEMON_V1：每 20 分钟刷新一次 VPN Gate 出口池。
 *
 * 为什么不追求「一次配好永久可用」：VPN Gate 节点是志愿者线路，几小时就换一批。
 * 所以策略是「周期性重新探测 + 只保留当场验证能出 IP 的」，验证不到就回滚，
 * 让「能用的那几条」尽量一直在，而不是一次性写死后全变死链。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const REFRESH = path.join(__dirname, 'exit-pool-refresh.mjs');
const LOG = path.join(path.resolve(__dirname,'..'), '.warp', 'vpngate', 'daemon.log');
const EVERY_MS = 20 * 60 * 1000;

const say = (m) => { try { fs.appendFileSync(LOG, new Date().toISOString() + ' ' + m + '\n'); } catch { /* ignore */ } };
let stopping = false;
process.on('SIGTERM', () => { stopping = true; });
process.on('SIGINT', () => { stopping = true; });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runOnce() {
  await new Promise((resolve) => {
    const out = fs.openSync(LOG, 'a');
    const ch = spawn('node', [REFRESH, '--want', '4'], { stdio: ['ignore', out, out] });
    ch.on('exit', (c) => { say(`refresh 退出 ${c}`); resolve(); });
    ch.on('error', (e) => { say('refresh 启动失败 ' + e.message); resolve(); });
  });
}

say('daemon 启动，间隔 ' + EVERY_MS / 60000 + ' 分钟');
while (!stopping) {
  await runOnce();
  for (let i = 0; i < 120 && !stopping; i += 1) await sleep(10000);
}
say('daemon 停止');
