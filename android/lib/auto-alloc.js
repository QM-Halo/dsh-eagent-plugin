/**
 * AUTO_ALLOC_V1（m17628）：「自动分配出口 IP」开关。
 *
 * 用户原话：「你应该加入一个按钮，就是自动分配出口IP，就是用户选择了一个模型，
 * 当出口IP池全部出口IP同一个模型的额度都耗完了，触发换批」。
 *
 * 也就是说：**模型是用户选死的**，插件不再替他挑模型（「自动（挑有额度的）」已删）；
 * 插件只负责一件事 —— 这个模型在池子里所有出口上的额度都用光了，就换一批出口，
 * 接着用同一个模型跑。
 *
 * 这个开关决定「用光了要不要自己换批」：
 *   - 开（默认）：照上面自己换。
 *   - 关：如实报错，等用户自己在面板上处理 —— 不让它在后台悄悄抽签烧流量。
 *
 * 单独存一个小文件，不塞进 .runtime.json：那边每个字段都会在「运行参数」页渲染成
 * 一格输入控件，而检查器的控件上限是整张视图累计 32 个，已经满了。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { swallow } from './swallow.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
export const AUTO_ALLOC_PATH = path.join(PLUGIN_ROOT, '.auto-alloc.json');

let _cache = null;
let _stamp = '';

function stampOf(st) {
  return st ? `${st.mtimeMs}|${st.size}` : '';
}

/** 读开关。默认开 —— 这是这个插件存在的意义（换 IP 换额度池）。 */
export function readAutoAlloc() {
  let st = null;
  try { st = fs.statSync(AUTO_ALLOC_PATH); } catch (e) {
    if (e && e.code !== 'ENOENT') swallow(e, 'lib/auto-alloc.js:40');
  }
  const stamp = stampOf(st);
  if (_cache && stamp === _stamp) return _cache;
  let enabled = true;
  if (st) {
    try {
      const d = JSON.parse(fs.readFileSync(AUTO_ALLOC_PATH, 'utf8'));
      if (d && typeof d === 'object') enabled = d.enabled !== false;
    } catch (e) { swallow(e, 'lib/auto-alloc.js:50'); }
  }
  _cache = { enabled };
  _stamp = stamp;
  return _cache;
}

export function writeAutoAlloc(patch) {
  const cur = { ...readAutoAlloc(), ...(patch || {}) };
  const next = { enabled: cur.enabled !== false };
  try {
    fs.writeFileSync(AUTO_ALLOC_PATH, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  } catch (e) { swallow(e, 'lib/auto-alloc.js:63'); }
  _cache = next;
  try { _stamp = stampOf(fs.statSync(AUTO_ALLOC_PATH)); } catch { _stamp = ''; }
  return next;
}

export function toggleAutoAlloc() {
  return writeAutoAlloc({ enabled: !readAutoAlloc().enabled });
}
