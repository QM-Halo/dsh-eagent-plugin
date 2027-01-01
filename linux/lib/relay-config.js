/**
 * RELAY_STATION_V1：中转站 = CLIProxyAPI 的 config.yaml → api-keys 的映射。
 *
 * 用户在 eagent 面板里填的四个字段，与 CPA 配置一一对应：
 *   类型   → api-keys 下的 provider 键（gemini / openai / claude / vertex …）
 *   Base URL → 条目里的 base-url
 *   模型   → models[].name / models[].alias（一行一个，写成 原名:别名）
 *   API Key → keys[].api-key（一行一个）
 *
 * 写文件只替换顶层 `api-keys:` 这一段，后面 oauth、access 等原样保留。
 * CPA 有文件监听，保存后自己热重载。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';

export const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:8320';
const RELAY_HOME = path.join(os.homedir(), 'workspace', 'cpa');

/** 自动找 Windows 桌面上的 EasyCLIProxyAPI / CLIProxyAPI 配置（WSL 或原生 Windows）。 */
function scanRelayDesk(desk) {
  let entries = [];
  try { entries = fs.readdirSync(desk, { withFileTypes: true }); } catch { return ''; }
  const dirs = entries
    .filter((e) => e.isDirectory() && /(?:Easy)?CLIProxyAPI|cpa/i.test(e.name))
    .map((e) => path.join(desk, e.name))
    .sort((a, b) => Number(/EasyCLIProxyAPI/i.test(b)) - Number(/EasyCLIProxyAPI/i.test(a)));
  for (const d of dirs) {
    for (const rel of ['cpa-core/config.yaml', 'config.yaml']) {
      const p = path.join(d, rel);
      try { if (fs.statSync(p).isFile()) return p; } catch { /* next */ }
    }
  }
  return '';
}

function findWindowsRelayConfig() {
  try {
    if (process.platform === 'win32') {
      const home = os.homedir();
      const desks = [
        path.join(home, 'Desktop'),
        path.join(home, 'OneDrive', 'Desktop'),
        'C:\\Users\\Public\\Desktop',
      ];
      for (const desk of desks) {
        const found = scanRelayDesk(desk);
        if (found) return found;
      }
      return '';
    }
    for (const drive of ['c', 'd', 'e', 'f']) {
      const users = `/mnt/${drive}/Users`;
      let usersList = [];
      try { usersList = fs.readdirSync(users); } catch { continue; }
      for (const user of usersList) {
        for (const deskName of ['Desktop', '桌面', 'OneDrive/Desktop']) {
          const found = scanRelayDesk(path.join(users, user, deskName));
          if (found) return found;
        }
      }
    }
  } catch { /* ignore */ }
  return '';
}

export function relayConfigPath() {
  const env = String(process.env.CPA_CONFIG_PATH || '').trim();
  if (env) return env;
  const home = os.homedir();
  const candidates = [
    path.join(home, 'workspace', 'cpa', 'config.yaml'),
    path.join(os.homedir(), 'workspace', 'cpa', 'config.yaml'),
    path.join(home, '.cpa', 'config.yaml'),
  ];
  for (const p of candidates) {
    try { if (fs.statSync(p).isFile()) return p; } catch { /* ignore */ }
  }
  const win = findWindowsRelayConfig();
  if (win) return win;
  return candidates[0];
}

function stripInlineComment(v) {
  const s = String(v);
  let quote = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '#' && i > 0 && /\s/.test(s[i - 1])) return s.slice(0, i).trimEnd();
  }
  return s;
}

function unquote(raw) {
  let v = stripInlineComment(raw).trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try { return String(JSON.parse(v)); } catch { return v.slice(1, -1); }
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) {
    return v.slice(1, -1).replace(/''/g, "'");
  }
  return v;
}

function splitKV(line) {
  const i = line.indexOf(':');
  if (i < 0) return null;
  return { k: line.slice(0, i).trim(), v: unquote(line.slice(i + 1)) };
}

function yamlStr(s) {
  return JSON.stringify(String(s));
}

/**
 * 解析顶层 api-keys 段。
 * 返回 { providers: [{ provider, name, baseUrl, models:[{name,alias}], keys:[{apiKey}] }],
 *        span: { start, end } | null }
 * 同时兼容两种写法：条目是列表（- name: …）或单个映射。
 */
