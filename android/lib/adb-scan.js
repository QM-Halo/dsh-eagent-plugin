/**
 * ADB_PORT_SCAN_V1：无线调试的端口每次开关都会换，Settings 里那串 `IP:port`
 * 抄一次就过期；mDNS 在 App 沙箱里又收不到组播（实测 adb mdns / zeroconf 都空）。
 *
 * 但本机回环能直连到 adb 自己的监听口（同一网络命名空间），所以：
 *   1. 全量扫 127.0.0.1 的临时端口段（Android 给 adbd 的是 30000-61000），
 *      只留下真正 accept 的端口；
 *   2. 再对这些端口发一次 TLS ClientHello（adbd 只讲 TLS，别的服务要么不回、
 *      要么直接回错协议），筛掉纯 TCP 服务；
 *   3. 交给调用方用 `adb connect` 复验 —— 只有 adb 自己认得自己的端口。
 *
 * 扫描本身是纯本地连接，不开外网、不碰设备设置。
 */
import net from 'node:net';
import tls from 'node:tls';

const SCAN_FROM = 30000;
const SCAN_TO = 61000;

/** 扫 `127.0.0.1` 上 [from, to] 里所有 accept 的端口。并发 512，单口 150ms 超时。 */
export function scanOpenPorts(from = SCAN_FROM, to = SCAN_TO, { concurrency = 512, timeoutMs = 150 } = {}) {
  return new Promise((resolve) => {
    const open = [];
    let next = from;
    let running = 0;
    let settled = false;

    const finishIfDone = () => {
      if (settled) return;
      if (running === 0 && next > to) {
        settled = true;
        resolve(open.sort((a, b) => a - b));
      }
    };

    const launch = () => {
      while (running < concurrency && next <= to) {
        const port = next++;
        running += 1;
        let done = false;
        const sock = net.connect({ host: '127.0.0.1', port });
        const settle = (ok) => {
          if (done) return;
          done = true;
          running -= 1;
          if (ok) open.push(port);
          try { sock.destroy(); } catch { /* ignore */ }
          if (next <= to) launch(); else finishIfDone();
        };
        sock.setTimeout(timeoutMs, () => settle(false));
        sock.once('connect', () => settle(true));
        sock.once('error', () => settle(false));
      }
      finishIfDone();
    };

    launch();
  });
}

/** 给一个端口发 TLS ClientHello（ALPN=adb），看对面是不是「讲 TLS 的服务」。
 *  adbd 在客户端证书不认识时也会先完成握手再发 alert，所以能拿到 TLS 层回应。
 *  返回 true = 像 adbd。 */
export function tlsLooksLikeAdbd(port, timeoutMs = 700) {
  return new Promise((resolve) => {
    let done = false;
    const sock = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ALPNProtocols: ['adb'] });
    const finish = (hit) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(hit);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('secureConnect', () => finish(true));
    sock.once('error', (e) => {
      const code = String((e && e.code) || '');
      const msg = String((e && e.message) || '');
      // 对面回了 TLS alert / 协议错误 → 是 TLS 服务；静默断开的普通 TCP 服务也走这里，
      // 所以后面还要用 adb connect 复验，这一步只负责把候选压到个位数。
      finish(code === 'ECONNRESET' || code === 'EPROTO' || /ssl|tls|alert|certificate/i.test(msg));
    });
  });
}

/** 扫描 + TLS 预筛，返回候选端口（最多 maxCandidates 个，按端口升序）。
 *  exclude 里放本插件自己的端口，避免把 8788/9222/3080 当候选。 */
export async function scanAdbCandidates({ exclude = [], maxCandidates = 16, from = SCAN_FROM, to = SCAN_TO } = {}) {
  const skip = new Set(exclude.filter((n) => Number.isFinite(n)).map((n) => Number(n)));
  const open = (await scanOpenPorts(from, to)).filter((p) => !skip.has(p));
  if (!open.length) return [];
  const flags = await Promise.all(open.map((p) => tlsLooksLikeAdbd(p)));
  const hit = open.filter((_, i) => flags[i]);
  const list = hit.length ? hit : open;
  return list.slice(0, maxCandidates);
}
