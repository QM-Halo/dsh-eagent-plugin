/**
 * proxy-import.js —— 代理文件解析（零依赖）
 *
 * 支持 txt / json / csv / yaml(.yml)，输出统一的代理 URL：
 *   http://user:pass@host:port
 *   socks5h://host:port
 * 也接受 host:port、user:pass@host:port、Clash 风格 {type,server,port,...}。
 *
 * 主要入口：
 *   parseProxySource(input, filename) -> { proxies, skipped, source }
 *   canonicalizeProxy(raw) -> string | null
 *   mergeProxyLists(existing, incoming) -> { proxies, added, dupe }
 */

const SCHEMES = new Set(['http', 'https', 'socks', 'socks4', 'socks4a', 'socks5', 'socks5h']);
const MAX_ENTRIES = 100000;

// 常见「这看起来是网站不是代理」的域名特征。用户贴进来的订阅里经常混着
// GitHub 加速镜像（ghproxy / jsdelivr / raw.githubusercontent 等），
// 这些当代理用只会白白浪费一轮 15 秒超时。
const LOOKS_LIKE_WEBSITE = /(^|\.)(github|githubusercontent|gitlab|jsdelivr|ghproxy|gh-proxy|unpkg|npmjs|cloudflare|google|microsoft|amazonaws|aliyun|tencentcloud|baidu|qq|163|bilibili|zhihu|twitter|x\.com|openai|anthropic|deepseek)\.(com|net|org|io|cn|dev|ai)$/i;

function isIpLike(host) {
  if (!host) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;  // IPv4
  if (host.includes(':')) return true;                      // IPv6
  return false;
}

function textOf(input) {
  if (typeof input === 'string') return input;
  try {
    if (Buffer.isBuffer(input)) return input.toString('utf8');
    if (input instanceof Uint8Array) return Buffer.from(input).toString('utf8');
    if (input instanceof ArrayBuffer) return Buffer.from(new Uint8Array(input)).toString('utf8');
  } catch { /* ignore */ }
  return String(input || '');
}

/** 整段内容是 base64 时尝试解码（很多订阅给的是 base64）。 */
function maybeBase64(text) {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes('\n')) return text;
  const compact = trimmed.replace(/\s+/g, '');
  if (compact.length < 32 || !/^[A-Za-z0-9+/=_-]+$/.test(compact)) return text;
  try {
    const out = Buffer.from(compact, 'base64').toString('utf8');
    if (/:\/\//.test(out) || /\n/.test(out) || /^\s*\d{1,3}(\.\d{1,3}){3}:\d+/.test(out)) return out;
  } catch { /* ignore */ }
  return text;
}

function splitAuth(s) {
  const at = s.lastIndexOf('@');
  if (at < 0) return { auth: '', hostPort: s };
  return { auth: s.slice(0, at), hostPort: s.slice(at + 1) };
}

