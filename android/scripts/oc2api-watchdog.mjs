/**
 * OC2API_WATCHDOG_V1：本机 opencode2api（127.0.0.1:8080）的看护进程。
 *
 * 背景：eagent 的 bridge 站点靠它把请求送到 opencode.ai。这个进程一旦退出，
 * eagent 报的就是 `tcp connect error: Connection refused (os error 111)`
 * —— 用户在 App 里看到的是 eagent_failed，其实只是本地网关没了。
 *
 * 规则（WT_V2）：
 *   1) 起进程前先探 /healthz：已经活着就只守着，绝不起第二个
 *      （两个进程抢 8080 会互相踢，形成「起了就退、退了又起」的风暴）。
 *   2) 子进程很快退出（<10 秒）说明有结构性问题（端口被占/配置错），
 *      退避到 10 秒再试，别把 CPU 烧在 fork 上。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const BIN = '/root/plugins/dsh-eagent-plugin/bin/opencode2api';
const CFG = '/root/plugins/dsh-eagent-plugin/bin/opencode2api-config.json';
const LOG = '/tmp/oc2api.out';
const WLOG = '/tmp/oc2api-watchdog.log';
const ENV_PROXY = '/root/plugins/dsh-eagent-plugin/scripts/eagent-env-proxy.mjs';
const ENV_PROXY_LOG = '/tmp/eagent-env-proxy.log';

const say = (msg) => {
  try { fs.appendFileSync(WLOG, `${new Date().toISOString()} ${msg}\n`); } catch { /* ignore */ }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function healthy() {
  try {
    const r = await fetch('http://127.0.0.1:8080/healthz', { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch { return false; }
}

// ENV_PROXY_WATCH_V1：DSH 的 eagent-pool provider 直连网关时 system 里没有
// `<env>` 块，会被上游当成非官方客户端回 429 FreeUsageLimitError。代理补上
// 这个块；它死了等同于账号池断了，这里和网关一起看护。
async function envProxyHealthy() {
  try {
    const r = await fetch('http://127.0.0.1:8082/healthz', { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch { return false; }
}

function envProxyExists() {
  try {
    for (const d of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const cmd = fs.readFileSync('/proc/' + d + '/cmdline', 'utf8');
        if (cmd.includes('eagent-env-proxy.mjs')) return true;
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return false;
}

async function ensureEnvProxy() {
  if (await envProxyHealthy()) return;
  if (envProxyExists()) return; // 刚启动或短暂卡顿，别重复拉起
  try {
    const out = fs.openSync(ENV_PROXY_LOG, 'a');
    const ch = spawn(process.execPath, [ENV_PROXY], { detached: true, stdio: ['ignore', out, out], env: { ...process.env } });
    ch.unref();
    try { fs.closeSync(out); } catch { /* ignore */ }
    say(`启动 env 注入代理 pid=${ch.pid}`);
  } catch (e) {
    say('启动 env 注入代理失败 ' + String((e && e.message) || e));
  }
}

function reapExisting() {
  try {
    for (const d of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue;
      const pid = Number(d);
      if (pid === process.pid) continue;
      try {
        // OC2API_KILL_BY_CMDLINE_V1：proot 里 /proc/<pid>/exe 是垫片，
        // 按 exe 认不出 opencode2api，改用 cmdline 识别。
        const cmd = fs.readFileSync('/proc/' + d + '/cmdline', 'utf8');
        if (cmd.includes('opencode2api') && cmd.includes('opencode2api-config.json')) { process.kill(pid, 'SIGKILL'); say('清理不健康实例 pid=' + pid); }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

let stopping = false;
process.on('SIGTERM', () => { stopping = true; });
process.on('SIGINT', () => { stopping = true; });
while (!stopping) {
  await ensureEnvProxy();
  if (await healthy()) { await sleep(4000); continue; }
  // UNHEALTHY_REAP_V1：进程还在、但 healthz 不是 ok（例如配置改了、上游全挂）时，
  // 不能直接起第二个 —— 它会因 EADDRINUSE 立刻退出，旧进程还占着 8080 继续返 503。
  // 先把旧实例收掉，再用新配置起。
  reapExisting();
  const out = fs.openSync(LOG, 'a');
  const startedAt = Date.now();
  const child = spawn(BIN, ['--config', CFG], { stdio: ['ignore', out, out] });
  say(`启动 opencode2api pid=${child.pid}`);
  const code = await new Promise((resolve) => {
    child.on('exit', (c, sig) => resolve(sig ? `signal:${sig}` : `code:${c}`));
    child.on('error', (e) => resolve(`spawn-error:${e && e.message}`));
  });
  try { fs.closeSync(out); } catch { /* ignore */ }
  const lived = Date.now() - startedAt;
  say(`opencode2api 退出 ${code}（存活 ${lived}ms）`);
  if (stopping) break;
  await sleep(lived < 10000 ? 10000 : 1500);
}
say('watchdog 停止');
