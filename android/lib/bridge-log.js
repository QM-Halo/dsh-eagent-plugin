/**
 * BRIDGE_LOG_V1（m17628）：OpenCode / 出口池这条链路的日志。
 *
 * 为什么要单独一份：网页部分（EAgent）有 `lib/http-bridge.js` 的 pushLog，
 * 出错时能翻 `$DSH_HOME/eagent-bridge.log`；但「发请求 → 挑出口 → 429 → 换批」
 * 全发生在插件进程里，桥接那份日志一个字都不会有。用户的原话是
 * 「你可以再加个日志模块儿，在opencode的部分。跟eagent网页端的一样。有问题了就看日志」。
 *
 * 设计照抄网页端那份：内存环形缓冲（给面板读）+ 追加落盘（事后翻），
 * 只写有意义的行，纯轮询不写。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { swallow } from './swallow.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
export const BRIDGE_LOG_PATH = path.join(PLUGIN_ROOT, '.bridge-log.txt');

const MAX_LINES = 600;      // 内存里保留的行数（面板只取最后几十行）
const MAX_BYTES = 2 * 1024 * 1024; // 落盘文件上限，超了轮转成 .1

let lines = null; // 懒加载：第一次读/写时才碰磁盘
// LOG_SYNC_V1（m18980）：用户原话「日志我看不了最新的日志」。
// 原来 lines 只在第一次读盘时加载一次，之后完全靠本进程 blog() 往里 push ——
// 别的进程（另一份插件实例、导出脚本、测试脚本）写进文件的行走不到内存里，
// 面板就永远停在自己最后写的那一行。这里记住文件的 size:mtime，
// 每次读之前对一下，文件变了就整段重读末尾 MAX_LINES 行。
let lastSig = '';

function statSig() {
  try {
    const st = fs.statSync(BRIDGE_LOG_PATH);
    return st.size + ':' + st.mtimeMs;
  } catch { return ''; }
}

function rereadFromDisk() {
  try {
    const raw = fs.readFileSync(BRIDGE_LOG_PATH, 'utf8');
    const arr = raw.split('\n').filter(Boolean);
    lines = arr.slice(-MAX_LINES);
    lastSig = statSig();
  } catch (e) {
    if (e && e.code !== 'ENOENT') swallow(e, 'lib/bridge-log.js:reread');
  }
}

function loadOnce() {
  if (lines) return lines;
  lines = [];
  rereadFromDisk();
  return lines;
}

/** 文件被别的进程改过就重读，保证「看到的永远是文件里最新的」。 */
export function syncBridgeLog() {
  if (!lines) { loadOnce(); return lines; }
  if (statSig() !== lastSig) rereadFromDisk();
  return lines;
}

function stamp() {
  // 本地时间更贴近用户看日志的习惯（网页端那份用的是 ISO，面板里看着累）
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/**
 * 写一行日志。参数可以是任意字符串，也可以传对象（自动压成 k=v 串）。
 * 调用方不该因为日志失败而中断，所以这里全程吃异常。
 */
export function blog(line) {
  try {
    let text = line;
    if (text && typeof text === 'object') {
      text = Object.entries(text)
        .filter(([, v]) => v !== undefined && v !== null && v !== '')
        .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
        .join(' ');
    }
    const entry = `${stamp()}  ${String(text).replace(/\s*\n\s*/g, ' ⏎ ')}`;
    const buf = loadOnce();
    buf.push(entry);
    if (buf.length > MAX_LINES) buf.splice(0, buf.length - MAX_LINES);
    try {
      fs.appendFileSync(BRIDGE_LOG_PATH, entry + '\n', 'utf8');
      lastSig = statSig();
      if (fs.statSync(BRIDGE_LOG_PATH).size > MAX_BYTES) fs.renameSync(BRIDGE_LOG_PATH, BRIDGE_LOG_PATH + '.1');
    } catch (e) { swallow(e, 'lib/bridge-log.js:66'); }
  } catch (e) { swallow(e, 'lib/bridge-log.js:68'); }
}

/** 读最近 n 行（默认 60），新的在后。 */
export function readBridgeLog(n = 60) {
  const buf = syncBridgeLog();
  const num = Math.max(1, Math.min(Number(n) || 60, MAX_LINES));
  return buf.slice(-num);
}

/** 清空内存与文件。 */
export function clearBridgeLog() {
  try {
    lines = [];
    lastSig = '';
    fs.writeFileSync(BRIDGE_LOG_PATH, '', 'utf8');
  } catch (e) { swallow(e, 'lib/bridge-log.js:82'); }
}
