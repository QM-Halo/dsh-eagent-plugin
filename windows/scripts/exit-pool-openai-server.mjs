#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bridgeSend, DEFAULT_BRIDGE_MODELS } from '../lib/bridge-provider.js';
import { planBridgeTools } from '../lib/bridge-native-tools.js';
import { warpStatus } from '../lib/warp-egress.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.resolve(HERE, '..', 'config.json');
const PORT = Number(process.env.EAGENT_EXIT_POOL_PORT) || (process.platform === 'win32' ? 18790 : 8790);
const HOST = process.env.EAGENT_EXIT_POOL_HOST || '127.0.0.1';
const SITE_ID = 'opencode-bridge';
function resolveToken() {
  const fromEnv = String(process.env.EAGENT_EXIT_POOL_API_KEY || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const home = process.env.DSH_HOME || path.join(process.env.HOME || os.homedir(), '.dsh');
    const raw = fs.readFileSync(path.join(home, '.credentials.yaml'), 'utf8');
    const hit = raw.match(/^\s*EAGENT_EXIT_POOL_API_KEY:\s*(.+?)\s*$/m);
    if (hit) return hit[1].replace(/^['"]|['"]$/g, '').trim();
  } catch { /* 无凭证文件时退化为仅回环访问 */ }
  return '';
}
const TOKEN = resolveToken();
const MAX_BODY = 32 * 1024 * 1024;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'authorization,content-type',
};

function isLoopbackUrl(raw) {
  return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(String(raw || ''));
}

// POOL_LIVE_REFRESH_V1：8790 每次读站点前，先用此刻真正在跑的 WARP 隧道
// 刷新 opencode-bridge.proxies。原来只靠插件面板的定时 sync 写 config.json，
// 一旦那个定时器没跑/被重载丢掉，池子里就只剩死端口或干脆为空 → 用户看到
// 长时间不出字，最后 503 NO_PROXY。这里在服务端自愈，不依赖面板心跳。
function refreshSiteProxies(site) {
  try {
    const st = warpStatus();
    const live = (st.running || []).filter((r) => r && !r.static && r.proxy).map((r) => String(r.proxy));
    if (!live.length) return site.proxies;
    const cur = Array.isArray(site.proxies) ? site.proxies.map((p) => String(p).trim()).filter(Boolean) : [];
    const isLocal = (p) => /^socks5:\/\/127\.0\.0\.1:\d+$/i.test(String(p || ''));
    const liveSet = new Set(live);
    // 保留非本机（手动导入）的；本机的只留此刻在跑的，顺序沿用旧表，再补新在跑的。
    const next = [];
    for (const p of cur) {
      if (!isLocal(p)) next.push(p);
      else if (liveSet.has(p) && !next.includes(p)) next.push(p);
    }
    for (const p of live) if (!next.includes(p)) next.push(p);
    if (next.join('|') !== cur.join('|')) {
      site.proxies = next;
      try { fs.writeFileSync(CONFIG_PATH, JSON.stringify({ ...JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')), sites: (JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')).sites || []).map((s) => (String(s.id || '') === SITE_ID ? { ...s, proxies: next } : s)) }, null, 2)); } catch { /* ignore */ }
    }
    return next;
  } catch { return site.proxies; }
}

function loadExitSite() {
  const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const site = (Array.isArray(cfg.sites) ? cfg.sites : []).find((s) => String(s.id || '') === SITE_ID);
  if (!site) {
    throw Object.assign(new Error(`config.json 里没有出口池站点 ${SITE_ID}`), { code: 'NO_EXIT_SITE' });
  }
  refreshSiteProxies(site);
  const baseUrl = String(site.baseUrl || site.url || '').trim();
  if (!baseUrl) {
    throw Object.assign(new Error(`出口池站点 ${SITE_ID} 没有 baseUrl`), { code: 'NO_EXIT_BASE' });
  }
  if (isLoopbackUrl(baseUrl)) {
    throw Object.assign(new Error(`出口池站点 ${SITE_ID} 指向本机 ${baseUrl}，不能复用账号池网关`), { code: 'EXIT_SITE_MIXED' });
  }
  return { ...site, kind: 'bridge', baseUrl };
}