export function parseRelayText(text) {
  const lines = String(text || '').split('\n');
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^api-keys:\s*(#.*)?$/.test(lines[i])) { start = i; break; }
  }
  if (start < 0) return { providers: [], span: null, hadBlock: false };

  let end = lines.length;
  for (let j = start + 1; j < lines.length; j++) {
    const l = lines[j];
    if (!l.trim()) continue;
    if (/^\S/.test(l)) { end = j; break; }
  }

  const providers = [];
  let providerType = '';
  let cur = null;
  let mode = '';
  let item = null;
  let extra = null;

  // 认识的字段之外的行（proxy-url / weight / headers / connection-pool …）连同缩进原样收进
  // extras，保存时再原样写回。不然从面板保存一次 Key，CPA 的代理和权重就被抹掉了。
  const openExtra = (owner, base, raw) => {
    const block = [raw];
    extra = { base, block };
    if (owner) {
      if (!Array.isArray(owner.extras)) owner.extras = [];
      owner.extras.push(block);
    }
  };

  for (let j = start + 1; j < end; j++) {
    const raw = lines[j];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      if (extra) extra.block.push(raw);
      continue;
    }
    const indent = raw.length - raw.trimStart().length;
    const line = trimmed;

    if (extra) {
      if (indent > extra.base) { extra.block.push(raw); continue; }
      extra = null;
    }

    if (indent === 2) {
      const m = line.match(/^([A-Za-z0-9_.-]+):\s*(#.*)?$/);
      if (m) { providerType = m[1]; cur = null; mode = ''; item = null; }
      continue;
    }
    if (!providerType) continue;

    if (indent === 4) {
      if (line.startsWith('-')) {
        cur = { provider: providerType, name: '', baseUrl: '', models: [], keys: [] };
        providers.push(cur);
        mode = ''; item = null;
        const kv = splitKV(line.replace(/^-\s*/, ''));
        if (kv && kv.k === 'name') cur.name = kv.v;
        continue;
      }
      if (!cur) { cur = { provider: providerType, name: '', baseUrl: '', models: [], keys: [] }; providers.push(cur); }
      const kv = splitKV(line);
      if (!kv) continue;
      if (kv.k === 'name') cur.name = kv.v;
      else if (kv.k === 'base-url') cur.baseUrl = kv.v;
      else if (kv.k === 'models') { mode = 'models'; item = null; }
      else if (kv.k === 'keys') { mode = 'keys'; item = null; }
      else { mode = ''; openExtra(cur, indent, raw); }
      continue;
    }

    if (!cur) continue;

    if (indent === 6) {
      const kv = splitKV(line);
      if (!kv) continue;
      if (kv.k === 'name' && !line.startsWith('-')) cur.name = kv.v;
      else if (kv.k === 'base-url') { cur.baseUrl = kv.v; mode = ''; }
      else if (kv.k === 'models') { mode = 'models'; item = null; }
      else if (kv.k === 'keys') { mode = 'keys'; item = null; }
      else { mode = ''; openExtra(cur, indent, raw); }
      continue;
    }

    if (line.startsWith('-')) {
      const kv = splitKV(line.replace(/^-\s*/, ''));
      if (mode === 'models') {
        item = { name: '', alias: '' };
        if (kv && kv.k === 'name') item.name = kv.v;
        cur.models.push(item);
      } else if (mode === 'keys') {
        item = { apiKey: '' };
        if (kv && kv.k === 'api-key') item.apiKey = kv.v;
        cur.keys.push(item);
      } else if (kv && kv.k === 'name' && !cur.name) {
        cur.name = kv.v;
      }
      continue;
    }

    const kv = splitKV(line);
    if (!kv || !item) continue;
    if (mode === 'models') {
      if (kv.k === 'alias') item.alias = kv.v;
      else if (kv.k === 'name') item.name = kv.v;
      else openExtra(item, indent, raw);
    } else if (mode === 'keys') {
      if (kv.k === 'api-key') item.apiKey = kv.v;
      else if (kv.k === 'weight') {
        const n = Number(kv.v);
        if (Number.isFinite(n) && n > 0) item.weight = Math.min(1000000, Math.floor(n));
      } else openExtra(item, indent, raw);
    }
  }

  return { providers, span: { start, end }, hadBlock: true };
}

export function renderRelayBlock(providers) {
  const order = [];
  const byType = new Map();
  for (const p of providers) {
    const type = String(p.provider || '');
    if (!type) continue;
    if (!byType.has(type)) { byType.set(type, []); order.push(type); }
    byType.get(type).push(p);
  }
  const out = ['api-keys:'];
  for (const type of order) {
    out.push(`  ${type}:`);
    for (const p of byType.get(type)) {
      out.push(`    - name: ${yamlStr(p.name || type)}`);
      out.push(`      base-url: ${yamlStr(p.baseUrl || '')}`);
      const models = (p.models || []).filter((m) => m && String(m.name || '').trim());
      if (models.length) {
        out.push('      models:');
        for (const m of models) {
          out.push(`        - name: ${yamlStr(m.name)}`);
          if (m.alias && m.alias !== m.name) out.push(`          alias: ${yamlStr(m.alias)}`);
          for (const block of m.extras || []) out.push(...block);
        }
      }
      const keys = (p.keys || []).filter((k) => k && String(k.apiKey || '').trim());
      if (keys.length) {
        out.push('      keys:');
        for (const k of keys) {
          out.push(`        - api-key: ${yamlStr(k.apiKey)}`);
          const w = Number(k.weight);
          if (Number.isFinite(w) && w > 1) out.push(`          weight: ${Math.min(1000000, Math.floor(w))}`);
          for (const block of k.extras || []) out.push(...block);
        }
      }
      for (const block of p.extras || []) out.push(...block);
    }
  }
  return out.join('\n');
}

export function applyRelayText(text, providers) {
  const src = String(text || '');
  const { span } = parseRelayText(src);
  const block = renderRelayBlock(providers).split('\n');
  if (!span) {
    const sep = src && !src.endsWith('\n') ? '\n' : '';
    return `${src}${sep}${block.join('\n')}\n`;
  }
  const lines = src.split('\n');
  const joined = [...lines.slice(0, span.start), ...block, ...lines.slice(span.end)].join('\n');
  return src.endsWith('\n') && !joined.endsWith('\n') ? `${joined}\n` : joined;
}

export function readRelay(configPath = relayConfigPath()) {
  let text = '';
  try { text = fs.readFileSync(configPath, 'utf8'); } catch (e) {
    return { ok: false, path: configPath, providers: [], error: '读不到配置文件：' + (e && e.code ? e.code : '未知') };
  }
  try {
    const { providers } = parseRelayText(text);
    return { ok: true, path: configPath, providers, text };
  } catch (e) {
    return { ok: false, path: configPath, providers: [], error: '配置解析失败：' + String((e && e.message) || e).slice(0, 60) };
  }
}

export function entryId(provider, index) {
  return `${provider}#${index}`;
}

function hostOf(url) {
  try {
    const u = new URL(url);
    const host = u.host.replace(/[^a-z0-9.-]/gi, '-').toLowerCase();
    return host || 'relay';
  } catch { return 'relay'; }
}

function validModels(list) {
  const out = [];
  const seen = new Set();
  for (const m of list || []) {
    const name = String((m && m.name) || '').trim();
    if (!name) continue;
    const alias = String((m && m.alias) || '').trim();
    const key = name + '\u0000' + alias;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, alias });
  }
  return out;
}

