// WSL 内 CDP 本地转发器：监听 127.0.0.1:9228（可用环境变量 EAGENT_WSL_CDP_LISTEN_PORT 覆盖，如 9229），
// 转发到 Windows 侧网关 172.27.32.1:9228（cdp_fwd_win.cjs）。
const net = require('net');
const LISTEN_HOST = '127.0.0.1';
const LISTEN_PORT = Number(process.env.EAGENT_WSL_CDP_LISTEN_PORT) || 9228;
// WSL_CDP_TARGET_FALLBACK_V1：WSL 网络可能是 NAT 也可能是 mirrored/localhost 转发。
// 先试 127.0.0.1:9228（Windows 侧 localhost 转发），再回退旧网关 172.27.32.1:9228。
const TARGETS = [
  { host: process.env.EAGENT_WSL_CDP_TARGET_HOST || '127.0.0.1', port: Number(process.env.EAGENT_WSL_CDP_TARGET_PORT) || 9228 },
  { host: '172.27.32.1', port: 9228 },
];
let server = null;
function connectTarget(client, index = 0) {
  if (index >= TARGETS.length) { try { client.destroy(); } catch {} return; }
  const { host, port } = TARGETS[index];
  const target = net.connect(port, host);
  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    try { target.destroy(); } catch {}
    connectTarget(client, index + 1);
  }, 1500);
  target.once('connect', () => {
    if (settled) { try { target.destroy(); } catch {} return; }
    settled = true;
    clearTimeout(timer);
    client.pipe(target); target.pipe(client);
  });
  target.on('error', () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    try { target.destroy(); } catch {}
    connectTarget(client, index + 1);
  });
  client.on('error', () => { try { target.destroy(); } catch {} });
}
function start() {
  server = net.createServer((client) => {
    connectTarget(client, 0);
  });
  server.on('error', (e) => { console.error('wsl-cdpfwd server error:', e.message); setTimeout(start, 2000); });
  server.listen(LISTEN_PORT, LISTEN_HOST, () => { console.log('wsl-cdpfwd ' + LISTEN_HOST + ':' + LISTEN_PORT + ' -> ' + TARGETS[0].host + ':' + TARGETS[0].port + ' (fallback ' + TARGETS[1].host + ':' + TARGETS[1].port + ')'); });
}
start();
setInterval(() => {}, 1000);
