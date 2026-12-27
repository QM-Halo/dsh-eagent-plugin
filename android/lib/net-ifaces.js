/**
 * NET_IFACES_ONE_SOURCE_V1（m15797）：本机网卡 IPv4 枚举原来在 index.js 与
 * lib/http-bridge.js 里各抄了一份逐字相同的循环（只差后面拿它做什么）。
 * index.js 是插件宿主进程，http-bridge.js 是单独起的桥接进程，两边都要用，
 * 所以抽成这个共享模块，别再抄第三份。
 */
import os from 'node:os';

/** 本机所有可用的 IPv4 地址 + 同网段网关 .1（热点模式 adbd 常监听在 .1 上）。
 *  排除回环与 169.254 链路本地。 */
export function localIpv4Candidates() {
  const ips = new Set();
  try {
    const ifs = os.networkInterfaces();
    for (const name of Object.keys(ifs)) {
      for (const it of ifs[name] || []) {
        const fam = String(it.family || '');
        if (fam !== 'IPv4' && fam !== '4') continue;
        const a = String(it.address || '');
        if (!a || a.startsWith('127.') || a.startsWith('169.254.')) continue;
        ips.add(a);
        const p = a.split('.');
        if (p.length === 4) ips.add(`${p[0]}.${p[1]}.${p[2]}.1`);
      }
    }
  } catch { /* 拿不到网卡就当没有 */ }
  return ips;
}