/** 把各种写法收敛成一个规范的代理 URL；无法识别返回 null。 */
export function canonicalizeProxy(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  s = s.replace(/^["'\x60]+|["'\x60]+$/g, '').trim();
  if (!s) return null;
  if (/^(direct|none)$/i.test(s)) return 'direct';

  let url = '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    url = s;
  } else {
    // host:port / user:pass@host:port / [v6]:port
    const { auth, hostPort } = splitAuth(s);
    const hp = hostPort.replace(/^\[|\]$/g, '');
    const m = /^([^:\s/]+):(\d{1,5})$/.exec(hp);
    if (!m) return null;
    const host = m[1];
    const port = Number(m[2]);
    if (!port || port > 65535) return null;
    if (!/^[A-Za-z0-9._:-]+$/.test(host) && !/^[0-9a-f:]+$/i.test(host)) return null;
    url = 'http://' + (auth ? auth + '@' : '') + host + ':' + port;
  }

  let p;
  try { p = new URL(url); } catch { return null; }
  let type = (p.protocol || '').replace(/:$/, '').toLowerCase();
  if (type === 'socks') type = 'socks5h';
  if (!SCHEMES.has(type)) return null;
  const host = p.hostname;
  if (!host) return null;
  let port = Number(p.port);
  if (!port) port = type === 'http' ? 80 : type === 'https' ? 443 : 1080;
  if (port > 65535) return null;
  const user = p.username ? decodeURIComponent(p.username) : '';
  const pass = p.password ? decodeURIComponent(p.password) : '';
  const auth = user ? encodeURIComponent(user) + (pass ? ':' + encodeURIComponent(pass) : '') + '@' : '';
  const hostPart = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
  // 排除「网址冒充代理」：https://cdn.jsdelivr.net:443、https://github.com:443 这类
  // 是 GitHub 镜像/加速站，不是代理服务器。判断依据是：
  //   http/https 且带域名（不是 IP）、且路径/查询非空 → 网页链接
  //   http/https + 默认端口 + 域名 + 常见站点域名 → 网站
  if ((type === 'http' || type === 'https') && !isIpLike(host)) {
    if (p.pathname && p.pathname !== '/' && p.pathname !== '') return null;
    if (p.search || p.hash) return null;
    if (LOOKS_LIKE_WEBSITE.test(host) && (port === 443 || port === 80)) return null;
  }
  return type + '://' + auth + hostPart + ':' + port;
}

function objectToProxy(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const direct = obj.url || obj.uri || obj.proxy || obj.link;
  if (typeof direct === 'string' && /:\/\//.test(direct)) return direct;
  const host = obj.server || obj.host || obj.ip || obj.hostname;
  const port = obj.port || obj.portNumber;
  if (!host || !port) return null;
  const rawType = obj.type || obj.scheme || obj.protocol || obj.proxyType || 'http';
  const type = String(rawType).toLowerCase();
  const user = obj.username || obj.user || (obj.auth && obj.auth.username) || '';
  const pass = obj.password || obj.pass || (obj.auth && obj.auth.password) || '';
  const auth = user ? encodeURIComponent(user) + (pass ? ':' + encodeURIComponent(pass) : '') + '@' : '';
  return type + '://' + auth + host + ':' + port;
}

function collectFromJson(node, out) {
  if (node == null) return;
  if (typeof node === 'string') { out.push(node); return; }
  if (Array.isArray(node)) { for (const item of node) collectFromJson(item, out); return; }
  if (typeof node === 'object') {
    const proxy = objectToProxy(node);
    if (proxy) { out.push(proxy); return; }
    for (const value of Object.values(node)) {
      if (value && (typeof value === 'object' || typeof value === 'string')) collectFromJson(value, out);
    }
  }
}

function parseCsvRows(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((cell) => String(cell).trim()));
}

const HEADER_ALIASES = {
  host: ['host', 'server', 'ip', 'hostname', 'address', 'addr'],
  port: ['port', 'portnumber'],
  type: ['type', 'scheme', 'protocol', 'proxytype'],
  user: ['user', 'username', 'userid'],
  pass: ['pass', 'password', 'pwd'],
  url: ['url', 'uri', 'proxy', 'link'],
};

function headerIndex(header, names) {
  for (let i = 0; i < header.length; i++) {
    const h = String(header[i]).trim().toLowerCase().replace(/\s+/g, '');
    if (names.includes(h)) return i;
  }
  return -1;
}

function parseFromCsv(text) {
  const rows = parseCsvRows(text);
  if (!rows.length) return [];
  const out = [];
  const first = rows[0];
  const h = {
    host: headerIndex(first, HEADER_ALIASES.host),
    port: headerIndex(first, HEADER_ALIASES.port),
    type: headerIndex(first, HEADER_ALIASES.type),
    user: headerIndex(first, HEADER_ALIASES.user),
    pass: headerIndex(first, HEADER_ALIASES.pass),
    url: headerIndex(first, HEADER_ALIASES.url),
  };
  const hasHeader = h.host >= 0 || h.url >= 0 || (h.port >= 0 && h.type >= 0);
  const body = hasHeader ? rows.slice(1) : rows;
  for (const row of body) {
    if (h.url >= 0 && row[h.url]) { out.push(row[h.url]); continue; }
    if (h.host >= 0 && row[h.host]) {
      const type = h.type >= 0 && row[h.type] ? row[h.type] : 'http';
      const user = h.user >= 0 ? row[h.user] : '';
      const pass = h.pass >= 0 ? row[h.pass] : '';
      const port = h.port >= 0 ? row[h.port] : '';
      const auth = user ? user + (pass ? ':' + pass : '') + '@' : '';
      out.push(type + '://' + auth + row[h.host] + (port ? ':' + port : ''));
      continue;
    }
    // 无表头：单列直接当代理；host,port[,user,pass]
    if (row.length === 1) { out.push(row[0]); continue; }
    const cells = row.map((c) => String(c).trim());
    if (cells.length >= 2 && /^\d{1,5}$/.test(cells[1])) {
      const auth = cells[2] ? cells[2] + (cells[3] ? ':' + cells[3] : '') + '@' : '';
      out.push('http://' + auth + cells[0] + ':' + cells[1]);
    } else {
      out.push(cells.join(':'));
    }
  }
  return out;
}

function stripYamlComment(line) {
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"' || c === "'") quoted = !quoted;
    if (!quoted && c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function unquote(value) {
  return String(value || '').trim().replace(/^["']|["']$/g, '');
}

function splitFlow(body) {
  const parts = [];
  let cur = '', quoted = false;
  for (const c of body) {
    if (c === '"' || c === "'") quoted = !quoted;
    if (!quoted && c === ',') { parts.push(cur); cur = ''; } else cur += c;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

function parseFlowMap(body) {
  const obj = {};
  for (const part of splitFlow(String(body).trim().replace(/^\{|\}$/g, ''))) {
    const idx = part.indexOf(':');
    if (idx < 0) continue;
    obj[unquote(part.slice(0, idx))] = unquote(part.slice(idx + 1));
  }
  return obj;
}

/** 极简 YAML：只认代理列表和 proxies: 下的列表。 */
function parseFromYaml(text) {
  const out = [];
  let current = null;
  const flush = () => { if (current) { const p = objectToProxy(current); if (p) out.push(p); current = null; } };
  const lines = text.split('\n');
  let inProxies = true;
  for (const rawLine of lines) {
    const line = stripYamlComment(rawLine).replace(/\s+$/, '');
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();
    if (/^proxies\s*:/i.test(trimmed) || /^proxy\s*:/i.test(trimmed)) { inProxies = true; flush(); continue; }
    // 顶层的其它键（如 proxy-groups:）之后的行不再当作代理，直到遇到下一个列表
    if (indent === 0 && /^[A-Za-z_][\w-]*\s*:/.test(trimmed) && !/^proxies\s*:/i.test(trimmed)) { flush(); inProxies = false; continue; }
    if (!inProxies) continue;
    if (trimmed.startsWith('- ')) {
      flush();
      const rest = trimmed.slice(2).trim();
      if (!rest) { current = {}; continue; }
      if (rest.startsWith('{')) { current = parseFlowMap(rest); continue; }
      const idx = rest.indexOf(':');
      if (/^[^:\s]+:\d{1,5}$/.test(rest) || /:\/\//.test(rest)) {
        out.push(rest);
        current = null;
        continue;
      }
      if (idx > 0 && !/:\/\//.test(rest.slice(0, idx))) {
        current = {}; current[unquote(rest.slice(0, idx))] = unquote(rest.slice(idx + 1));
      } else {
        out.push(rest);
        current = null;
      }
      continue;
    }
    if (current && indent > 0) {
      const idx = trimmed.indexOf(':');
      if (idx > 0) current[unquote(trimmed.slice(0, idx))] = unquote(trimmed.slice(idx + 1));
      continue;
    }
    // 没有列表符号的纯文本行
    if (indent === 0) out.push(trimmed);
  }
  flush();
  return out;
}

function looksLikeYaml(text) {
  return /^\s*(proxies|proxy)\s*:/im.test(text) || /^\s*-\s*(type|server|host|protocol)\s*:/im.test(text);
}

function looksLikeJson(text) {
  const t = text.trim();
  return (t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'));
}

/** 纯文本：按行/逗号/分号拆，忽略注释。 */
function parseFromText(text) {
  const out = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/(^|\s)#.*$/, '').replace(/(^|\s)\/\/.*$/, '').trim();
    if (!line) continue;
    for (const piece of line.split(/[,;\s]+/)) {
      const p = piece.trim();
      if (p) out.push(p);
    }
  }
  return out;
}

/**
 * SEG64_IMPORT_V1（m18448）：认出「出口 IP 的格式」—— 也就是一个 IPv6 /64 段。
 *
 * 面板上每条出口显示的就是这个（`2a09:bac5:1f0a:1173`），用户复制粘贴过来的
 * 十有八九是它，而不是 socks5:// 开头的代理 URL。以前这种行一律算「无效」
 * 被丢掉，导 20 行提示「跳过 20 个」，等于功能没用。
 *
 * 它不是能连的代理（没有 host:port 就没有 socks 服务），所以单独归到
 * segments 里：用来登记「这些额度桶已经有主了」，不去污染代理池。
 */
const SEG64_RE = /^[0-9a-f]{1,4}(:[0-9a-f]{1,4}){3,7}$/i;

function seg64Of(raw) {
  const s = String(raw == null ? '' : raw).trim().replace(/^\[|\]$/g, '').replace(/\/\d{1,3}$/, '');
  if (!s || !SEG64_RE.test(s)) return '';
  const parts = s.toLowerCase().split(':').filter(Boolean).slice(0, 4);
  if (parts.length < 4) return '';
  return parts.map((x) => x.replace(/^0+(?=.)/, '')).join(':');
}

/**
 * 解析一个文件/一段文本里的代理。
 * @param {string|Buffer|Uint8Array} input 文件字节或文本
 * @param {string} filename 仅用于判断扩展名（可为空）
 */
export function parseProxySource(input, filename = '') {
  let text = maybeBase64(textOf(input));
  text = text.replace(/^\uFEFF/, '');
  const ext = String(filename || '').toLowerCase().split('.').pop();
  const isJson = ext === 'json' || looksLikeJson(text);
  const isCsv = ext === 'csv';
  const isYaml = ext === 'yaml' || ext === 'yml' || looksLikeYaml(text);

  let raw = [];
  let source = 'text';

  if (isJson) {
    source = 'json';
    try {
      const data = JSON.parse(text);
      collectFromJson(data, raw);
    } catch {
      raw = parseFromText(text);
      source = 'text';
    }
  } else if (isCsv) {
    source = 'csv';
    raw = parseFromCsv(text);
  } else if (isYaml) {
    source = 'yaml';
    raw = parseFromYaml(text);
    if (!raw.length) raw = parseFromText(text);
  } else {
    raw = parseFromText(text);
  }

  const proxies = [];
  const segments = [];
  const seen = new Set();
  const seenSeg = new Set();
  let skipped = 0;
  for (const item of raw.slice(0, MAX_ENTRIES)) {
    const value = canonicalizeProxy(item);
    if (value) {
      const key = value.toLowerCase();
      if (seen.has(key)) { skipped++; continue; }
      seen.add(key);
      proxies.push(value);
      continue;
    }
    // 认不出的再按「出口 IP 的格式」（IPv6 /64）试一次，两者都认（m18448）。
    const seg = seg64Of(item);
    if (seg) {
      if (seenSeg.has(seg)) { skipped++; continue; }
      seenSeg.add(seg);
      segments.push(seg);
      continue;
    }
    if (String(item || '').trim()) skipped++;
  }
  return { proxies, segments, skipped, source };
}

/**
 * 把新代理并入已有列表（去重、保序、限量）。
 *
 * PREPEND_IMPORT_V1：手动导入的一定排在最前面。原来新条目 push 到末尾，
 * 池子里已经有一万多条时装进去等于石沉大海——用户翻十屏也看不到自己刚导的那几条，
 * 面板「显示前 N 个」更是直接把它挡在外面（m09516）。
 */
export function mergeProxyLists(existing, incoming, limit = 20000, opts = {}) {
  const prepend = opts && opts.prepend === true;
  const list = Array.isArray(existing) ? existing.slice() : [];
  const seen = new Set(list.map((p) => String(p || '').trim().toLowerCase()).filter(Boolean));
  let added = 0, dupe = 0, overflow = 0;
  const fresh = [];
  for (const raw of Array.isArray(incoming) ? incoming : []) {
    const value = canonicalizeProxy(raw);
    const key = String(value || '').toLowerCase();
    if (!value) { dupe++; continue; }
    if (seen.has(key)) { dupe++; continue; }
    if (list.length + fresh.length >= limit) { overflow++; continue; }
    seen.add(key);
    fresh.push(value);
    added++;
  }
  return { proxies: prepend ? [...fresh, ...list] : [...list, ...fresh], added, dupe, overflow };
}

export { MAX_ENTRIES };