function validKeys(list) {
  const out = [];
  const seen = new Set();
  for (const k of list || []) {
    const apiKey = String((k && k.apiKey) || '').trim();
    if (!apiKey || seen.has(apiKey)) continue;
    seen.add(apiKey);
    const weight = Number(k && k.weight);
    const entry = { apiKey };
    if (Number.isFinite(weight) && weight > 1) entry.weight = Math.min(1000000, Math.floor(weight));
    out.push(entry);
  }
  return out;
}

function mergeExtras(prevList, nextList, idOf) {
  const byId = new Map();
  for (const p of prevList || []) byId.set(idOf(p), p && p.extras);
  for (const n of nextList || []) {
    if (!Array.isArray(n.extras) && byId.get(idOf(n))) n.extras = byId.get(idOf(n));
  }
}

export function saveRelayEntry(input, configPath = relayConfigPath()) {
  const provider = String((input && input.provider) || '').trim().toLowerCase();
  const baseUrl = String((input && input.baseUrl) || '').trim().replace(/\/+$/, '');
  const models = validModels(input && input.models);
  const keys = validKeys(input && input.keys);
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(provider)) return { ok: false, error: '类型只能是小写字母开头：gemini / openai / claude / vertex' };
  if (!/^https?:\/\/[^\s]+$/i.test(baseUrl)) return { ok: false, error: 'Base URL 要以 http:// 或 https:// 开头' };
  if (!models.length) return { ok: false, error: '至少写一个模型' };
  if (!keys.length) return { ok: false, error: '至少写一个 API Key' };

  const cur = readRelay(configPath);
  if (!cur.ok) return { ok: false, error: cur.error };
  const providers = cur.providers;

  const same = providers.find((p) => p.provider === provider && String(p.baseUrl || '').replace(/\/+$/, '') === baseUrl);
  let action = 'added';
  let target = same;
  if (same) {
    mergeExtras(same.models, models, (m) => `${m.name}\u0000${m.alias}`);
    mergeExtras(same.keys, keys, (k) => String(k.apiKey || '').trim());
    same.models = models;
    same.keys = keys;
    action = 'updated';
    target = same;
  } else {
    let name = hostOf(baseUrl);
    const used = new Set(providers.filter((p) => p.provider === provider).map((p) => p.name));
    if (used.has(name)) {
      let n = 2;
      while (used.has(`${name}-${n}`)) n += 1;
      name = `${name}-${n}`;
    }
    target = { provider, name, baseUrl, models, keys };
    providers.push(target);
  }

  const nextText = applyRelayText(cur.text, providers);
  try {
    backupOnce(configPath, cur.text);
    writeAtomic(configPath, nextText);
  } catch (e) {
    return { ok: false, error: '写入失败：' + String((e && e.message) || e).slice(0, 60) };
  }
  return { ok: true, action, provider, name: target.name, baseUrl, modelCount: models.length, keyCount: keys.length };
}

