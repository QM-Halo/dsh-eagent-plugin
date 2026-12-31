import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import os from 'node:os';

const PORT = Number(process.env.GEM_BRIDGE_PORT || 8320);
const SOCKS_HOST = process.env.AETHER_SOCKS_HOST || '127.0.0.1';
const SOCKS_PORT = Number(process.env.AETHER_SOCKS_PORT || 17951);
const API_HOST = 'generativelanguage.googleapis.com';

const MODEL_MAP = {
  'gemini-flash': { up: 'gemini-3.1-flash-lite', think: true },
  'gemini-2.5-flash': { up: 'gemini-3.1-flash-lite', think: true },
  'gemini-3.5-flash': { up: 'gemini-3.1-flash-lite', think: true },
  'gemini-3.6-flash': { up: 'gemini-3.1-flash-lite', think: true },
  'gemini-3-flash': { up: 'gemini-3.1-flash-lite', think: true },
  'gemini-3.5-flash-lite': { up: 'gemini-3.1-flash-lite', think: true },
  'gemini-3-flash-preview': { up: 'gemini-3.1-flash-lite', think: true },
  'g3-think': { up: 'gemini-3.1-flash-lite', think: true },
  'gemini-3.1-pro': { up: 'gemini-3.1-pro-preview', think: true },
};

function readKey() {
  if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY;
  try {
    const y = fs.readFileSync((process.env.EAGENT_CPA_DIR || (process.env.HOME || os.homedir()) + '/workspace/cpa') + '/config.yaml', 'utf8');
    const m = y.match(/api-key:\s*"(AQ\.[^"]+)"/);
    if (m) return m[1];
  } catch { /* ignore */ }
  return '';
}

let KEY = readKey();
setInterval(() => { const k = readKey(); if (k) KEY = k; }, 60000).unref();

function socksConnect(host, port) {
  return new Promise((resolve, reject) => {
    const s = net.connect(SOCKS_PORT, SOCKS_HOST);
    let stage = 0;
    let buf = Buffer.alloc(0);
    const fail = (e) => { s.destroy(); reject(e); };
    s.setTimeout(15000, () => fail(new Error('socks timeout')));
    s.on('error', fail);
    s.on('connect', () => s.write(Buffer.from([5, 1, 0])));
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      if (stage === 0) {
        if (buf.length < 2) return;
        if (buf[0] !== 5 || buf[1] !== 0) return fail(new Error('socks auth failed'));
        buf = buf.subarray(2);
        const h = Buffer.from(host, 'utf8');
        const req = Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, Buffer.from([port >> 8, port & 255])]);
        s.write(req);
        stage = 1;
      }
      if (stage === 1) {
        if (buf.length < 4) return;
        if (buf[1] !== 0) return fail(new Error('socks connect refused ' + buf[1]));
        let need = 4;
        if (buf[3] === 1) need = 10;
        else if (buf[3] === 3) need = 5 + buf[4];
        else if (buf[3] === 4) need = 22;
        if (buf.length < need) return;
        s.removeListener('data', onData);
        s.removeListener('error', fail);
        s.setTimeout(0);
        resolve(s);
      }
    };
    s.on('data', onData);
  });
}

async function geminiRequest(path, body, signal) {
  const raw = await socksConnect(API_HOST, 443);
  console.log('[gembridge] socks connected');
  const tlsSock = await new Promise((resolve, reject) => {
    const t = tls.connect({ socket: raw, servername: API_HOST }, () => resolve(t));
    t.on('error', reject);
  });
  console.log('[gembridge] tls ready');
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  return new Promise((resolve, reject) => {
    const agent = new http.Agent({ keepAlive: false });
    agent.createConnection = () => tlsSock;
    const req = http.request({
      host: API_HOST,
      path,
      method: 'POST',
      agent,
      headers: {
        host: API_HOST,
        'content-type': 'application/json',
        'content-length': payload.length,
        accept: path.includes('alt=sse') ? 'text/event-stream' : 'application/json',
      },
    }, (res) => resolve(res));
    req.on('error', (e) => { console.log('[gembridge] req error', e.code, e.message); reject(e); });
    if (signal) signal.addEventListener('abort', () => { req.destroy(new Error('aborted')); });
    req.end(payload);
  });
}

