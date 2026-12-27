// OC2_CAMOUFLAGE_V1：Bun 形状 TLS 指纹伪装。
// 从 dsh-opencode-bridge 的 lib/bun-transport.js 移植（只移植 TLS 仿真与传输创建，
// 不动 dsh-opencode-bridge 本身）。官方客户端跑在 Bun 上，网关的免费 lane 用 TLS
// ClientHello 形状区分 Bun 与 Node。Node 的 OpenSSL 无法表达该形状（套件顺序 + 后量子
// 密钥交换），所以这里交给 wreq-js（Rust + BoringSSL）按抓包复刻官方 ClientHello。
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
const EXTENSION_ORDER = [
    0x0017, 0xff01, 0x000a, 0x000b, 0x0023, 0x0010,
    0x0005, 0x000d, 0x0012, 0x0033, 0x002d, 0x002b,
];
const BUN_CIPHER_LIST = CIPHER_ORDER.map((id) => CIPHER_NAMES[id]).join(':');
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

/** 本机是否可用 Bun 形状传输。 */
export async function bunTransportAvailable() {
    return (await loadWreq()) !== null;
}

/**
 * 创建一个 fetch 兼容函数，握手是 Bun 形状（复刻官方 ClientHello）。
 * options.proxy 传 http(s) 代理（wreq-js 不支持 SOCKS5，SOCKS 出口另走 socks-dispatcher
 * 或原生隧道）。wreq 不可用时抛错，调用方回退到普通 fetch/http.request。
 */
export async function createBunFetch(options = {}) {
    const wreq = await loadWreq();
    if (!wreq) throw new Error('wreq-js is unavailable; cannot use the Bun-shaped transport');
    let transport;
    if (typeof wreq.createTransport === 'function') {
        transport = await wreq.createTransport({
            browser: 'chrome_149',
            emulation: BUN_TLS_EMULATION,
            poolIdleTimeout: 300_000,
            connectTimeout: options.timeoutMs,
            ...(options.proxy ? { proxy: options.proxy } : {}),
        });
    }
    const bunFetch = async (input, init = {}) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const signal = init.signal ?? (input instanceof Request ? input.signal : undefined);
        signal?.throwIfAborted?.();
        const body = typeof init.body === 'string' ? init.body : undefined;
        const response = await wreq.fetch(url, {
            method: init.method ?? 'POST',
            body,
            headers: init.headers,
            disableDefaultHeaders: true,
            timeout: options.timeoutMs,
            ...(signal ? { signal } : {}),
            ...(options.proxy ? { proxy: options.proxy } : {}),
            ...(transport ? { transport } : { browser: 'chrome_149', emulation: BUN_TLS_EMULATION }),
        }).catch((error) => {
            signal?.throwIfAborted?.();
            throw error;
        });
        return response;
    };
    if (transport) bunFetch.close = async () => { await transport.close().catch(() => { }); };
    return bunFetch;
}
