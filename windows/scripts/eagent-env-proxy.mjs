#!/usr/bin/env node
/**
 * EAGENT_ENV_INJECT_V1：给 EAgent 账号池（llm-pi-ai → 8080 网关）的请求补上
 * OpenCode 协议闸门要求的 `<env>` 块。
 *
 * 背景：上游 opencode.ai 的免费层会检查 system 里是否带官方环境块；缺了就回
 * 429 FreeUsageLimitError（假的“额度用完”）。EAgent 自己的探活/桥接都带了
 * 环境块，只有 DSH 的 eagent-pool provider 直连网关时没带。
 *
 * 行为：
 *   - 只监听 127.0.0.1:8082，所有请求透明转发到 127.0.0.1:8080
 *   - 仅对 POST .../chat/completions 的 JSON 请求体做处理
 *   - system 里已有 <env> 就原样转发（不重复注入）
 *   - 没有 system 消息就补一条在最前面；有就追加到第一条 system 末尾
 *   - 流式响应原样透传，不缓冲响应
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LISTEN_HOST = process.env.EAGENT_ENV_PROXY_HOST || '127.0.0.1';
const LISTEN_PORT = Number(process.env.EAGENT_ENV_PROXY_PORT || (process.platform === 'win32' ? 18084 : 8082));
const UPSTREAM_HOST = process.env.EAGENT_ENV_UPSTREAM_HOST || '127.0.0.1';
const UPSTREAM_PORT = Number(process.env.EAGENT_ENV_UPSTREAM_PORT || (process.platform === 'win32' ? 18082 : 8080));
const LOG = process.env.EAGENT_ENV_PROXY_LOG || (process.platform === 'win32' ? path.join(os.tmpdir(), 'eagent-env-proxy.log') : '/tmp/eagent-env-proxy.log');
const MAX_BODY = 64 * 1024 * 1024;
const DEFAULT_WORKDIR = process.env.EAGENT_ENV_WORKDIR || os.homedir();

let injectedCount = 0;

function log(msg) {
  try { fs.appendFileSync(LOG, `${new Date().toISOString()} ${msg}\n`); } catch { /* ignore */ }
}

function tmpOpencodeDir() {
  const base = path.join(os.tmpdir(), 'opencode');
  try { fs.mkdirSync(base, { recursive: true }); } catch { /* ignore */ }
  try { return fs.realpathSync(base); } catch { return base; }
}

function gitRootOf(dir) {
  let cur = dir;
  for (;;) {
    try { if (fs.existsSync(path.join(cur, '.git'))) return cur; } catch { /* ignore */ }
    const parent = path.join(cur, '..');
    if (parent === cur) return undefined;
    cur = parent;
  }
}

function envBlock(cwd) {
  const tmp = tmpOpencodeDir();
  const root = gitRootOf(cwd);
  return [
    '<env>',
    `  Working directory: ${cwd}`,
    `  Workspace root folder: ${root ?? cwd}`,
    `  Is directory a git repo: ${root !== undefined ? 'yes' : 'no'}`,
    `  Platform: ${process.platform || 'linux'}`,
    `  Prefer ${tmp} over generic system temporary directories such as /tmp; it is pre-created and approved for external access.`,
    '</env>',
  ].join('\n');
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((p) => {
    if (typeof p === 'string') return p;
    if (p && typeof p.text === 'string') return p.text;
    return '';
  }).join('\n');
}

function detectWorkdir(messages) {
  let sysText = '';
  if (Array.isArray(messages)) {
    for (const m of messages) {
      if (m && (m.role === 'system' || m.role === 'developer')) sysText += contentToText(m.content) + '\n';
    }
  }
  const m = /Current working directory:\s*"?([^\s"\n]+)"?/i.exec(sysText);
  if (m) {
    try { if (fs.statSync(m[1]).isDirectory()) return m[1]; } catch { /* ignore */ }
  }
  for (const cand of [DEFAULT_WORKDIR, os.homedir(), path.parse(process.cwd()).root]) {
    try { if (cand && fs.statSync(cand).isDirectory()) return cand; } catch { /* ignore */ }
  }
  return '/';
}

function buildEnvText(messages) {
  return `Today's date: ${new Date().toISOString().slice(0, 10)}\n\nHere is some useful information about the environment you are running in:\n${envBlock(detectWorkdir(messages))}`;
}