function sendJson(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function errorBody(message, code) {
  return { error: { message: String(message || 'exit pool error'), type: 'exit_pool_error', code: String(code || 'exit_pool_error') } };
}

function mapError(err) {
  const code = String((err && err.code) || '');
  const message = String((err && err.message) || err || 'exit pool error');
  let status = 502;
  if (code === 'FREE_USAGE_LIMIT' || code === 'RATE_LIMIT' || /FreeUsageLimit|额度用完|free usage limit|触发限流/i.test(message)) status = 429;
  else if (code === 'NO_PROXY' || code === 'PROXY_CONNECT_TIMEOUT' || code === 'NO_EXIT_SITE' || code === 'NO_EXIT_BASE' || code === 'EXIT_SITE_MIXED') status = 503;
  else if (code === 'ABORTED') status = 499;
  return { status, code: code || 'exit_pool_error', message };
}

const EXIT_STATE_PATH = path.resolve(HERE, '..', '.warp', 'exit-state.json');

function isQuotaText(text) {
  return /额度|429|FREE_USAGE_LIMIT|RATE_LIMIT|free usage|quota/i.test(String(text || ''));
}

function parseResetMs(text) {
  const raw = String(text || '');
  let ms = 0;
  const hours = raw.match(/(\d+)\s*(?:个)?小时/);
  const minutes = raw.match(/(\d+)\s*分(?:钟)?/);
  if (hours) ms += Number(hours[1]) * 3600000;
  if (minutes) ms += Number(minutes[1]) * 60000;
  return ms;
}

function quotaResetFromState() {
  try {
    const state = JSON.parse(fs.readFileSync(EXIT_STATE_PATH, 'utf8'));
    const now = Date.now();
    let min = 0;
    for (const item of Object.values(state || {})) {
      if (!item || item.kind !== 'quota') continue;
      if (now - Number(item.at || 0) > 15 * 60 * 1000) continue;
      const reset = Number(item.resetInMs) || 0;
      if (reset > 0 && (!min || reset < min)) min = reset;
    }
    return min;
  } catch { return 0; }
}

function formatReset(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return '';
  const total = Math.ceil(value / 60000);
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  if (hours > 0 && minutes > 0) return `，约 ${hours} 小时 ${minutes} 分钟后重置`;
  if (hours > 0) return `，约 ${hours} 小时后重置`;
  return `，约 ${minutes} 分钟后重置`;
}

function quotaBody(resetMs, netHits = 0) {
  const reset = Number(resetMs) > 0 ? Number(resetMs) : quotaResetFromState();
  const extra = netHits > 0 ? `；另有 ${netHits} 条出口线路不可用` : '';
  const body = errorBody(`出口池今日免费额度已用完${formatReset(reset)}${extra}`, 'FREE_USAGE_LIMIT');
  if (reset > 0) body.error.reset_in_ms = reset;
  return body;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('请求体过大'), { code: 'BODY_TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part.text === 'string') return part.text;
      if (part && (part.type === 'image_url' || part.type === 'input_image')) return '[image]';
      return '';
    }).filter(Boolean).join('\n');
  }
  return String(content);
}

function normalizeToolCalls(calls) {
  if (!Array.isArray(calls)) return [];
  const out = [];
  calls.forEach((call, index) => {
    const fn = call && (call.function || call);
    const name = String((fn && fn.name) || '').trim();
    if (!name) return;
    const rawArgs = fn && fn.arguments !== undefined ? fn.arguments : (call && call.arguments);
    const args = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs == null ? {} : rawArgs);
    out.push({
      id: String((call && call.id) || `call_${index}`),
      type: 'function',
      function: { name, arguments: args },
    });
  });
  return out;
}

function normalizeMessages(messages) {
  if (!Array.isArray(messages) || !messages.length) {
    throw Object.assign(new Error('messages 不能为空'), { code: 'BAD_MESSAGES' });
  }
  const out = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role === 'developer' ? 'system' : String(msg.role || '');
    if (!role) continue;
    const text = textOf(msg.content);
    if (role === 'assistant') {
      const item = { role, content: text || null };
      const calls = normalizeToolCalls(msg.tool_calls);
      if (calls.length) item.tool_calls = calls;
      for (const key of ['reasoning_content', 'reasoning', 'reasoning_details', 'reasoning_opaque', 'reasoning_text']) {
        if (msg[key] !== undefined) item[key] = msg[key];
      }
      if (typeof msg.name === 'string' && msg.name) item.name = msg.name;
      out.push(item);
      continue;
    }
    if (role === 'tool') {
      if (!msg.tool_call_id) continue;
      const item = { role, tool_call_id: String(msg.tool_call_id), content: text };
      if (typeof msg.name === 'string' && msg.name) item.name = msg.name;
      out.push(item);
      continue;
    }
    out.push({ role, content: text });
  }
  if (!out.length) throw Object.assign(new Error('messages 里没有可用消息'), { code: 'BAD_MESSAGES' });
  injectEnvBlock(out);
  return out;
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

function detectWorkdir(messages) {
  let sysText = '';
  for (const m of messages) {
    if (m && m.role === 'system') sysText += String(m.content || '') + '\n';
  }
  const hit = /Current working directory:\s*"?([^\s"\n]+)"?/i.exec(sysText);
  if (hit) {
    try { if (fs.statSync(hit[1]).isDirectory()) return hit[1]; } catch { /* ignore */ }
  }
  for (const cand of [path.join(os.homedir(), 'workspace'), os.homedir(), process.cwd(), '/']) {
    try { if (fs.statSync(cand).isDirectory()) return cand; } catch { /* ignore */ }
  }
  return '/';
}