const TS_ID_RE = /_ts_([A-Za-z0-9_+/=-]+)$/;
function idWithSig(i, sig) {
  return sig ? ('call_' + i + '_ts_' + sig) : ('call_' + i + '_' + Math.random().toString(36).slice(2, 8));
}
function sigFromId(id) {
  const m = TS_ID_RE.exec(String(id || ''));
  return m ? m[1] : '';
}

function toGeminiContents(messages) {
  const system = [];
  const contents = [];
  const callNames = new Map();
  for (const m of messages || []) {
    const role = m.role;
    if (role === 'system' || role === 'developer') {
      system.push(textOf(m.content));
      continue;
    }
    if (role === 'tool') {
      const name = callNames.get(m.tool_call_id) || 'tool';
      contents.push({ role: 'user', parts: [{ functionResponse: { name, response: { result: textOf(m.content) } } }] });
      continue;
    }
    if (role === 'assistant') {
      const parts = [];
      if (m.content) parts.push({ text: textOf(m.content) });
      for (const tc of m.tool_calls || []) {
        const name = tc.function?.name || 'tool';
        if (tc.id) callNames.set(tc.id, name);
        let args = {};
        try { args = JSON.parse(tc.function?.arguments || '{}'); } catch { args = {}; }
        const sig = sigFromId(tc.id);
        const part = { functionCall: { name, args } };
        if (sig) part.thoughtSignature = sig;
        parts.push(part);
      }
      if (parts.length) contents.push({ role: 'model', parts });
      continue;
    }
    const parts = [];
    const c = m.content;
    if (Array.isArray(c)) {
      for (const p of c) {
        if (p.type === 'text') parts.push({ text: p.text || '' });
        else if (p.type === 'image_url') {
          const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
          const mm = /^data:([^;]+);base64,(.*)$/.exec(url || '');
          if (mm) parts.push({ inlineData: { mimeType: mm[1], data: mm[2] } });
        }
      }
    } else {
      parts.push({ text: textOf(c) });
    }
    contents.push({ role: 'user', parts });
  }
  return { system: system.filter(Boolean).join('\n\n'), contents };
}

function textOf(c) {
  if (c == null) return '';
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((p) => (p?.type === 'text' ? p.text : '')).join('');
  return String(c);
}

function cleanSchema(s) {
  if (!s || typeof s !== 'object') return undefined;
  const out = {};
  if (Array.isArray(s.type)) {
    const nonNull = s.type.find((t) => t && t !== 'null');
    if (nonNull) out.type = nonNull;
    if (s.type.includes('null')) out.nullable = true;
  } else if (typeof s.type === 'string') {
    out.type = s.type;
  }
  if (s.nullable === true) out.nullable = true;
  for (const k of ['format', 'description', 'pattern', 'minimum', 'maximum', 'minItems', 'maxItems', 'minLength', 'maxLength']) {
    if (s[k] !== undefined && s[k] !== null) out[k] = s[k];
  }
  if (Array.isArray(s.enum) && s.enum.length) out.enum = s.enum.map((v) => (typeof v === 'string' ? v : JSON.stringify(v)));
  if (s.const !== undefined) out.enum = [typeof s.const === 'string' ? s.const : JSON.stringify(s.const)];
  if (s.items) {
    const it = cleanSchema(s.items);
    if (it) out.items = it;
  }
  const props = s.properties || {};
  const names = Object.keys(props);
  if (names.length) {
    out.properties = {};
    for (const n of names) {
      const v = cleanSchema(props[n]);
      out.properties[n] = v || { type: 'string' };
    }
  }
  if (Array.isArray(s.required)) {
    const req = s.required.filter((r) => names.includes(r));
    if (req.length) out.required = req;
  }
  const any = Array.isArray(s.anyOf) ? s.anyOf : Array.isArray(s.oneOf) ? s.oneOf : null;
  if (any) {
    const list = any.map(cleanSchema).filter(Boolean);
    if (list.length) out.anyOf = list;
  }
  return out;
}

function geminiTools(tools) {
  const decls = [];
  for (const t of tools || []) {
    const f = t.function || t;
    if (!f?.name) continue;
    const d = { name: f.name, description: f.description || '' };
    if (f.parameters) {
      const ps = cleanSchema(f.parameters);
      if (ps) d.parameters = ps;
    }
    decls.push(d);
  }
  return decls.length ? [{ functionDeclarations: decls }] : undefined;
}

