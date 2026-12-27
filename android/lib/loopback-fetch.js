import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

/* EAGENT_DSH_COOKIE_V1
 * dsh-go 的 route guard 要求所有命名路由都带浏览器会话 cookie（/api 鉴权）。
 * 桥接是独立进程，没有 cookie，回调 /api/eagent/* 会 401。这里用 profile 里的
 * browser-session 密钥，按 @deepseek-ai/dsh-client-connection 的格式现签一个
 * 只用于 127.0.0.1 的回调 cookie，附在请求上。
 */
const DSH_HOME_LB = process.env.DSH_HOME || (fs.existsSync('/root/.dsh') ? '/root/.dsh' : path.join(os.homedir(), '.dsh'));
const CREDENTIALS_PATH = process.env.EAGENT_DSH_CREDENTIALS || path.join(DSH_HOME_LB, '.credentials.yaml');
const COOKIE_TTL_MS = 60 * 60 * 1000;
const secretCache = { mtimeMs: 0, bytes: undefined };
const cookieCache = new Map();

function base64url(buf) {
  return Buffer.from(buf).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

function readBrowserSecret() {
  try {
    const stat = fs.statSync(CREDENTIALS_PATH);
    if (secretCache.bytes && secretCache.mtimeMs === stat.mtimeMs) return secretCache.bytes;
    const text = fs.readFileSync(CREDENTIALS_PATH, 'utf8');
    const match = text.match(/client-connection\/browser-session:[\s\S]*?payload:[\s\S]*?secret:\s*([A-Za-z0-9_-]+)/u);
    if (!match) return undefined;
    const bytes = Buffer.from(match[1], 'base64url');
    if (bytes.byteLength !== 32) return undefined;
    secretCache.bytes = bytes;
    secretCache.mtimeMs = stat.mtimeMs;
    return bytes;
  } catch {
    return undefined;
  }
}

function cookieHeaderFor(authority) {
  const cached = cookieCache.get(authority);
  if (cached && cached.expiresAt - Date.now() > 120000) return cached.header;
  const secret = readBrowserSecret();
  if (!secret) return undefined;
  const issuedAt = Date.now();
  const expiresAt = issuedAt + COOKIE_TTL_MS;
  const body = base64url(Buffer.from(JSON.stringify({ version: 1, authority, issuedAt, expiresAt }), 'utf8'));
  const signature = base64url(crypto.createHmac('sha256', secret).update(body).digest());
  const name = 'dsh-auth-' + base64url(crypto.createHash('sha256').update(authority).digest());
  const header = `${name}=v1.${body}.${signature}`;
  cookieCache.set(authority, { header, expiresAt });
  return header;
}

function withHostCookie(url, options) {
  const authority = url.host;
  if (!authority) return options;
  const cookie = cookieHeaderFor(authority);
  if (!cookie) return options;
  const headers = new Headers(options.headers || undefined);
  if (headers.has('cookie')) return options;
  headers.set('cookie', cookie);
  return { ...options, headers };
}

export async function loopbackFetch(url, options = {}, { fetcher = globalThis.fetch, delayMs = 350, attempts = 3 } = {}) {
  const address = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname)) throw new Error('桥接请求必须使用本机地址');
  const readOnly = ['GET', 'HEAD'].includes(String(options.method || 'GET').toUpperCase());
  const signed = withHostCookie(address, options);
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    signed.signal?.throwIfAborted();
    try {
      return await fetcher(url, signed);
    } catch (error) {
      signed.signal?.throwIfAborted();
      const code = error?.cause?.code || error?.code;
      const beforeConnection = ['EACCES', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code);
      const interruptedRead = readOnly && ['ECONNRESET', 'UND_ERR_SOCKET', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'].includes(code);
      if (attempt + 1 >= attempts || !(beforeConnection || interruptedRead)) throw error;
      await delay(delayMs * (attempt + 1), undefined, { signal: signed.signal });
    }
  }
}
