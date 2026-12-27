#!/usr/bin/env node
/**
 * 代理文件导入脚本（零依赖）
 *
 * 用法：
 *   node scripts/proxy-import.mjs                     # 扫描默认目录
 *   node scripts/proxy-import.mjs a.txt b.json c.csv d.yaml
 *   node scripts/proxy-import.mjs --write             # 解析后写入 config.json
 *   node scripts/proxy-import.mjs --probe --write     # 先探活，只写可用的
 *
 * 默认扫描目录：/sdcard/Download/DSH-Go/proxies
 * 支持格式：txt / json / csv / yaml(.yml)，自动识别、自动去重。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseProxySource, mergeProxyLists } from '../lib/proxy-import.js';
import { probeProxy } from '../lib/bridge-provider.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DIR = '/sdcard/Download/DSH-Go/proxies';
const EXTS = new Set(['.txt', '.json', '.csv', '.yaml', '.yml']);
const MAX_BYTES = 2 * 1024 * 1024;

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith('--')));
const positional = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--config') { i++; continue; }
  if (a.startsWith('--')) continue;
  positional.push(a);
}

function flagValue(name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}

const WRITE = flags.has('--write');
const PROBE = flags.has('--probe');
const CONFIG_PATH = path.resolve(flagValue('--config', path.join(HERE, '..', 'config.json')));

function collect(target, out) {
  let stat;
  try { stat = fs.statSync(target); } catch { return; }
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(target)) {
      const full = path.join(target, name);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (st.isDirectory()) collect(full, out);
      else if (EXTS.has(path.extname(name).toLowerCase())) out.push(full);
    }
    return;
  }
  if (stat.isFile()) out.push(target);
}

const targets = positional.length ? positional : [DEFAULT_DIR];
const files = [];
for (const target of targets) collect(path.resolve(target), files);

if (!files.length) {
  console.error('没有找到可导入的文件（' + targets.join(', ') + '）');
  console.error('支持扩展名：' + [...EXTS].join(' '));
  process.exit(2);
}

let incoming = [];
let skipped = 0;
for (const file of files) {
  let buf;
  try {
    const stat = fs.statSync(file);
    if (stat.size > MAX_BYTES) { console.error('跳过（>2MB）：' + file); continue; }
    buf = fs.readFileSync(file);
  } catch (err) {
    console.error('读不了：' + file + '（' + (err && err.message) + '）');
    continue;
  }
  const parsed = parseProxySource(buf, file);
  incoming = incoming.concat(parsed.proxies);
  skipped += parsed.skipped || 0;
  console.log('· ' + path.basename(file) + '  [' + parsed.source + ']  ' + parsed.proxies.length + ' 个');
}

const deduped = mergeProxyLists([], incoming, 20000);
let proxies = deduped.proxies;
console.log('\n合计：' + proxies.length + ' 个（重复/无效 ' + (skipped + deduped.dupe) + ' 个）');

if (PROBE) {
  console.log('\n正在探活（timeout 7s）…');
  const dead = [];
  let cursor = 0;
  const workers = Array.from({ length: Math.min(4, proxies.length) }, async () => {
    while (cursor < proxies.length) {
      const item = proxies[cursor++];
      const res = await probeProxy(item, { timeoutMs: 7000 });
      if (!res.ok) { dead.push(item); console.log('  ✗ ' + item + '  ' + (res.error || '')); }
      else console.log('  ✓ ' + item + '  ' + res.ms + 'ms');
    }
  });
  await Promise.all(workers);
  proxies = proxies.filter((p) => !dead.includes(p));
  console.log('可用：' + proxies.length + ' 个，失效：' + dead.length + ' 个');
}

if (WRITE) {
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); }
  catch (err) { console.error('读不了 config.json：' + (err && err.message)); process.exit(3); }
  const sites = Array.isArray(cfg.sites) ? cfg.sites : [];
  let site = sites.find((s) => s.id === 'opencode-bridge') || sites.find((s) => s.kind === 'bridge');
  if (!site) {
    site = {
      id: 'opencode-bridge', preset: 'opencode-bridge', name: 'OpenCode Bridge',
      url: 'https://opencode.ai/inference/openai/v1', pageKeyword: 'opencode-bridge',
      inputSelector: 'textarea', sendVia: 'enter', kind: 'bridge', provider: 'opencode-bridge',
      bin: '', model: 'deepseek-v4.1-flash-free', workspace: '',
      baseUrl: 'https://opencode.ai/inference/openai/v1', apiKey: 'public',
      proxies: [], enabled: true, keepsConversation: true, visibleInSelector: true,
    };
    sites.push(site);
    cfg.sites = sites;
  }
  const merged = mergeProxyLists(Array.isArray(site.proxies) ? site.proxies : [], proxies, 20000);
  site.proxies = merged.proxies;
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  console.log('\n已写入 ' + CONFIG_PATH);
  console.log('新增 ' + merged.added + ' 个，重复 ' + merged.dupe + ' 个，现有 ' + merged.proxies.length + ' 个');
} else {
  console.log('\n（未写入；加 --write 写入 config.json）');
  for (const p of proxies.slice(0, 50)) console.log(p);
  if (proxies.length > 50) console.log('… 还有 ' + (proxies.length - 50) + ' 个');
}