function buildBody(reqBody, up, think) {
  const { system, contents } = toGeminiContents(reqBody.messages);
  const generationConfig = {};
  if (reqBody.temperature != null) generationConfig.temperature = reqBody.temperature;
  if (reqBody.top_p != null) generationConfig.topP = reqBody.top_p;
  if (reqBody.max_tokens != null) generationConfig.maxOutputTokens = Math.min(reqBody.max_tokens, 65536);
  if (think) generationConfig.thinkingConfig = { includeThoughts: true, thinkingBudget: 2048 };
  const body = { contents };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;
  const tools = geminiTools(reqBody.tools);
  if (tools) body.tools = tools;
  return body;
}

function id() { return 'chatcmpl-' + Math.random().toString(36).slice(2, 12); }
function now() { return Math.floor(Date.now() / 1000); }

function readSse(res, cb) {
  let buf = '';
  res.setEncoding('utf8');
  res.on('data', (chunk) => {
    buf += chunk.replace(/\r/g, '');
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const raw = buf.slice(0, i);
      buf = buf.slice(i + 2);
      for (const line of raw.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const body = line.slice(5).trim();
        if (!body || body === '[DONE]') continue;
        try { cb(JSON.parse(body)); } catch { /* ignore */ }
      }
    }
  });
  res.on('end', () => cb({ _end: true }));
  res.on('error', () => cb({ _end: true, _err: true }));
}