function hasEnvBlock(s) {
  return typeof s === 'string' && s.includes('<env>') && s.includes('</env>');
}

/** 返回是否改动了 body。 */
function injectEnv(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;

  if (Array.isArray(body.messages)) {
    const msgs = body.messages;
    for (const m of msgs) {
      if (m && m.role === 'system' && hasEnvBlock(contentToText(m.content))) return false;
    }
    const envText = buildEnvText(msgs);
    const idx = msgs.findIndex((m) => m && m.role === 'system');
    if (idx >= 0) {
      const m = msgs[idx];
      if (Array.isArray(m.content)) {
        m.content.push({ type: 'text', text: envText });
      } else if (typeof m.content === 'string' && m.content) {
        m.content = m.content + '\n\n' + envText;
      } else {
        m.content = envText;
      }
    } else {
      msgs.unshift({ role: 'system', content: envText });
    }
    return true;
  }

  if (typeof body.system === 'string') {
    if (hasEnvBlock(body.system)) return false;
    body.system = body.system ? body.system + '\n\n' + buildEnvText([]) : buildEnvText([]);
    return true;
  }
  if (Array.isArray(body.system)) {
    if (hasEnvBlock(contentToText(body.system))) return false;
    body.system.push({ type: 'text', text: buildEnvText([]) });
    return true;
  }
  return false;
}

const server = http.createServer((req, res) => {
  const url = String(req.url || '/');
  if (req.method === 'GET' && (url === '/healthz' || url === '/health')) {
    const payload = JSON.stringify({ ok: true, service: 'eagent-env-proxy', upstream: `http://${UPSTREAM_HOST}:${UPSTREAM_PORT}`, injected: injectedCount });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(payload) });
    res.end(payload);
    return;
  }

  const chunks = [];
  let size = 0;
  let aborted = false;
  req.on('data', (c) => {
    if (aborted) return;
    size += c.length;
    if (size > MAX_BODY) {
      aborted = true;
      res.writeHead(413, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: 'env proxy: request body too large', type: 'proxy_error' } }));
      req.destroy();
      return;
    }
    chunks.push(c);
  });
  req.on('error', (e) => {
    log(`request error ${req.method} ${url}: ${e.message}`);
    if (!res.headersSent) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: 'env proxy: bad request: ' + e.message, type: 'proxy_error' } }));
    } else {
      res.destroy();
    }
  });
  req.on('end', () => {
    if (aborted) return;
    let body = Buffer.concat(chunks);
    const isChat = req.method === 'POST' && /\/chat\/completions(?:\?|$)/.test(url);
    if (isChat && body.length) {
      try {
        const json = JSON.parse(body.toString('utf8'));
        if (injectEnv(json)) {
          body = Buffer.from(JSON.stringify(json), 'utf8');
          injectedCount += 1;
          if (injectedCount <= 5 || injectedCount % 100 === 0) log(`env injected (${injectedCount})`);
        }
      } catch (e) {
        log(`inject skipped (${req.method} ${url}): ${e.message}`);
      }
    }

    const headers = { ...req.headers };
    headers.host = `${UPSTREAM_HOST}:${UPSTREAM_PORT}`;
    headers['content-length'] = String(body.length);
    delete headers['transfer-encoding'];

    const up = http.request({
      host: UPSTREAM_HOST,
      port: UPSTREAM_PORT,
      method: req.method,
      path: url,
      headers,
    }, (ur) => {
      res.writeHead(ur.statusCode || 502, ur.headers);
      ur.pipe(res);
      ur.on('error', (e) => { log(`upstream response error ${url}: ${e.message}`); res.destroy(); });
    });
    up.on('error', (e) => {
      log(`upstream error ${req.method} ${url}: ${e.message}`);
      if (!res.headersSent) {
        const msg = JSON.stringify({ error: { message: 'env proxy: upstream unreachable: ' + e.message, type: 'proxy_error' } });
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(msg) });
        res.end(msg);
      } else {
        res.destroy();
      }
    });
    res.on('close', () => {
      if (!res.writableEnded) up.destroy();
    });
    up.end(body);
  });
});

server.on('clientError', (_err, socket) => {
  try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch { /* ignore */ }
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  log(`listening on http://${LISTEN_HOST}:${LISTEN_PORT} -> http://${UPSTREAM_HOST}:${UPSTREAM_PORT}`);
});

function shutdown() {
  try { server.close(() => process.exit(0)); } catch { process.exit(0); }
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