export function deleteRelayEntry(id, configPath = relayConfigPath()) {
  const m = String(id || '').match(/^([A-Za-z0-9_.-]+)#(\d+)$/);
  if (!m) return { ok: false, error: '没认出要删哪个站点' };
  const provider = m[1];
  const index = Number(m[2]);
  const cur = readRelay(configPath);
  if (!cur.ok) return { ok: false, error: cur.error };
  const list = cur.providers.filter((p) => p.provider === provider);
  if (index < 0 || index >= list.length) return { ok: false, error: '这个站点已经不在了，刷新一下' };
  const victim = list[index];
  const providers = cur.providers.filter((p) => p !== victim);
  const nextText = applyRelayText(cur.text, providers);
  try {
    writeAtomic(configPath, nextText);
  } catch (e) {
    return { ok: false, error: '写入失败：' + String((e && e.message) || e).slice(0, 60) };
  }
  return { ok: true, provider, name: victim.name || '' };
}

function backupOnce(configPath, text) {
  const bak = `${configPath}.pre-relay.bak`;
  try { if (!fs.existsSync(bak)) fs.writeFileSync(bak, text); } catch { /* ignore */ }
}

function writeAtomic(configPath, text) {
  const tmp = `${configPath}.relay-tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, configPath);
}

function isWslEnv() {
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true;
  try { return fs.existsSync('/proc/sys/fs/binfmt_misc/WSLInterop'); } catch { return false; }
}

function wslHostGatewayIp() {
  try {
    const lines = fs.readFileSync('/proc/net/route', 'utf8').trim().split('\n');
    for (let i = 1; i < lines.length; i += 1) {
      const cols = lines[i].trim().split(/\s+/);
      if (cols.length < 8) continue;
      const iface = cols[0];
      if (iface && iface !== 'eth0' && !/^eth\d+$/.test(iface)) continue;
      if (cols[1] !== '00000000' || cols[7] !== '00000000') continue;
      const hex = cols[2];
      if (!hex || hex.length !== 8) continue;
      const bytes = [6, 4, 2, 0].map((n) => parseInt(hex.slice(n, n + 2), 16));
      if (bytes.every((b) => Number.isFinite(b))) return bytes.join('.');
    }
  } catch { /* ignore */ }
  const m = process.env.WSL_HOST_IP || '';
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(m) ? m : '';
}

/** 读 access.api-keys 的第一把 key 和端口，用来调本机网关。 */
export function readGateway(configPath = relayConfigPath()) {
  let text = '';
  try { text = fs.readFileSync(configPath, 'utf8'); } catch { /* ignore */ }
  const lines = text.split('\n');
  let port = '';
  let key = '';
  let inAccess = false;
  let inKeys = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    if (indent === 0) {
      const m = trimmed.match(/^([A-Za-z0-9_.-]+):/);
      inAccess = !!m && m[1] === 'access';
      inKeys = false;
      if (m && m[1] === 'port' && !port) port = trimmed.slice(trimmed.indexOf(':') + 1).replace(/["'\s]|#.*/g, '');
      continue;
    }
    if (indent === 2 && !port) {
      const pm = trimmed.match(/^port:\s*(\d{2,5})\s*$/);
      if (pm) { port = pm[1]; continue; }
    }
    if (!inAccess) continue;
    if (indent === 2) { inKeys = /^api-keys:/.test(trimmed); continue; }
    if (!inKeys) continue;
    if (indent >= 4 && trimmed.startsWith('-')) {
      const body = trimmed.replace(/^-\s*/, '');
      if (body.startsWith('"') || body.startsWith("'")) {
        if (!key) key = unquote(body);
      } else {
        const kv = splitKV(body);
        if (kv && kv.k === 'api-key') { if (!key) key = kv.v; }
        else if (!kv && body && !key) key = unquote(body);
      }
      continue;
    }
    if (indent >= 4 && !key) {
      const kv = splitKV(trimmed);
      if (kv && kv.k === 'api-key') key = kv.v;
    }
  }
  let host = '127.0.0.1';
  if (/^\/mnt\//i.test(String(configPath || '')) && isWslEnv()) {
    const gwIp = wslHostGatewayIp();
    if (gwIp) host = gwIp;
  }
  const baseUrl = (process.env.CPA_GATEWAY_URL || `http://${host}:${port || '8320'}`).replace(/\/+$/, '');
  return { baseUrl, key };
}

export function maskKey(k) {
  const s = String(k || '');
  if (s.length <= 10) return s ? s.slice(0, 2) + '…' + s.slice(-2) : '—';
  return s.slice(0, 6) + '…' + s.slice(-4);
}

async function timedFetch(url, init, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

export async function gatewayModels(gw, opts = {}) {
  const url = `${gw.baseUrl}/v1/models`;
  const res = await timedFetch(url, {
    headers: { ...(gw.key ? { authorization: `Bearer ${gw.key}` } : {}), accept: 'application/json' },
  }, opts.timeoutMs || 8000);
  const body = await res.text();
  if (!res.ok) throw new Error(`网关返回 ${res.status}：${body.slice(0, 60)}`);
  let data = null;
  try { data = JSON.parse(body); } catch { throw new Error('网关返回的不是 JSON'); }
  const list = Array.isArray(data && data.data) ? data.data : [];
  const ids = list.map((m) => String((m && m.id) || '')).filter(Boolean);
  return ids;
}

export async function gatewayTestModel(model, gw, opts = {}) {
  const url = `${gw.baseUrl}/v1/chat/completions`;
  const res = await timedFetch(url, {
    method: 'POST',
    headers: { ...(gw.key ? { authorization: `Bearer ${gw.key}` } : {}), 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: '你好' }],
      max_tokens: 8,
      stream: false,
    }),
  }, opts.timeoutMs || 30000);
  const body = await res.text();
  if (!res.ok) return { ok: false, error: `HTTP ${res.status}：${body.slice(0, 80)}` };
  let data = null;
  try { data = JSON.parse(body); } catch { return { ok: false, error: '返回不是 JSON' }; }
  const text = (data && data.choices && data.choices[0] && (data.choices[0].message || {}).content) || '';
  return { ok: true, text: String(text).slice(0, 40) };
}