function partDeltas(part, state) {
  const out = [];
  if (typeof part.text === 'string' && part.text.length) {
    if (part.thought) out.push({ reasoning_content: part.text });
    else out.push({ content: part.text });
  }
  if (part.functionCall) {
    const i = state.toolCalls.length;
    const sig = part.thoughtSignature || part.thought_signature || '';
    state.toolCalls.push({ id: idWithSig(i, sig), name: part.functionCall.name, args: JSON.stringify(part.functionCall.args || {}) });
    out.push({ tool_calls: [{ index: i, id: state.toolCalls[i].id, type: 'function', function: { name: part.functionCall.name, arguments: state.toolCalls[i].args } }] });
  }
  return out;
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
    const data = Object.keys(MODEL_MAP).map((m) => ({ id: m, object: 'model', owned_by: 'google' }));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data }));
    return;
  }
  if (!(req.method === 'POST' && req.url.startsWith('/v1/chat/completions'))) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
    return;
  }
  let raw = '';
  for await (const c of req) raw += c;
  let body;
  try { body = JSON.parse(raw || '{}'); } catch {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'invalid json' } }));
    return;
  }
  if (!KEY) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'no gemini api key' } }));
    return;
  }
  const want = String(body.model || 'gemini-flash');
  const spec = MODEL_MAP[want] || { up: want, think: /3\.[56]|3-flash/.test(want) };
  const up = spec.up;
  const stream = !!body.stream;
  const mkEndpoint = (m) => (stream && !thinkUsed ? `/v1beta/models/${m}:streamGenerateContent?alt=sse&key=${KEY}` : `/v1beta/models/${m}:generateContent?key=${KEY}`);
  let upUsed = up;
  let thinkUsed = spec.think;
  let gres = null;
  const open = () => geminiRequest(mkEndpoint(upUsed), buildBody(body, upUsed, thinkUsed));
  const fallback = async () => {
    upUsed = 'gemini-3.5-flash-lite';
    thinkUsed = false;
  };
  try {
    gres = await open();
  } catch (e) {
    console.log('[gembridge] upstream error', e?.code || e?.message);
    if (thinkUsed) {
      await fallback();
      try { gres = await open(); } catch { gres = null; }
    }
  }
  while (gres && (gres.statusCode === 503 || gres.statusCode === 429 || gres.statusCode === 500)) {
    let err = '';
    gres.setEncoding('utf8');
    for await (const c of gres) err += c;
    if (thinkUsed) {
      await fallback();
      try { gres = await open(); continue; } catch { gres = null; break; }
    }
    res.writeHead(gres.statusCode, { 'content-type': 'application/json' });
    res.end(err || JSON.stringify({ error: { message: 'upstream unavailable' } }));
    return;
  }
  if (!gres) {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'upstream unreachable' } }));
    return;
  }
  if (gres.statusCode !== 200) {
    let err = '';
    gres.setEncoding('utf8');
    for await (const c of gres) err += c;
    res.writeHead(gres.statusCode, { 'content-type': 'application/json' });
    res.end(err || JSON.stringify({ error: { message: 'upstream ' + gres.statusCode } }));
    return;
  }

  const cid = id();
  const created = now();
  const state = { toolCalls: [], usage: null, finish: null, text: '', reasoning: '' };

  if (!stream || thinkUsed) {
    let buf = '';
    gres.setEncoding('utf8');
    for await (const c of gres) buf += c;
    let data;
    try { data = JSON.parse(buf); } catch {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'bad upstream json' } }));
      return;
    }
    const cand = data.candidates?.[0];
    for (const p of cand?.content?.parts || []) {
      if (p.text) { if (p.thought) state.reasoning += p.text; else state.text += p.text; }
      if (p.functionCall) {
        const i = state.toolCalls.length;
        const sig = p.thoughtSignature || p.thought_signature || '';
        state.toolCalls.push({ id: idWithSig(i, sig), name: p.functionCall.name, args: JSON.stringify(p.functionCall.args || {}) });
      }
    }
    const um = data.usageMetadata || {};
    const usage = { prompt_tokens: um.promptTokenCount || 0, completion_tokens: (um.candidatesTokenCount || 0) + (um.thoughtsTokenCount || 0), total_tokens: um.totalTokenCount || 0 };
    const finish = state.toolCalls.length ? 'tool_calls' : mapFinish(cand?.finishReason);
    if (!stream) {
      const msg = { role: 'assistant', content: state.text || null, reasoning_content: state.reasoning || null };
      if (state.toolCalls.length) msg.tool_calls = state.toolCalls.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: t.args } }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: cid, object: 'chat.completion', created, model: upUsed, choices: [{ index: 0, message: msg, finish_reason: finish }], usage }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const send2 = (delta, fin) => {
      res.write('data: ' + JSON.stringify({ id: cid, object: 'chat.completion.chunk', created, model: upUsed, choices: [{ index: 0, delta, finish_reason: fin || null }] }) + '\n\n');
    };
    send2({ role: 'assistant' });
    const CH = 160;
    for (let i = 0; i < state.reasoning.length; i += CH) send2({ reasoning_content: state.reasoning.slice(i, i + CH) });
    for (let i = 0; i < state.text.length; i += CH) send2({ content: state.text.slice(i, i + CH) });
    if (state.toolCalls.length) send2({ tool_calls: state.toolCalls.map((t, i) => ({ index: i, id: t.id, type: 'function', function: { name: t.name, arguments: t.args } })) });
    res.write('data: ' + JSON.stringify({ id: cid, object: 'chat.completion.chunk', created, model: upUsed, choices: [{ index: 0, delta: {}, finish_reason: finish }], usage }) + '\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  let started = false;
  const send = (delta, finish) => {
    const chunk = { id: cid, object: 'chat.completion.chunk', created, model: upUsed, choices: [{ index: 0, delta, finish_reason: finish || null }] };
    res.write('data: ' + JSON.stringify(chunk) + '\n\n');
  };
  send({ role: 'assistant' });
  started = true;

  await new Promise((resolve) => {
    readSse(gres, (ev) => {
      if (ev._end) { resolve(); return; }
      state.usage = ev.usageMetadata || state.usage;
      const cand = ev.candidates?.[0];
      if (cand?.finishReason) state.finish = cand.finishReason;
      for (const p of cand?.content?.parts || []) {
        for (const d of partDeltas(p, state)) send(d);
      }
    });
  });
  if (state.usage) {
    const chunk = { id: cid, object: 'chat.completion.chunk', created, model: upUsed, choices: [{ index: 0, delta: {}, finish_reason: state.toolCalls.length ? 'tool_calls' : mapFinish(state.finish) }], usage: { prompt_tokens: state.usage.promptTokenCount || 0, completion_tokens: (state.usage.candidatesTokenCount || 0) + (state.usage.thoughtsTokenCount || 0), total_tokens: state.usage.totalTokenCount || 0 } };
    res.write('data: ' + JSON.stringify(chunk) + '\n\n');
  } else {
    send({}, state.toolCalls.length ? 'tool_calls' : mapFinish(state.finish));
  }
  res.write('data: [DONE]\n\n');
  res.end();
  void started;
});

function mapFinish(r) {
  if (!r) return 'stop';
  if (r === 'MAX_TOKENS') return 'length';
  return 'stop';
}

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[gembridge] listening on 127.0.0.1:${PORT}, socks ${SOCKS_HOST}:${SOCKS_PORT}, key=${KEY ? 'ok' : 'missing'}`);
});
