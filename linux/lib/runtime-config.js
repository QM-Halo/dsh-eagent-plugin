/**
 * RUNTIME_PARAMS_V1（m13846）：运行参数。
 *
 * 以前这些数字全是硬编码常量，散在 index.js 和 bridge-provider.js 里：
 * 探活并发 10、单条超时 12 秒、一轮最多试 32 个出口、面板 5 秒刷一次……
 * 换一台手机、换一条网络，最合适的值就不一样，但用户改不了。
 *
 * 现在统一收在这里，存成插件目录下的 .runtime.json（不进包），
 * UI 上有一整页「运行参数」让用户自己调。
 *
 * 读取带 mtime 缓存：面板 5 秒刷一次，不缓存就是每 5 秒读一遍磁盘。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const RT_PATH = path.join(PLUGIN_ROOT, '.runtime.json');

/** 每个字段都带上下限，越界就夹回去 —— 用户手滑填 99999 不该把设备拖死。 */
export const RUNTIME_FIELDS = {
  // —— 代理池：显示与筛选 ——
  // PAGE_SIZE_DUAL_V1（m14765）：一屏显示几条 = 每批探测几条，一个旋钮管两件事。
  // MEM_BOUND_V1（m14786）：上限就是手机内存 —— 每条通道占约 15MB，
  // 一个 /64 探测要多一次请求。这里不设人为上限，只留一个防手滑的极值。
  pageSize:            { def: 20,     min: 5,       max: 100000,  step: 5,     unit: '条',   group: '出口 IP 池', hidden: true, label: '出口 IP 池显示几条（也是每批探测几条）' },
  // DUAL_ONLY_V1（m18980）：双缓冲结构下这四项没有意义 —— 一批就是一批，
  // 用不着「攒够几条就停 / 删到剩几条 / 常备几条」。标记 hidden 不再上界面，
  // 读的地方仍能拿到默认值，老配置也不会报错。
  sweepKeep:           { def: 10,     min: 1,       max: 50,      step: 1,     unit: '条',   group: '出口 IP 池', hidden: true, label: '攒够几条可用就停' },
  sweepMaxBands:       { def: 30,     min: 1,       max: 200,     step: 5,     unit: '批',   group: '出口 IP 池', hidden: true, label: '一轮最多筛几批' },
  sweepSafeMin:        { def: 10,     min: 1,       max: 200,     step: 5,     unit: '条',   group: '出口 IP 池', hidden: true, label: '删到剩几条就收手' },

  // —— 测试：探活与模型 ——
  probeConcurrency:    { def: 10,     min: 1,       max: 40,      step: 1,     unit: '路',   group: '测试',   label: '探活并发几条' },
  probeTimeoutMs:      { def: 12000,  min: 3000,    max: 60000,   step: 1000,  unit: '毫秒', group: '测试',   label: '单条探活超时' },
  // 旧模型矩阵页已下线；这两个字段只被遗留的矩阵探针内部读取，隐藏不再上界面。
  matrixConcurrency:   { def: 10,     min: 1,       max: 20,      step: 1,     unit: '路',   group: '测试',   hidden: true, label: '模型测试并发（旧矩阵）' },
  matrixTimeoutMs:     { def: 6000,   min: 2000,    max: 60000,   step: 1000,  unit: '毫秒', group: '测试',   hidden: true, label: '单个模型超时（旧矩阵）' },
  resultFreshMs:        { def: 1800000,min: 60000,   max: 86400000,step: 60000, unit: '毫秒', group: '测试',   label: '探活结果多久算过期' },

  // —— WARP 出口：账号 × 隧道 ——
  // EXITS_PER_ACCOUNT_V1（m14077）：额度按隧道拿到的 IPv6 /64 计，
  // 所以同一个账号多开几条隧道，就能多摸几个额度桶（实测 8 条中 3 条可用）。
  // BATCH_SIZE_V1（m18980）：用户原话「我设置的是每一批是10条」。
  // 原来「起通道」写死 WARP_EXITS=2，界面上根本没有「每批几条」这个旋钮。
  // CYCLE_ACCOUNTS_V1（m18990）：用户原话「账号池在不断增加，用户可以固定
  // 每轮账号池循环的账号个数」。0 = 不限制（整池循环，池子越大一轮越久）；
  // 填 N 就每轮只走 N 个账号，下一轮换下一段 N 个，池子再怎么长也不会拖慢一轮。
  cycleAccounts:      { def: 0,      min: 0,       max: 500,     step: 5,     unit: '个',   group: '通道与账号', label: '每轮账号池循环几个账号（0 = 整池）' },
  batchSize:          { def: 10,     min: 1,       max: 10,      step: 1,     unit: '条',   group: '通道与账号', label: '每批几条通道（A/B 两批各这么多）' },
  standbyWant:        { def: 3,      min: 1,       max: 10,      step: 1,     unit: '条',   group: '通道与账号', hidden: true, label: '后台常备几条可用通道' },
  // TOGGLE_FIELD_V1（m18760）：用户原话「面板上那几个开关就不能改成自动注册那种类型的
  // 开关吗,好让我知道开启了还是关上了」。这种 0/1 字段原来渲染成一格数字输入框，
  // 看不出当前是开还是关。加 type:'toggle' 之后，UI 会把它渲染成和「自动注册账号」
  // 一样的开关（带当前状态），值仍然存 0/1，老配置文件不用迁移。
  standbyEnabled:     { def: 1,      min: 0,       max: 1,       step: 1,     unit: '',     group: '通道与账号', type: 'toggle', hidden: true, onLabel: '开', offLabel: '关', label: '后台提前抽好下一批' },
  // 一个账号一条通道：额度按 /64 日结，一条通道一个桶，没必要一账号多开。
  exitsPerAccount:    { def: 1,      min: 1,       max: 5,       step: 1,     unit: '条',   group: '通道与账号', hidden: true, label: '每个账号开几条通道' },
  // REDRAW_ONE_KNOB_V1（m15338）：原来「一直重抽」和「最多重抽几次」是两格，
  // 合起来才说得清语义，还占了检查器一个控件（总数上限 32，实测撞到 33 就报错）。
  // 现在一格：0 = 不重抽，1~20 = 每条通道最多重抽这么多次。
  exitRedraw:         { def: 20,     min: 0,       max: 20,      step: 1,     unit: '次',   group: '通道与账号', label: '每条通道最多重抽几次（0=不重抽，20=基本等于一直抽）' },
  exitLanes:          { def: 6,      min: 1,       max: 20,      step: 1,     unit: '路',   group: '通道与账号', label: '同时起几条通道（并发）' },
  maxExits:           { def: 80,     min: 10,      max: 400,     step: 10,    unit: '条',   group: '通道与账号', hidden: true, label: '最多保留几条通道' },
  // SETUP_BUDGET_V1（m15338）：一键配置只在「新装第一次」用，用户盯着屏幕等，
  // 不能像平时挂机那样一条通道重抽 5 分钟。到预算就带着当前结果返回。
  setupBudgetMs:      { def: 45000,  min: 10000, max: 180000,  step: 5000,  unit: '毫秒', group: '通道与账号', label: '一键配置最多等多久' },
  batchWaitMs:        { def: 20000,  min: 0,       max: 180000,  step: 5000,  unit: '毫秒', group: '通道与账号', label: '换下一批前先等多久（让这一批每条通道都连一次）' },
  exitPortStart:      { def: 28100,  min: 20000,   max: 60000,   step: 100,   unit: '端口', group: '通道与账号', label: '通道端口从哪开始' },

  // —— 发送：这一轮怎么打出去 ——
  maxAttempts:         { def: 32,     min: 1,       max: 120,     step: 4,     unit: '个',   group: '发送', label: '一轮最多试几条通道' },
  raceWidth:           { def: 0,      min: 0,       max: 120,     step: 4,     unit: '路',   group: '发送', label: '同时并发几路（0=自动）' },
  connectTimeoutMs:    { def: 8000,   min: 2000,    max: 30000,   step: 1000,  unit: '毫秒', group: '发送', label: '单条通道连接超时' },
  coolMs:         { def: 1800000,min: 60000,   max: 86400000,step: 60000, unit: '毫秒', group: '发送', label: '通道冷却多久再重试' },

  // —— 面板：多久刷一次 ——
  // 面板刷新由 App 数据回调和插件内部定时器负责，不再作为用户参数；字段保留给旧配置读取。
  panelIntervalMs:     { def: 5000,   min: 1000,    max: 60000,   step: 1000,  unit: '毫秒', group: '面板', hidden: true, label: '面板刷新间隔（内部）' },
  exitIpIntervalMs:    { def: 30000,  min: 5000,    max: 600000,  step: 5000,  unit: '毫秒', group: '测试',   label: '出口 IP 自动探测间隔' },
  quoteIntervalMs:     { def: 30000,  min: 5000,    max: 600000,  step: 5000,  unit: '毫秒', group: '面板', hidden: true, label: '自动筛选多久跑一次' },
};

