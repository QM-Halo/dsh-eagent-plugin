// WSL 内 CDP 本地转发器：监听 127.0.0.1:9228（可用环境变量 EAGENT_WSL_CDP_LISTEN_PORT 覆盖，如 9229），
// 转发到 Windows 侧网关 172.27.32.1:9228（cdp_fwd_win.cjs）。
const net = require('net');
const LISTEN_HOST = '127.0.0.1';
const LISTEN_PORT = Number(process.env.EAGENT_WSL_CDP_LISTEN_PORT) || 9228;
const TARGET_HOST = '172.27.32.1';
const TARGET_PORT = 9228;
let server = null;
function start() {
  server = net.createServer((client) => {
    const target = net.connect(TARGET_PORT, TARGET_HOST, () => { client.pipe(target); target.pipe(client); });
    target.on('error', () => client.destroy());
    client.on('error', () => target.destroy());
  });
  server.on('error', (e) => { console.error('wsl-cdpfwd server error:', e.message); setTimeout(start, 2000); });
  server.listen(LISTEN_PORT, LISTEN_HOST, () => { console.log('wsl-cdpfwd ' + LISTEN_HOST + ':' + LISTEN_PORT + ' -> ' + TARGET_HOST + ':' + TARGET_PORT); });
}
start();
setInterval(() => {}, 1000);