/**
 * RELAY_PICKER_V1：把中转站模型镜像进 profile 的 llm-pi-ai 配置，
 * 让模型选择器里出现「EAgent 中转站」这个 provider。
 *
 * 为什么写 cordis.patch.yml 而不是运行时注册：App 的模型目录只在引擎启动时
 * 同步取一次快照，插件里异步注册的 provider 进不去（同上头 POOL_VIA_PI_AI 的教训）。
 * 所以这里的写盘结果要等引擎重启后才会出现在选择器里。
 */
export const RELAY_ROUTE_ID = 'eagent-relay';

export function relayProfilePath() {
  const env = String(process.env.DSH_PROFILE_PATCH || '').trim();
  if (env) return env;
  const home = os.homedir();
  const dshHome = process.env.DSH_HOME || path.join(home, '.dsh');
  // 本机是 superagent profile，优先写 superagent 的 cordis，而不是 web。
  // Windows 桌面端没有 superagent，优先写 desktop；两个平台都兼容。
  const names = process.platform === 'win32'
    ? ['desktop', 'superagent', 'web']
    : ['superagent', 'desktop', 'web'];
  const candidates = names.map((n) => path.join(dshHome, 'profiles', n, 'cordis.patch.yml'));
  for (const p of candidates) {
    try { if (fs.statSync(p).isFile()) return p; } catch { /* ignore */ }
  }
  return candidates[0];
}