/**
 * GROUP_ORDER_V1（m14723）：UI 按这个顺序渲染分组，不靠对象键顺序。
 * 编排依据是用户的实际操作流：先看池子 → 再管通道和账号 → 然后才是测试/发送/刷新频率。
 */
export const GROUP_ORDER = ['出口 IP 池', '通道与账号', '测试', '发送'];

let _cache = null;
let _cacheStamp = '';

function stampOf(stat) {
  if (!stat) return '';
  return `${stat.mtimeMs}|${stat.size}`;
}

/** 夹到合法区间；非数字回落默认值。 */
function clampField(key, raw) {
  const f = RUNTIME_FIELDS[key];
  if (!f) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return f.def;
  return Math.max(f.min, Math.min(f.max, Math.round(n)));
}

/**
 * 读取运行参数（缺的字段用默认值补）。
 * 同一个 mtime 直接复用上次的对象。
 */
export function readRuntime() {
  let stat = null;
  try { stat = fs.statSync(RT_PATH); } catch { /* 没文件就是全默认 */ }
  const stamp = stampOf(stat);
  if (_cache && stamp === _cacheStamp) return _cache;

  let saved = {};
  if (stat) {
    try { saved = JSON.parse(fs.readFileSync(RT_PATH, 'utf8')) || {}; } catch { saved = {}; }
  }
  const out = {};
  for (const key of Object.keys(RUNTIME_FIELDS)) {
    out[key] = clampField(key, saved[key] !== undefined ? saved[key] : RUNTIME_FIELDS[key].def);
  }
  _cache = out;
  _cacheStamp = stamp;
  return out;
}