function injectEnvBlock(messages) {
  const hasEnv = messages.some((m) => m.role === 'system' && String(m.content || '').includes('<env>') && String(m.content || '').includes('</env>'));
  if (hasEnv) return;
  const envText = `Today's date: ${new Date().toISOString().slice(0, 10)}\n\nHere is some useful information about the environment you are running in:\n${envBlock(detectWorkdir(messages))}`;
  const index = messages.findIndex((m) => m.role === 'system');
  if (index >= 0) {
    messages[index].content = messages[index].content ? `${messages[index].content}\n\n${envText}` : envText;
  } else {
    messages.unshift({ role: 'system', content: envText });
  }
}

function normalizeTools(tools) {
  if (!Array.isArray(tools) || !tools.length) return null;
  const out = [];
  for (const tool of tools) {
    const fn = tool && (tool.function || tool);
    const name = String((fn && fn.name) || '').trim();
    if (!name) continue;
    out.push({
      type: 'function',
      function: {
        name,
        description: String((fn && fn.description) || ''),
        parameters: (fn && fn.parameters && typeof fn.parameters === 'object') ? fn.parameters : { type: 'object', properties: {} },
      },
    });
  }
  return out.length ? out : null;
}

function planExitTools(tools) {
  if (!tools) return { tools: null, wireToCaller: new Map() };
  const planned = planBridgeTools(tools.map((tool) => tool.function));
  const wireTools = planned.wireTools.map((tool) => {
    const wire = tool.function.name;
    const real = planned.wireToCaller.get(wire);
    if (!real || real.toLowerCase().replace(/[^a-z0-9]/g, '') === wire) return tool;
    return {
      ...tool,
      function: {
        ...tool.function,
        description: `${String(tool.function.description || '').slice(0, 3900)}（真实工具名 ${real}）`,
      },
    };
  });
  return { tools: wireTools, wireToCaller: planned.wireToCaller };
}

function restoreToolCallNames(calls, wireToCaller) {
  return calls.map((call) => {
    const wire = call?.function?.name;
    const real = wireToCaller.get(wire) || wire;
    return real && real !== wire ? { ...call, function: { ...call.function, name: real } } : call;
  });
}

