/** 简单守护：mihomo 退出就重拉，记退出码。 */
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VG = path.join(path.resolve(__dirname,'..'), '.warp', 'vpngate');
const LOG = VG + '/supervisor.log';
const say = (m) => { try { fs.appendFileSync(LOG, new Date().toISOString() + ' ' + m + '\n'); } catch {} };
let stop = false;
process.on('SIGTERM', () => { stop = true; });
process.on('SIGINT', () => { stop = true; });
while (!stop) {
  const out = fs.openSync(VG + '/mihomo.log', 'a');
  const MIHOMO = process.env.WG_MIHOMO || path.join(os.homedir(), 'workspace', 'mihomo', 'mihomo');
  const ch = spawn(MIHOMO, ['-d', VG, '-f', VG + '/config.yaml'], { stdio: ['ignore', out, out] });
  try { fs.writeFileSync(VG + '/mihomo.pid', String(ch.pid)); } catch {}
  say('mihomo started pid=' + ch.pid);
  const t0 = Date.now();
  const code = await new Promise((r) => { ch.on('exit', (c, s) => r(s ? 'sig:' + s : 'code:' + c)); ch.on('error', (e) => r('err:' + e.message)); });
  say(`mihomo exited ${code} after ${Date.now() - t0}ms`);
  if (stop) break;
  await new Promise((r) => setTimeout(r, 4000));
}
say('supervisor stopped');