/** 合并写入（只覆盖传进来的字段）。返回写入后的完整参数。 */
export function writeRuntime(patch) {
  const cur = { ...readRuntime() };
  for (const key of Object.keys(patch || {})) {
    if (!RUNTIME_FIELDS[key]) continue;
    cur[key] = clampField(key, patch[key]);
  }
  try {
    fs.writeFileSync(RT_PATH, `${JSON.stringify(cur, null, 2)}\n`, 'utf8');
  } catch { /* 写不进去就只在内存里生效，下次读又是默认值 */ }
  _cache = cur;
  try { _cacheStamp = stampOf(fs.statSync(RT_PATH)); } catch { _cacheStamp = ''; }
  return cur;
}

/** 恢复默认：删掉文件即可。 */
export function resetRuntime() {
  try { fs.unlinkSync(RT_PATH); } catch { /* ignore */ }
  _cache = null;
  _cacheStamp = '__reset__';
  return readRuntime();
}

/** 按分组给 UI 用：`[{group, fields:[{key,label,def,min,max,step,unit,value}]}]` */
export function runtimeGroups() {
  const cur = readRuntime();
  const order = [];
  const bucket = new Map();
  for (const [key, f] of Object.entries(RUNTIME_FIELDS)) {
    if (f.hidden) continue; // DUAL_ONLY_V1：失效参数不再上界面
    if (!bucket.has(f.group)) { bucket.set(f.group, []); order.push(f.group); }
    bucket.get(f.group).push({
      key, label: f.label, def: f.def, min: f.min, max: f.max, step: f.step, unit: f.unit, value: cur[key],
      type: f.type || '', onLabel: f.onLabel || '', offLabel: f.offLabel || '',
    });
  }
  // GROUP_ORDER_V1：按显式顺序输出，未列出的组兜在最后（新增字段不会掉队）。
  const seen = new Set();
  const final = [];
  for (const g of GROUP_ORDER) {
    if (bucket.has(g)) { final.push(g); seen.add(g); }
  }
  for (const g of order) if (!seen.has(g)) final.push(g);
  return final.map((group) => ({ group, fields: bucket.get(group) }));
}
