/**
 * Bun 形态 TLS 传输层（TLS_FINGERPRINT_V1）。
 *
 * 为什么需要这一层：opencode 的免费网关按 **TLS ClientHello 指纹** 区分客户端。
 * 官方 opencode CLI 跑在 Bun 上，它的 ClientHello 是 BoringSSL 生成的、带
 * X25519MLKEM768 后量子密钥份额；Node 自带的 OpenSSL 表达不出这个形状，
 * 于是网关会把请求判成「非官方客户端」，直接回一个伪装成
 * `429 FreeUsageLimitError`（「免费额度用完」）的拒绝响应。
 *
 * 实测（同一请求体 / 同一套头，只换 TLS 实现）：
 *   Node https / fetch / curl  → 429 FreeUsageLimitError
 *   wreq-js（Rust + BoringSSL）→ 200，正常流式出字
 *
 * 所以「额度用完」绝大多数不是额度问题，是指纹问题；而一旦指纹正确，
 * 不同代理出口 IP 才真正对应不同的免费额度池。
 *
 * wreq-js 或它的原生绑定缺失时不硬失败：bunFetch 抛 code='NO_BUN_TRANSPORT'，
 * 调用方（lib/bridge-provider.js 的 streamChat）据此回退到 Node 原生 https
 * （能连上，但很可能被判 429）。
 */
/** 捕获到的官方 ClientHello 里的加密套件，按原顺序。 */
const CIPHER_NAMES = {
  0x1301: 'TLS_AES_128_GCM_SHA256',
  0x1302: 'TLS_AES_256_GCM_SHA384',
  0x1303: 'TLS_CHACHA20_POLY1305_SHA256',
  0xc02b: 'ECDHE-ECDSA-AES128-GCM-SHA256',
  0xc02f: 'ECDHE-RSA-AES128-GCM-SHA256',
  0xc02c: 'ECDHE-ECDSA-AES256-GCM-SHA384',
  0xc030: 'ECDHE-RSA-AES256-GCM-SHA384',
  0xcca9: 'ECDHE-ECDSA-CHACHA20-POLY1305',
  0xcca8: 'ECDHE-RSA-CHACHA20-POLY1305',
  0xc009: 'ECDHE-ECDSA-AES128-SHA',
  0xc013: 'ECDHE-RSA-AES128-SHA',
  0xc00a: 'ECDHE-ECDSA-AES256-SHA',
  0xc014: 'ECDHE-RSA-AES256-SHA',
  0x009c: 'AES128-GCM-SHA256',
  0x009d: 'AES256-GCM-SHA384',
  0x002f: 'AES128-SHA',
  0x0035: 'AES256-SHA',
};
const CIPHER_ORDER = [
  0x1301, 0x1302, 0x1303, 0xc02b, 0xc02f, 0xc02c, 0xc030, 0xcca9, 0xcca8,
  0xc009, 0xc013, 0xc00a, 0xc014, 0x009c, 0x009d, 0x002f, 0x0035,
];
/**
 * 同一个捕获里的扩展顺序。
 *
 * 0x0000（server_name / SNI）必须排在第一位：wreq 默认会把 SNI 追加到
 * 末尾，那样 JA3 会变成 `3af15aaa26d9ce20c4bacf0f12b6be0a`；把 0x0000
 * 显式写进排列后，抓包实测得到的 JA3 与官方二进制逐字节一致
 * （`1523504b38f0fae0d881d4b6554aac1b`）。
 */
const EXTENSION_ORDER = [
  0x0000, 0x0017, 0xff01, 0x000a, 0x000b, 0x0023, 0x0010,
  0x0005, 0x000d, 0x0012, 0x0033, 0x002d, 0x002b,
];
const BUN_CIPHER_LIST = CIPHER_ORDER.map((id) => CIPHER_NAMES[id]).join(':');
/** 签名算法，按捕获顺序（0x0807 = ed25519，0x0603 = ecdsa_secp521r1_sha512）。 */
const SIGALGS = [
  'ecdsa_secp256r1_sha256',
  'rsa_pss_rsae_sha256',
  'rsa_pkcs1_sha256',
  'ecdsa_secp384r1_sha384',
  'rsa_pss_rsae_sha384',
  'rsa_pkcs1_sha384',
  'rsa_pss_rsae_sha512',
  'rsa_pkcs1_sha512',
  'ed25519',
  'ECDSA+SHA512',
  'rsa_pkcs1_sha1',
].join(':');

/**
 * 复现官方握手的 emulation 块。
 * curvesList 比默认 profile 少了额外的 MLKEM768 组：官方只声明
 * X25519MLKEM768 / X25519 / P-256 / P-384 四个。
 */
export const BUN_TLS_EMULATION = {
  tlsOptions: {
    alpnProtocols: ['HTTP1'],
    greaseEnabled: false,
    enableEchGrease: false,
    alpsProtocols: [],
    enableOcspStapling: true,
    enableSignedCertTimestamps: true,
    cipherList: BUN_CIPHER_LIST,
    curvesList: 'X25519MLKEM768:X25519:P-256:P-384',
    sigalgsList: SIGALGS,
    extensionPermutation: EXTENSION_ORDER,
    permuteExtensions: false,
  },
};

let modulePromise;
async function loadWreq() {
  modulePromise ??= import('wreq-js')
    .then((mod) => (typeof mod.fetch === 'function' ? mod : null))
    .catch(() => null);
  return modulePromise;
}

/**
 * 用 Bun 形态发一次请求，返回 wreq 的 Response（`.body.getReader()` 可增量读 SSE）。
 *
 * `proxy` 接受 `http://`、`https://`、`socks5://`、`socks5h://` 等 URL 字符串。
 * 注意：wreq 的 `transport` 与 `proxy`/`browser`/`emulation` 互斥，所以这里
 * 每次都走 fetch 形式，不能预建 transport。
 */
export async function bunFetch(url, { method = 'GET', headers, body, timeout = 30000, proxy, signal } = {}) {
  const mod = await loadWreq();
  if (!mod) {
    throw Object.assign(new Error('缺少 Bun 形态 TLS 传输（wreq-js），无法通过网关指纹校验'), {
      code: 'NO_BUN_TRANSPORT',
    });
  }
  const init = {
    method,
    headers,
    body,
    disableDefaultHeaders: true,
    timeout,
    browser: 'chrome_149',
    emulation: BUN_TLS_EMULATION,
  };
  if (proxy) init.proxy = proxy;
  if (signal) init.signal = signal;
  return mod.fetch(url, init);
}