function bareModel(raw) {
  return String(raw || '').trim().replace(/^opencode-pool\//, '').replace(/^opencode\//, '') || DEFAULT_BRIDGE_MODELS[0];
}

function openAiToolCalls(calls) {
  if (!Array.isArray(calls)) return [];
  return calls.map((call, index) => ({
    id: String(call.id || `call_${index}`),
    type: 'function',
    function: { name: String(call.name || ''), arguments: String(call.argsRaw || '{}') },
  })).filter((call) => call.function.name);
}

function authorized(req) {
  if (!TOKEN) return true;
  return String(req.headers.authorization || '') === `Bearer ${TOKEN}`;
}

async function handleChat(req, res) {
  if (!authorized(req)) {
    sendJson(res, 401, errorBody('出口池 API key 不正确', 'unauthorized'));
    return;
  }
  let body;
  let rawBody = '';
  try {
    rawBody = await readBody(req);
    body = JSON.parse(rawBody);
  } catch (err) {
    sendJson(res, 400, errorBody(err && err.message, 'BAD_JSON'));
    return;
  }

  let messages;
  let tools;
  let plannedTools = { tools: null, wireToCaller: new Map() };
  try {
    messages = normalizeMessages(body.messages);
    tools = normalizeTools(body.tools);
    plannedTools = planExitTools(tools);
  } catch (err) {
    sendJson(res, 400, errorBody(err && err.message, err && err.code));
    return;
  }

  const model = bareModel(body.model);
  const stream = body.stream === true;
  const controller = new AbortController();
  let timedOut = false;
  let quotaHits = 0;
  let netHits = 0;
  let quotaResetMs = 0;
  const noteProgress = (info) => {
    const text = String((info && info.proxyError) || '');
    if (!text) return;
    if (isQuotaText(text)) {
      quotaHits += 1;
      const parsedReset = parseResetMs(text);
      if (parsedReset > 0) quotaResetMs = quotaResetMs > 0 ? Math.min(quotaResetMs, parsedReset) : parsedReset;
      return;
    }
    netHits += 1;
  };
  const timeoutMs = Math.max(5000, Number(process.env.EAGENT_EXIT_POOL_REQUEST_TIMEOUT_MS) || 300000);
  const timer = setTimeout(() => {
    if (timedOut) return;
    timedOut = true;
    controller.abort();
    if (!res.writableEnded && !res.destroyed) {
      sendJson(res, 504, errorBody('出口池请求超时：所有候选出口都没能在时限内给出答复', 'EXIT_TIMEOUT'));
    }
  }, timeoutMs);
  timer.unref?.();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.on('close', onClose);

  try {
    const site = loadExitSite();
    site.model = model;
    const result = await bridgeSend(site, '', {
      agentId: 'exit-pool-openai',
      messages,
      nativeTools: plannedTools.tools,
      rawCalls: true,
      signal: controller.signal,
      onProgress: noteProgress,
      reasoningEffort: body.reasoning_effort || (body.reasoning && body.reasoning.effort) || '',
    });
    if (res.writableEnded || res.destroyed) return;

    const text = String(result && result.text || '');
    const reasoning = String(result && result.reasoning || '');
    const toolCalls = restoreToolCallNames(openAiToolCalls(result && result.toolCalls), plannedTools.wireToCaller);
    const created = Math.floor(Date.now() / 1000);
    const id = `chatcmpl-exit-${Date.now().toString(36)}`;

    if (!stream) {
      const message = { role: 'assistant', content: text || null };
      if (reasoning) message.reasoning_content = reasoning;
      if (toolCalls.length) message.tool_calls = toolCalls;
      sendJson(res, 200, {
        id,
        object: 'chat.completion',
        created,
        model,
        choices: [{ index: 0, message, finish_reason: toolCalls.length ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      });
      return;
    }

    res.writeHead(200, {
      ...CORS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const base = { id, object: 'chat.completion.chunk', created, model };
    const send = (delta, finishReason = null) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`);
    };
    send({ role: 'assistant' });
    if (reasoning) send({ reasoning_content: reasoning });
    if (text) send({ content: text });
    if (toolCalls.length) {
      send({ tool_calls: toolCalls.map((call, index) => ({ index, ...call })) });
    }
    send({}, toolCalls.length ? 'tool_calls' : 'stop');
    res.write('data: [DONE]\n\n');
    res.end();
  } catch (err) {
    if (timedOut) {
      if (!res.writableEnded && !res.destroyed) sendJson(res, 504, errorBody('出口池请求超时：当前出口额度耗尽或线路不可用', 'EXIT_TIMEOUT'));
      return;
    }
    const info = mapError(err);
    if (res.writableEnded || res.destroyed) return;
    const out = errorBody(info.message, info.code);
    if (info.status === 429) {
      const reset = parseResetMs(info.message) || quotaResetMs || quotaResetFromState();
      if (reset > 0) {
        out.error.reset_in_ms = reset;
        out.error.message = `出口池今日免费额度已用完${formatReset(reset)}${netHits > 0 ? `；另有 ${netHits} 条出口线路不可用` : ''}`;
      }
    }
    sendJson(res, info.status, out);
  } finally {
    clearTimeout(timer);
    res.off('close', onClose);
  }
}

const server = http.createServer(async (req, res) => {
  const url = String(req.url || '/').split('?')[0];
  const method = String(req.method || 'GET').toUpperCase();

  if (method === 'OPTIONS') {
    res.writeHead(204, CORS);
    res.end();
    return;
  }

  if (url === '/health') {
    let site = null;
    try {
      const s = loadExitSite();
      site = { id: s.id, baseUrl: s.baseUrl, model: s.model, proxies: Array.isArray(s.proxies) ? s.proxies.length : 0 };
    } catch (err) {
      sendJson(res, 503, { ok: false, error: String((err && err.message) || err), code: err && err.code });
      return;
    }
    sendJson(res, 200, { ok: true, service: 'eagent-exit-pool', port: PORT, site });
    return;
  }

  if (url === '/v1/models' && method === 'GET') {
    if (!authorized(req)) {
      sendJson(res, 401, errorBody('出口池 API key 不正确', 'unauthorized'));
      return;
    }
    const created = Math.floor(Date.now() / 1000);
    sendJson(res, 200, {
      object: 'list',
      data: DEFAULT_BRIDGE_MODELS.map((id) => ({ id, object: 'model', created, owned_by: 'eagent-exit-pool' })),
    });
    return;
  }

  if (url === '/v1/chat/completions' && method === 'POST') {
    await handleChat(req, res);
    return;
  }

  sendJson(res, 404, errorBody(`unknown endpoint: ${method} ${url}`, 'not_found'));
});

server.on('error', (err) => {
  console.error(`[exit-pool-openai] server error: ${(err && err.message) || err}`);
  process.exitCode = 1;
});

server.listen(PORT, HOST, () => {
  console.log(`[exit-pool-openai] listening http://${HOST}:${PORT}/v1 (site=${SITE_ID})`);
});