function relayRouteModels() {
  const st = readRelay();
  const out = [];
  const seen = new Set();
  for (const p of st.providers || []) {
    for (const m of p.models || []) {
      const id = String((m && (m.alias || m.name)) || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function relayRouteBlock(models, gw) {
  const l = [];
  l.push(`      ${RELAY_ROUTE_ID}:`);
  l.push('        displayName: "EAgent 中转站"');
  l.push('        api: openai-completions');
  l.push(`        baseURL: ${yamlStr(`${gw.baseUrl}/v1`)}`);
  if (gw.key) {
    l.push('        headers:');
    l.push(`          Authorization: ${yamlStr('Bearer ' + gw.key)}`);
  }
  l.push('        models:');
  for (const id of models) {
    l.push(`          - id: ${yamlStr(id)}`);
    l.push('            contextWindow: ' + (/deepseek/i.test(id) ? 1050000 : 1048576));
    l.push('            maxTokens: 65536');
    l.push('            input:');
    l.push('              - text');
    l.push('              - image');
    // 中转站模型不在 pi-ai 内置目录里，不声明 reasoningEfforts 会被当成非推理模型；
    // 模型选择器不会给思考等级，App 也就不显示思考块（只剩工具调用）。gembridge 固定开着 thinking。
    l.push('            reasoningEfforts:');
    l.push('              off: null');
    l.push('              low: low');
    l.push('              medium: medium');
    l.push('              high: high');
    l.push('            compat:');
    l.push('              supportsDeveloperRole: false');
  }
  return l;
}

function spliceRelayRoute(text, block) {
  const lines = text.split('\n');
  const head = lines.findIndex((line) => /^- id:\s*llm-pi-ai\s*(#.*)?$/.test(line));
  if (head < 0) {
    if (!block.length) return text;
    const add = ['- id: llm-pi-ai', '  name: "@deepseek-ai/dsh-llm-pi-ai"', '  config:', '    providers:', ...block];
    const base = text.replace(/\s+$/, '');
    return (base ? base + '\n' : '') + add.join('\n') + '\n';
  }
  let end = lines.length;
  for (let i = head + 1; i < lines.length; i += 1) if (/^- /.test(lines[i])) { end = i; break; }
  let prov = -1;
  for (let i = head + 1; i < end; i += 1) {
    if (/^    providers:\s*(#.*)?$/.test(lines[i])) { prov = i; break; }
    if (/^    providers:\s*\{\s*\}\s*(#.*)?$/.test(lines[i])) { lines[i] = '    providers:'; prov = i; break; }
  }
  if (prov < 0) {
    if (!block.length) return text;
    lines.splice(end, 0, '  config:', '    providers:', ...block);
    return lines.join('\n');
  }
  let start = -1;
  for (let i = prov + 1; i < end; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= 4) break;
    if (indent === 6 && new RegExp('^' + RELAY_ROUTE_ID + ':\\s*(#.*)?$').test(line.trim())) { start = i; break; }
  }
  if (start >= 0) {
    let stop = end;
    for (let i = start + 1; i < end; i += 1) {
      const line = lines[i];
      if (!line.trim()) continue;
      if (line.length - line.trimStart().length <= 6) { stop = i; break; }
    }
    while (stop > start + 1 && !lines[stop - 1].trim()) stop -= 1;
    lines.splice(start, stop - start, ...block);
    return lines.join('\n');
  }
  if (!block.length) return text;
  let at = prov + 1;
  while (at < end) {
    const line = lines[at];
    if (line.trim() && line.length - line.trimStart().length < 6) break;
    at += 1;
  }
  lines.splice(at, 0, ...block);
  return lines.join('\n');
}

export function syncRelayProvider(patchPath = relayProfilePath()) {
  const models = relayRouteModels();
  const gw = readGateway();
  const block = models.length ? relayRouteBlock(models, gw) : [];
  let text = '';
  try { text = fs.readFileSync(patchPath, 'utf8'); }
  catch (e) {
    return { ok: false, error: '读不到模型选择器配置：' + String((e && e.code) || (e && e.message) || e).slice(0, 60), path: patchPath, models: models.length };
  }
  let next = '';
  try { next = spliceRelayRoute(text, block); }
  catch (e) {
    return { ok: false, error: '生成配置失败：' + String((e && e.message) || e).slice(0, 60), path: patchPath, models: models.length };
  }
  const changed = next !== text;
  if (changed) {
    try {
      backupOnce(patchPath, text);
      writeAtomic(patchPath, next);
    } catch (e) {
      return { ok: false, error: '写入失败：' + String((e && e.message) || e).slice(0, 60), path: patchPath, models: models.length };
    }
  }
  return { ok: true, changed, path: patchPath, route: RELAY_ROUTE_ID, models: models.length, registered: models.length > 0 };
}

/**
 * RELAY_GATEWAY_V1：中转站网关（CLIProxyAPI）不在跑时自动拉一个。
 * App/引擎重启会把整个 Ubuntu 环境连带旧进程清掉，CPA 不是引擎的子进程，
 * 所以之前在终端里手起的网关会静默消失，选择器里的中转站模型全部变成连不上。
 */
function probePort(host, port, ms = 400) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    let settled = false;
    const done = (ok) => { if (settled) return; settled = true; sock.destroy(); resolve(ok); };
    sock.setTimeout(ms);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

export async function ensureRelayGateway(configPath = relayConfigPath(), opts = {}) {
  const gw = readGateway(configPath);
  let url = null;
  try { url = new URL(gw.baseUrl); } catch { return { ok: false, error: '网关地址不合法' }; }
  const host = url.hostname;
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  if (await probePort(host, port)) return { ok: true, already: true };
  const dir = path.dirname(configPath);
  const bin = [
    path.join(dir, 'cli-proxy-api'),
    path.join(dir, 'cli-proxy-api.exe'),
    path.join(RELAY_HOME, 'cli-proxy-api'),
    path.join(RELAY_HOME, 'cli-proxy-api.exe'),
  ].find((p) => {
    try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; }
  });
  if (!bin) return { ok: false, error: '没找到 cli-proxy-api（应该在 ' + path.join(dir, 'cli-proxy-api') + '）' };
  let child = null;
  try {
    child = spawn(bin, ['-config', path.basename(configPath)], { cwd: dir, detached: true, stdio: 'ignore', windowsHide: true, env: process.env });
    child.unref();
  } catch (e) {
    return { ok: false, error: '拉起网关失败：' + String((e && e.message) || e).slice(0, 60) };
  }
  const deadline = Date.now() + (opts.timeoutMs || 8000);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 300));
    if (await probePort(host, port)) return { ok: true, started: true, pid: child.pid };
  }
  return { ok: false, error: '网关进程已拉起，但端口还没响应', pid: child.pid };
}

/* CORE_PROVIDERS_AUTO_V1：全新 profile 的 cordis.patch.yml 里没有 eagent-pool /
 * opencode-pool 这两个 llm-pi-ai 供应商时，自动把模板里的两段补进 providers。
 * 已有的同名段一律原样保留（用户自己改过的模型/地址不会被覆盖）。 */
function coreProviderTemplates() {
  let raw = '';
  try { raw = fs.readFileSync(new URL('./provider-routes.yaml', import.meta.url), 'utf8'); } catch { return []; }
  const blocks = [];
  let cur = null;
  for (const line of raw.split('\n')) {
    const m = /^      ([a-z0-9-]+):\s*(#.*)?$/.exec(line);
    if (m) {
      if (cur) blocks.push(cur);
      cur = { id: m[1], lines: [line] };
    } else if (cur) {
      cur.lines.push(line);
    }
  }
  if (cur) blocks.push(cur);
  for (const b of blocks) {
    while (b.lines.length && !b.lines[b.lines.length - 1].trim()) b.lines.pop();
  }
  return blocks;
}

function spliceProviderBlocks(text, blocks) {
  if (!blocks.length) return text;
  const lines = text.split('\n');
  const head = lines.findIndex((line) => /^- id:\s*llm-pi-ai\s*(#.*)?$/.test(line));
  if (head < 0) {
    const add = ['- id: llm-pi-ai', '  name: "@deepseek-ai/dsh-llm-pi-ai"', '  config:', '    providers:'];
    for (const b of blocks) add.push(...b.lines);
    const base = text.replace(/\s+$/, '');
    return (base ? base + '\n' : '') + add.join('\n') + '\n';
  }
  let end = lines.length;
  for (let i = head + 1; i < lines.length; i += 1) {
    if (/^- /.test(lines[i])) { end = i; break; }
  }
  let prov = -1;
  for (let i = head + 1; i < end; i += 1) {
    if (/^    providers:\s*(#.*)?$/.test(lines[i])) { prov = i; break; }
    if (/^    providers:\s*\{\s*\}\s*(#.*)?$/.test(lines[i])) { lines[i] = '    providers:'; prov = i; break; }
  }
  if (prov < 0) {
    lines.splice(end, 0, '  config:', '    providers:', ...blocks.flatMap((b) => b.lines));
    return lines.join('\n');
  }
  const existing = new Set();
  for (let i = prov + 1; i < end; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= 4) break;
    if (indent === 6) {
      const m = /^([A-Za-z0-9_.-]+):\s*(#.*)?$/.exec(line.trim());
      if (m) existing.add(m[1]);
    }
  }
  const missing = blocks.filter((b) => !existing.has(b.id));
  if (!missing.length) return text;
  let at = prov + 1;
  while (at < end) {
    const line = lines[at];
    if (!line.trim() || line.length - line.trimStart().length > 4) { at += 1; continue; }
    break;
  }
  lines.splice(at, 0, ...missing.flatMap((b) => b.lines));
  return lines.join('\n');
}

export function syncCoreProviders(patchPath = relayProfilePath()) {
  const blocks = coreProviderTemplates();
  if (!blocks.length) {
    return { ok: false, changed: false, added: [], error: '缺少 provider 模板 lib/provider-routes.yaml' };
  }
  let text = '';
  try { text = fs.readFileSync(patchPath, 'utf8'); } catch { text = ''; }
  const present = (id) => new RegExp('^      ' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ':\\s*(#.*)?$', 'm').test(text);
  const added = blocks.filter((b) => !present(b.id)).map((b) => b.id);
  let next = '';
  try { next = spliceProviderBlocks(text, blocks); }
  catch (e) { return { ok: false, changed: false, added: [], error: '生成配置失败：' + String((e && e.message) || e).slice(0, 60) }; }
  const changed = next !== text;
  if (changed) {
    try {
      fs.mkdirSync(path.dirname(patchPath), { recursive: true });
      backupOnce(patchPath, text);
      writeAtomic(patchPath, next);
    } catch (e) {
      return { ok: false, changed: false, added: [], error: '写入失败：' + String((e && e.message) || e).slice(0, 60) };
    }
  }
  return { ok: true, changed, added, path: patchPath };
}
