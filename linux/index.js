/**
 * dsh-eagent-ui 宿主半（host half）。
 *
 * 两件事：
 * 1. 确保本机 8788 上的 EAgent 桥接服务（http-bridge.js）在跑。
 *    浏览器端 client.js 只跟 127.0.0.1:8788 说话，不经 DSH 的 webServer 代理。
 * 2. 注册 LLM adapter，provider = `eagent`。
 *
 * 为什么必须走 adapter：DSH 的会话记录（session log）只由 `adapter.stream()`
 * 产出的 chunk 组装而成，原生聊天区渲染的正是这份记录。所以「EAgent 的回复
 * 以标准助手消息进 DSH 对话」的唯一正路就是注册一个 LLM adapter——和
 * dsh-ntr-plus 给 ACP 做的事完全一样（见 DSH-NTR-plus lib/index.js 里
 * "adapter.stream() is the ONLY path by which anything lands in DSH's session log"）。
 */
import net from 'node:net';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import dgramNode from 'node:dgram';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { webRequestContent, encodedImages, attachedFileContext } from './lib/request-content.js';
import { createHostCheckpoint } from './lib/host-checkpoint.js';
import { withToolScope } from './lib/session-tools.js';
import { fetchAgentRun } from './lib/bridge-request.js';
import { loopbackFetch } from './lib/loopback-fetch.js';
import { normalizeWebReply } from './lib/tool-protocol.js';
import z from '@deepseek-ai/schemastery';
import { OpenCodeAdapter } from './lib/opencode-adapter.js';
import { createLog } from './lib/opencode-log.js';
import { parseProxySource, mergeProxyLists, canonicalizeProxy } from './lib/proxy-import.js';
import { localIpv4Candidates } from './lib/net-ifaces.js';
import { ensureWarpWgExits, stopWarpWgExits, pruneWarpWgExits, startWarpWgCycle } from './lib/warp-wg.js';
import { scanAdbCandidates } from './lib/adb-scan.js';
// RELAY_STATION_V1：中转站 = CLIProxyAPI config.yaml → api-keys 的映射（面板第三个标签）。
import { readRelay, saveRelayEntry, deleteRelayEntry, readGateway, gatewayModels, gatewayTestModel, syncRelayProvider, syncCoreProviders, ensureRelayGateway, maskKey as maskRelayKey, entryId } from './lib/relay-config.js';
import { DEFAULT_CLI_MODELS } from './lib/cli-provider.js';
// RUNTIME_PARAMS_V1（m13846）：运行参数（探活并发、超时、冷却、刷新间隔……）全部可配。
import { RUNTIME_FIELDS, readRuntime, writeRuntime, resetRuntime, runtimeGroups } from './lib/runtime-config.js';
import { probeProxy, probeProxyText, probeProxyModel, probeTunnelLive, DEFAULT_BRIDGE_MODELS, readLastProxy } from './lib/bridge-provider.js';
// BRIDGE_LOG_V1 / AUTO_ALLOC_V1（m17628）：OpenCode 这条链路自己的日志与自动分配开关。
import { readBridgeLog, clearBridgeLog, blog, BRIDGE_LOG_PATH } from './lib/bridge-log.js';
// AUTO_ALLOC_ALWAYS_V1：自动换批恒开，这个模块不再被面板使用（保留文件供兼容）。

import { startWarpExit, stopWarpExit, stopAllWarpExits, warpStatus, farmWarpAccounts, reapWarpOrphans, warpAccountStats, bootstrapWarp, ensureWarpBin, warmStandby, exitStateStats, markExitState, runtimeRedrawExit, segOfPort, redrawLockedFor, readRedrawLock, refreshBatchSegs, readExitState, standbyLast, readAutoReg, writeAutoReg, autoRegTick, autoRegCountdown, AUTO_COUNT_OPTIONS, autoRegRunning, probeExitIps, firstRunHint, dualBatchSetup, readBatches, noteImportedSegs, markBatch, writeAccountCursor, readAccountCycle, listWarpAccounts, registerWarpAccount } from './lib/warp-egress.js';

import { swallow } from './lib/swallow.js';
export const name = 'dsh-eagent';

// 必须注入 llm 服务：registerAdapter 要在 apply 阶段同步执行，否则
// NO_ADAPTER（模型选择器 catalog 有 eagent 但 adapter 表没有）。dsh-llm-opencode
// 能正常工作正是因为 inject=['llm']（apply 时 ctx.llm 已可用）。
export const inject = ['llm'];
// OpenCode 配置 schema（合并自 dsh-llm-opencode）：cordis 用它生成设置 UI 和默认值。
export const Config = z.object({
  opencode: z.object({
    logDir: z.string().default('~/.dsh/opencode/logs'),
    workspace: z.string().default(''),
    bin: z.string().default('opencode'),
    auto: z.boolean().default(true),
    variant: z.string().default(''),
    timeoutMs: z.number().default(600000),
    stallMs: z.number().min(15000).max(900000).default(180000),
    retryAttempts: z.number().min(1).max(10).default(3),
    models: z.array(z.string()).default([]),
    directEgress: z.boolean().default(false),
  }).default({}),
  // TIME_BASED_DISTILL_V1：定时蒸馏间隔（分钟，默认 10，EAgent 设置 UI 可改）
  distillIntervalMinutes: z.number().min(1).max(60).default(10),
  // CONFIRM_GRACE_CONFIG_V1：发送后确认「网页已接收」的宽限时长（毫秒，默认 45000=45秒；网页思考慢/网络慢时调大，避免误判「没接收」换页重发）
  // WSL_GRACE_RANGE_V1：WSL 网页端配置里 confirmGraceMs 曾调到 1799997（约30分钟）以应对慢网速，
  // 上限放宽到 3600000（1小时）避免 schema 校验把用户已保存的值夹回默认。
  confirmGraceMs: z.number().min(5000).max(3600000).default(45000),
});

const BRIDGE_PORT = 8788;
const BRIDGE_URL = `http://127.0.0.1:${BRIDGE_PORT}`;
/** 同源代理路径：页面 -> 宿主 -> 8788，绕开 CSP / 私有网络限制。 */
const BRIDGE_PROXY_ROUTE = '/dsh-eagent-ui/bridge';
const PROVIDER = 'eagent';
const MODEL_ID = 'eagent-web';
const MODEL_NAME = 'EAgent 网页版';
const MODEL_DESC = '经原 EAgent 桥接连接设置中选择的网页，保留工具、附件和会话续读';
// 模型能力元数据：DSH 的压缩/切换策略要靠 contextWindow 定价，缺了会抛
// MODEL_SWITCH_COMPACTION_FAILED（no context capacity）。
// 注意：eagent 底层是网页模型（doubao/glm/chatgpt/gemini/claude），真实窗口
// 约 128K-200K token，这里给到 400K 留余量。虚报 1000000 会让 DSH 的上下文
// 定价/模型切换把 eagent 当「超大窗口」首选——后台长上下文会话（如 surfcore bili
// 自动化）自动切到 eagent，于是「没用却自动弹网页 + 输入上一轮未完成任务」。
// 但 200000 又太小：DSH 切模型时上下文刚超一点就触发压缩，而 eagent 的摘要式
// checkpoint 对「小段内容」压缩率不足，报「summary is not smaller than the
// shadowed content (1535 >= 1535)」。取 400000：切换时多数情况无需压缩，从根上
// 避开「压缩失败」，又远小于 1000000，不会「永不压缩」而复弹网页。
const CONTEXT_WINDOW = 131072;
// DEEPSEEK_CONTEXT_WINDOW_V1：EAgent 里的所有 DeepSeek 模型统一按 1.05M 上报。
const DEEPSEEK_CONTEXT_WINDOW = 1050000;
// 按模型真实窗口上报给 DSH：之前所有账号池/出口池模型统一报 1000000，
// 导致 DSH 按 80 万 token 的阈值才压缩，而真实上游在 ~30 万 token 就 400。
// 数值取自网关模型目录（limit.context），未知模型回退到 131072。
const MODEL_CONTEXT_WINDOWS = {
  'deepseek-v4.1-flash-free': 1050000,
  'mimo-v2.6-flash-free': 200000,
  'big-pickle': 200000,
  'flint-40b-free': 262144,
  'nemotron-3.5-lightning-free': 262144,
  'nemotron-3.5-super-vl-free': 1048576,
  'iceman-free': 262144,
  'hy4-flash-free': 1048576,
  'subq-savant-1.4-free': 4194304,
  'jev-1.13-free': 64000,
  'seaglass-alpha-free': 1048576,
  'tinsel-alpha-free': 1048576,
};
function contextWindowFor(model) {
  const id = String(model || '');
  if (/deepseek/i.test(id)) return DEEPSEEK_CONTEXT_WINDOW;
  return MODEL_CONTEXT_WINDOWS[id] || CONTEXT_WINDOW;
}
function capabilitiesFor(model) {
  return { ...CAPABILITIES, context: { contextWindow: contextWindowFor(model) } };
}
const DEFAULT_MAX_TOKENS = 8192;
/* ------------------------------------------------------------------ */
/* BRIDGE_PROVIDER_V1（m09888）：代理池模型单独做一个供应商            */
/*                                                                    */
/* 以前这 10 个模型挂在 `eagent` 下面，用 `站点::模型` 复合 id 展开。  */
/* 问题是：`eagent` 是「网页」，代理池是「直连 opencode 上游」，两者    */
/* 的失败方式、额度、代理需求完全不同，混在一个供应商里，选择器看着像 */
/* 一个东西坏了；也没法给代理池单独配默认模型/开关。                   */
/* 所以拆成独立 provider `opencode-bridge`：                           */
/*   · 模型 id 就是裸模型名（glm-5.3-flash-free），不再有 `::`         */
/*   · 请求固定走 bridge 站点 + 代理池，与网页站点互不影响             */
/* ------------------------------------------------------------------ */
// PROVIDER_ID_NO_CLASH_V1：官方插件 dsh-opencode-bridge 已占用 opencode-bridge
// 这个 provider id，同 id 注册会抛 DUPLICATE_ADAPTER、整条注册失败，模型选择器里
// 就只剩官方那条。改用自己的 id，两条并存。
const BRIDGE_PROVIDER = 'opencode-pool';
/* RENAME_EGRESS_V1（m14972）：面板子页早就叫「出口 IP 池」了，供应商名却还留着
 * 旧的「OpenCode 代理池」，选择器里看着像两个东西。这里统一叫「出口 IP 池」。
 * provider id 保持 opencode-pool 不动 —— 改了会让人已经选过的模型认不出来。 */
const BRIDGE_DISPLAY = 'EAgent 出口 IP 池';
// POOL_PROVIDER_V1：第三个 provider —— 走「账号池」站点（同一个本机网关，但语义是账号/key 池）。
const POOL_PROVIDER = 'eagent-pool';
const POOL_DISPLAY = 'EAgent 账号池';
// 账号池的 base.apply 只能跑一次（它内部会注册 adapter / 目录 / discovery，
// 重复跑会连环抛 DUPLICATE）。用模块级标志挡住 5 秒自检的重复调用。
let POOL_APPLIED = false;
// POOL_VIA_PI_AI_V1：true = 账号池 provider 由 llm-pi-ai 配置提供，插件不再自己注册。
const POOL_VIA_PI_AI = true;
// BRIDGE_VIA_PI_AI_V1：true = 出口 IP 池 provider 由 llm-pi-ai 配置提供，
// 走独立的本地出口池 OpenAI 端点（8790），只接出口代理，不复用账号池网关。
// 插件不再注册 opencode-pool，避免同 id 冲突；BridgeLlmAdapter 仅作回退。
const BRIDGE_VIA_PI_AI = true;
const POOL_SITE_ID = 'eagent-pool';
// POOL_MODEL_INLINE_V1：账号池模型直接挂在「EAgent 出口 IP 池」这个可见 provider 下，
// id 用 `eagent-pool/` 前缀区分。不依赖新增 provider 的注册与显示 —— 那条路在 App 侧
// 有白名单/缓存，反复验证都看不到；挂到已有 provider 下则必然可见。
const POOL_MODEL_PREFIX = 'eagent-pool/';

// POOL_OC_SYNC_V1：在模块加载阶段（top-level await）就把 opencode 适配器模块拿到手。
// 之前是 apply 里再动态 import —— 那是个异步竞态：App 的第一次模型目录拉取可能
// 发生在账号池注册完成之前，于是这个组永远不在第一批目录里。
// TLA 由 Node 的动态 import 语义保证：模块完成前 DSH 拿不到 exports。
// TLA_REMOVED_V2：顶层 await import 已被移除。
// App 侧的插件清单加载器没有引擎的文件环境，顶层 import 解析失败会让整个
// 插件被标记为损坏 → App 隐藏它的全部 provider（引擎里却一切正常）。
// 账号池 provider 用插件自带的 PoolLlmAdapter，无任何外部依赖。
let OC_MOD = null;
const POOL_MODEL_DESC = '经 EAgent 账号池（多账号 key 轮换）直连上游的免费模型';
const BRIDGE_DESC = '经本机出口 IP 池直连上游的免费模型，不用开浏览器';

const CAPABILITIES = {
  inputModalities: ['text', 'image'],
  context: { contextWindow: CONTEXT_WINDOW },
  defaultMaxTokens: DEFAULT_MAX_TOKENS,
};

// 出口 IP 池的模型都支持思考强度，但此前 resolveModel 只返回 CAPABILITIES，
// DSH 客户端拿不到 reasoning 元数据，模型选择器里就没有强度可选。
const BRIDGE_REASONING = {
  efforts: [
    { id: 'off', name: 'Off' },
    { id: 'high', name: 'High' },
    { id: 'max', name: 'Max' },
  ],
};
/* ------------------------------------------------------------------ */
/* OpenCode CLI provider（合并自 dsh-llm-opencode）                      */
/* provider id 用 opencode-cli 而不是 opencode：dsh-remote 的 ACP 目录   */
/* 已经占了 opencode（virtual-catalog.js 的 OPENCODE_PROVIDER），同名会抛  */
/* configurable provider "opencode" is already declared。              */
/* ------------------------------------------------------------------ */
const OPENCODE_PROVIDER = 'opencode-cli';
const OPENCODE_DISPLAY = 'OpenCode 终端';

function unwrapOpenCode(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') return value.get();
  return value;
}

function readOpenCodeConfig(raw) {
  const flat = {};
  if (raw !== null && typeof raw === 'object') {
    for (const key of Object.keys(raw)) flat[key] = unwrapOpenCode(raw[key]);
  }
  // MODEL_LIST_ONE_SOURCE_V1：清单只留 lib/cli-provider.js 一份，别在这儿复制。
  if (!Array.isArray(flat.models) || flat.models.length === 0) flat.models = DEFAULT_CLI_MODELS;
  return flat;
}

function registerOpenCode(ctx, llm, config) {
  const settings = readOpenCodeConfig(config);
  const entryId = ctx.fiber && ctx.fiber.entry && ctx.fiber.entry.options ? ctx.fiber.entry.options.id : 'dsh-eagent';
  const log = createLog({ dir: settings.logDir });
  // NO_ADAPTER 永久修复：复用 globalThis 共享 adapter + handle，用
  // handle.replace 原子替换（owned 已含 OPENCODE_PROVIDER，不撞 DUPLICATE）。
  const G = globalThis;
  const adapter = (G.__eagentOpenCodeAdapter ??= new OpenCodeAdapter(settings, log));
  try {
    if (G.__eagentOpenCodeHandle) {
      try { G.__eagentOpenCodeHandle.replace([OPENCODE_PROVIDER]); }
      catch { G.__eagentOpenCodeHandle = null; }
    }
    if (!G.__eagentOpenCodeHandle) G.__eagentOpenCodeHandle = llm.registerAdapter([OPENCODE_PROVIDER], adapter);
  } catch (error) {
    log.error('注册 opencode 适配器失败：' + (error instanceof Error ? error.message : String(error)));
    return;
  }
  try {
    llm.registerConfigurableProviders([
      { provider: OPENCODE_PROVIDER, displayName: OPENCODE_DISPLAY, settingsNs: entryId, settingsPath: [], declared: true },
    ]);
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    if (/already declared/i.test(text)) {
      log.info('provider ' + OPENCODE_PROVIDER + ' 已经被声明过，跳过重复声明（沿用已有那条）');
    } else {
      log.error('声明 opencode provider 失败：' + text);
      return;
    }
  }
  log.info('已注册 OpenCode provider：' + OPENCODE_PROVIDER + '（' + OPENCODE_DISPLAY + '），工作目录 ' + settings.workspace + '，' + settings.models.length + ' 个模型');
  // 不 dispose 共享 adapter：它跨 fiber 存活，llm fiber dispose 时才自然清理
  ctx.effect(() => () => {
    /* 共享 opencode adapter 生命周期交给 globalThis/llm fiber，eagent reload 不主动释放 */
  });
}

const here = path.dirname(fileURLToPath(import.meta.url));
// 兼容两种安装布局：
//   旧：<profile>/bundles/dsh-eagent-ui/  ->  <profile>/plugins/dsh-eagent-plugin/lib/http-bridge.js
//   新：作为 Cordis bundle 装在 <profile>/node_modules/dsh-eagent（本文件与 lib/ 同级）
// 同级有 lib/http-bridge.js 就用自己这一份，否则回退旧布局。
const SELF_PLUGIN_DIR = path.resolve(here);
const LEGACY_PLUGIN_DIR = path.resolve(here, '..', '..', 'plugins', 'dsh-eagent-plugin');
const PLUGIN_DIR = fs.existsSync(path.join(SELF_PLUGIN_DIR, 'lib', 'http-bridge.js')) ? SELF_PLUGIN_DIR : LEGACY_PLUGIN_DIR;
// Windows 桌面端与 WSL 端可能同时运行：WSL 的 8080 端会被 wslrelay 占用，
// Windows 插件因此使用独立端口，避免端口冲突。可用环境变量覆盖。
const OC2API_PORT = Number(process.env.EAGENT_OC2API_PORT) || (process.platform === 'win32' ? 18082 : 8080);
const OC2API_ADMIN_PORT = Number(process.env.EAGENT_OC2API_ADMIN_PORT) || (process.platform === 'win32' ? 18083 : 8081);
// ENV_PROXY_V1：账号池请求经 <env> 注入代理（Linux 8082→8080；Windows 18084→18082）。
const OC2API_ENV_PORT = Number(process.env.EAGENT_ENV_PROXY_PORT) || (process.platform === 'win32' ? 18084 : 8082);
// EXIT_POOL_OPENAI_V1：出口 IP 池独立 OpenAI 端点（Linux 8790；Windows 18790）。
const EXIT_POOL_OPENAI_PORT = Number(process.env.EAGENT_EXIT_POOL_PORT) || (process.platform === 'win32' ? 18790 : 8790);
const EAGENT_ENV_PROXY_LOG = process.platform === 'win32'
  ? path.join(PLUGIN_DIR, '.warp', 'eagent-env-proxy.log')
  : '/tmp/eagent-env-proxy.log';
const EAGENT_EXIT_POOL_LOG = process.platform === 'win32'
  ? path.join(PLUGIN_DIR, '.warp', 'eagent-exit-pool-openai.log')
  : '/tmp/eagent-exit-pool-openai.log';
const BRIDGE_JS = path.join(PLUGIN_DIR, 'lib', 'http-bridge.js');
// 桥接配置（config.json）。桥接地址 bridgeUrl 可在 EAgent 设置里改，
// 这里每次用时读一次，替代写死的 127.0.0.1:8788。
const BRIDGE_CONFIG_JS = path.join(PLUGIN_DIR, 'config.json');

function readBridgeUrl() {
  try {
    const cfg = JSON.parse(fs.readFileSync(BRIDGE_CONFIG_JS, 'utf8'));
    const u = String(cfg.bridgeUrl || '').trim();
    if (u) return u.replace(/\/+$/, '');
  } catch {
    /* 读不到配置就退回默认本机地址 */
  }
  return BRIDGE_URL;
}

/** 桥接监听端口：优先读 config.json 的 bridgeUrl（WSL 网页端是 8789，桌面是 8788），
 *  解析失败再退回 BRIDGE_PORT。EAGENT_BRIDGE_PORT_DYNAMIC_V1 修复 ensureBridge 探错端口
 *  导致 ensureCdpForwarder 永不执行的问题。 */
function bridgePort() {
  try {
    const parsed = new URL(readBridgeUrl());
    const p = Number(parsed.port);
    if (Number.isInteger(p) && p > 0 && p <= 65535) return p;
  } catch {
    /* 解析失败退回默认 */
  }
  return BRIDGE_PORT;
}

/** 读 config.json 的 cdpPort（WSL 网页端本地 CDP 转发器监听端口）。默认 9228。 */
function readCdpPort() {
  try {
    const cfg = JSON.parse(fs.readFileSync(BRIDGE_CONFIG_JS, 'utf8'));
    const p = Number(cfg.cdpPort);
    if (Number.isInteger(p) && p > 0 && p <= 65535) return p;
  } catch {
    /* 读不到退回默认 */
  }
  return 9228;
}

/** 读 config.json 的 sites 数组（DSH 输入框右侧模型选择器用）。 */
function readSites() {
  try {
    const cfg = JSON.parse(fs.readFileSync(BRIDGE_CONFIG_JS, "utf8"));
    return Array.isArray(cfg.sites) ? cfg.sites : [];
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ */
/* 桥接自启动                                                          */
/* ------------------------------------------------------------------ */

/** 端口是否已在监听（true = 桥接已在跑）。 */
function probe(port, timeoutMs = 700, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
      resolve(v);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, host);
  });
}

/** 自动解析可用的 Node.js 运行时：DSH_NODE 环境变量 → 系统 node → DSH 自带 Electron。
 *  这样新电脑即使没装 Node.js，也能用 DSH（Electron）自带的 node 跑起桥接，做到下载即用。 */
function resolveNode() {
  // 1. DSH_NODE 环境变量（用户手动指定，最高优先）
  if (process.env.DSH_NODE && String(process.env.DSH_NODE).trim()) {
    return { command: String(process.env.DSH_NODE).trim(), env: {} };
  }
  // 2. 系统 node（PATH 里能跑 node --version 就用它）
  try {
    const r = spawnSync('node', ['--version'], { windowsHide: true, timeout: 4000, encoding: 'utf8' });
    if (r.status === 0 && r.stdout && String(r.stdout).trim()) {
      return { command: 'node', env: {} };
    }
  } catch {
    /* 系统没 node，继续兜底 */
  }
  // 3. DSH 自带 Electron 当 node（ELECTRON_RUN_AS_NODE=1），不依赖系统 node
  if (process.execPath && fs.existsSync(process.execPath)) {
    return { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } };
  }
  return null;
}

/** 拉起桥接进程（脱离父进程，DSH 关了它也活着）。 */
function spawnBridge() {
  if (!fs.existsSync(BRIDGE_JS)) {
    return { started: false, reason: 'bridge script not found: ' + BRIDGE_JS };
  }
  const rt = resolveNode();
  if (!rt) {
    return { started: false, reason: '找不到可用的 Node.js 运行时（系统未装 node，DSH 也无 Electron 运行时）' };
  }
  try {
    const child = spawn(rt.command, [BRIDGE_JS], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: path.dirname(BRIDGE_JS),
      // BRIDGE_PORT_FROM_CFG_V1：http-bridge 只认 BRIDGE_PORT/PORT（默认 8788），
      // 而 WSL 的 config.json bridgeUrl 是 8789 → 原来子进程落在 8788，
      // ensureBridge 探 8789 永远失败，DSH 重启时看起来「桥接没自动重启」。
      env: { ...process.env, ...(rt.env || {}), BRIDGE_PORT: String(bridgePort()) },
    });
    child.on('error', () => {
      /* node 不在 PATH 时静默放弃，前端会给出可读提示 */
    });
    child.unref();
    return { started: true, pid: child.pid };
  } catch (e) {
    return { started: false, reason: String((e && e.message) || e) };
  }
}

let bridgeStartup = null;

function ensureBridge() {
  if (!bridgeStartup) {
    bridgeStartup = (async () => {
      const port = bridgePort();
      if (await probe(port)) return;
      const result = spawnBridge();
      if (!result.started) throw new Error(`无法启动 EAgent 桥接：${result.reason || '未知错误'}`);
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        if (await probe(port)) return;
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      throw new Error('EAgent 桥接启动后未就绪，请检查 Node.js 路径与桥接启动错误');
    })().finally(() => { bridgeStartup = null; });
  }
  return bridgeStartup;
}

/* ------------------------------------------------------------------ */
/* CDP 转发器自启动（CDP_FORWARDER_AUTOSTART_V1）                       */
/* ------------------------------------------------------------------ */

/** CDP 转发器脚本（Windows 侧）：监听 WSL 网关 IP 172.27.32.1:9228，转发到 Edge 调试实例 127.0.0.1:9228。 */
const CDP_FWD_JS = 'C:/eagent/cdp_fwd_win.cjs';
const CDP_FWD_HOST = '172.27.32.1';
const CDP_FWD_PORT = 9228;

/** 指定 host:port 是否已在监听（probe 的可指定地址版本）。 */
function probeHostPort(host, port, timeoutMs = 700) {
  return probe(port, timeoutMs, host);
}

/** DSH 重启/桥接自启动后，确保 Windows 侧 CDP 转发器活着——
 *  否则网页端（WSL）经 172.27.32.1:9228 访问 Edge 会断链，表现为「网页端打不开」。 */
function ensureCdpForwarder() {
  // EAGENT_WSL_CDP_FWD_V1：网页端（WSL）桥接只 probe 127.0.0.1:9228，
  // 需要一段「127.0.0.1:9228 → Windows 网关 172.27.32.1:9228」的本地转发。
  // 非 Windows 下守护这段转发器（wsl-cdpfwd.cjs），DSH 重启后不再丢。
  if (process.platform !== 'win32') {
    const wslFwd = path.resolve(here, 'lib', 'wsl-cdpfwd.cjs');
    const wslPort = readCdpPort();
    return (async () => {
      try {
        if (!fs.existsSync(wslFwd)) return;
        // ADB_FORWARD_V1：走 adb forward（手机浏览器 CDP）时不要再起 WSL 网关转发器抢 9228 端口。
        // ADB_FORWARD_AUTOSTART_V1：而是在端口不通时先把 adb 转发接回来（有已知目标才做）。
        if (fs.existsSync(path.join(PLUGIN_DIR, '.use-adb-forward'))) {
          if (!(await probeHostPort('127.0.0.1', wslPort))) { try { await ensureAdbForward(); } catch (e) { swallow(e, 'index.js:361'); } }
          return;
        }
        const up = await probeHostPort('127.0.0.1', wslPort);
        if (up) return;
        const rt = resolveNode();
        if (!rt) return;
        const child = spawn(rt.command, [wslFwd], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          cwd: path.dirname(wslFwd),
          env: { ...process.env, ...(rt.env || {}), EAGENT_WSL_CDP_LISTEN_PORT: String(wslPort) },
        });
        child.on('error', () => {
          /* node 不可用时静默放弃 */
        });
        child.unref();
      } catch {
        /* 任何失败都不影响 DSH 启动 */
      }
    })();
  }
  if (!fs.existsSync(CDP_FWD_JS)) return Promise.resolve();
  return (async () => {
    try {
      if (await probeHostPort(CDP_FWD_HOST, CDP_FWD_PORT)) return;
      const rt = resolveNode();
      if (!rt) return;
      const child = spawn(rt.command, [CDP_FWD_JS, CDP_FWD_HOST], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        cwd: path.dirname(CDP_FWD_JS),
        env: { ...process.env, ...(rt.env || {}) },
      });
      child.on('error', () => {
        /* node 不可用时静默放弃 */
      });
      child.unref();
    } catch {
      /* 静默：转发器起不来不影响 DSH 主流程，下次自检再试 */
    }
  })();
}


/* ------------------------------------------------------------------ */
/* ADB_FORWARD_AUTOSTART_V1：点「连接 EAgent」时顺带把 adb 一键接回来     */
/* ------------------------------------------------------------------ */
// 手机版通过 adb forward 把浏览器的 CDP 调试口转到本机 9228。手机重启、
// 无线调试开关、断线都会让 adb 掉线，用户必须手动跑脚本。这里由连接动作触发：
//   1) 有已知 target（config.json 的 adbTarget）→ 直接 adb connect + forward
//   2) 没有 target → 返回 need-target，前端提示端口并写入 adbTarget
const ADB_TARGET_KEY = 'adbTarget';
// EDGE_LAUNCH_ACTIVITY：正确的 Edge 主 Activity 是 com.microsoft.ruby.Main。
// 原来写死的 com.microsoft.emmx.MainActivity 根本不存在，am start 永远报
// "Activity class does not exist"，Edge 起不到前台，CDP 一直连不上。
const EDGE_LAUNCH_ACTIVITY = 'com.microsoft.emmx/com.microsoft.ruby.Main';

// config.json 在代理池有上万条时接近 500KB：面板每 5 秒渲染一次、每次要读好几遍，
// 按 mtime+size 缓存一份解析结果，文件被改写（mtime 变）才重新解析。
let bridgeConfigCache = null; // { mtimeMs, size, data }
function readBridgeConfigFile() {
  try {
    const st = fs.statSync(BRIDGE_CONFIG_JS);
    const hit = bridgeConfigCache;
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.data;
    const data = JSON.parse(fs.readFileSync(BRIDGE_CONFIG_JS, 'utf8'));
    if (data && typeof data === 'object') bridgeConfigCache = { mtimeMs: st.mtimeMs, size: st.size, data };
    return data;
  } catch {
    return {};
  }
}

function writeBridgeConfigFile(patch) {
  try {
    const next = { ...readBridgeConfigFile(), ...patch };
    fs.writeFileSync(BRIDGE_CONFIG_JS, JSON.stringify(next, null, 2));
    return true;
  } catch {
    return false;
  }
}

// —— Bridge 站点代理池（config.json 里 bridge 型站点的 proxies 数组）——
const BRIDGE_PROXY_SCHEMES = ['http', 'https', 'socks4', 'socks4a', 'socks5', 'socks5h'];

function bridgeSiteIndex(sites) {
  const list = Array.isArray(sites) ? sites : [];
  // SITE_PICK_V1：必须优先精确命中 opencode-bridge。池里还有同为 kind=bridge 的
  // eagent-pool（排在最前）和 opencode-srvA，之前按「id 或 kind」取第一个命中，
  // 结果所有「出口池对齐 / 写池子」都写到了 eagent-pool，真正给 8790 用的
  // opencode-bridge.proxies 永远不更新（死端口清不掉、活出口加不进来 → 503）。
  const exact = list.findIndex((s) => s && String(s.id).toLowerCase() === 'opencode-bridge');
  if (exact >= 0) return exact;
  try {
    const active = String(readBridgeConfigFile().activeSite || '').toLowerCase();
    if (active) {
      const hit = list.findIndex((s) => s && String(s.id).toLowerCase() === active);
      if (hit >= 0) return hit;
    }
  } catch { /* ignore */ }
  return list.findIndex((s) => s && String(s.kind).toLowerCase() === 'bridge');
}

function readBridgeProxies() {
  const cfg = readBridgeConfigFile();
  const sites = Array.isArray(cfg.sites) ? cfg.sites : [];
  const idx = bridgeSiteIndex(sites);
  if (idx < 0) return [];
  return Array.isArray(sites[idx].proxies) ? sites[idx].proxies.map((p) => String(p).trim()).filter(Boolean) : [];
}

let poolVersion = 0;
// RECENT_FIRST_V1（m11389）：自己手动加/导入的出口要一直排在最前面。
// 池子里上万条时，仅靠写进数组头部不够——面板会按「能不能用」重排，
// 一条还没测过的新出口必进 unknown 档，又被上万条同档的淹没。
// 这里单独记一份"最近由人添加的"清单，排序时无条件提到最前。
function readRecentProxies() {
  const cfg = readBridgeConfigFile();
  const sites = Array.isArray(cfg.sites) ? cfg.sites : [];
  const idx = bridgeSiteIndex(sites);
  if (idx < 0) return [];
  const raw = sites[idx].recentProxies;
  return Array.isArray(raw) ? raw.map((p) => String(p).trim()).filter(Boolean) : [];
}

function writeRecentProxies(incoming) {
  const cfg = readBridgeConfigFile();
  const sites = Array.isArray(cfg.sites) ? cfg.sites : [];
  const idx = bridgeSiteIndex(sites);
  if (idx < 0) return;
  const pool = new Set(readBridgeProxies());
  const fresh = (Array.isArray(incoming) ? incoming : []).map((p) => String(p).trim()).filter(Boolean);
  const merged = [];
  for (const p of [...fresh, ...readRecentProxies()]) {
    if (!pool.has(p) || merged.includes(p)) continue;
    merged.push(p);
    if (merged.length >= 20) break;
  }
  sites[idx] = { ...sites[idx], recentProxies: merged };
  writeBridgeConfigFile({ sites });
}

function writeBridgeProxies(proxies) {
  poolVersion += 1;
  const cfg = readBridgeConfigFile();
  const sites = Array.isArray(cfg.sites) ? cfg.sites : [];
  const idx = bridgeSiteIndex(sites);
  const list = Array.isArray(proxies) ? proxies.map((p) => String(p).trim()).filter(Boolean) : [];
  if (idx >= 0) {
    // RECENT_FIRST_V1：池子变了就顺手把 recent 里已经不在池中的清掉。
    const pool = new Set(list);
    const recent = Array.isArray(sites[idx].recentProxies)
      ? sites[idx].recentProxies.map((p) => String(p).trim()).filter((p) => pool.has(p)).slice(0, 20)
      : [];
    sites[idx] = { ...sites[idx], proxies: list, recentProxies: recent };
  } else {
    sites.push({
      id: 'opencode-bridge', name: 'OpenCode Bridge', kind: 'bridge', provider: 'opencode-bridge',
      url: 'https://opencode.ai/inference/openai/v1', baseUrl: 'https://opencode.ai/inference/openai/v1',
      apiKey: 'public', model: 'deepseek-v4.1-flash-free', proxies: list,
    });
  }
  return writeBridgeConfigFile({ sites });
}

// —— 钉住某个出口（点面板某一行 = 就用它，不点就按顺序轮换）——
function readPinnedProxy() {
  const site = readBridgeSite();
  return site ? String(site.pinnedProxy || '') : '';
}
function writePinnedProxy(proxy) {
  const cfg = readBridgeConfigFile();
  const sites = Array.isArray(cfg.sites) ? cfg.sites : [];
  const idx = bridgeSiteIndex(sites);
  const value = String(proxy || '').trim();
  poolVersion += 1;
  if (idx >= 0) sites[idx] = { ...sites[idx], pinnedProxy: value };
  return writeBridgeConfigFile({ sites });
}

// scheme + 地址 → bridge 认识的代理 URL（默认端口交给 bridge 端 normalizeProxy 补）。
function buildProxyEntry(scheme, address) {
  const a = String(address || '').trim();
  if (!a) return '';
  // FIELD_BUDGET_V1（m18760）：协议不再单独一格，用户可以直接把
  // `socks5://1.2.3.4:1080` 整串填进「出口地址」。这时不能再拼一次协议
  // （拼出来是 `socks5h://socks5://...`），直接交给 canonicalizeProxy 收敛。
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(a)) {
    return canonicalizeProxy(a) || '';
  }
  const s = String(scheme || '').trim().toLowerCase() || 'socks5h';
  if (!BRIDGE_PROXY_SCHEMES.includes(s)) return '';
  return `${s}://${a}`;
}

// 代理池显示脱敏：user:pass@host:port → ***@host:port
function redactProxyText(raw) {
  return String(raw || '').replace(/\/\/[^/@]+@/, '//***@');
}

// 合并导入的代理（去重、上限 20000 条）。
// PREPEND_IMPORT_V1：手动导入的排最前——池子里常有一万多条，追加到末尾等于看不见（m09516）。
function mergeBridgeProxies(incoming) {
  const merged = mergeProxyLists(readBridgeProxies(), incoming, 20000, { prepend: true });
  if (merged.added > 0) {
    writeBridgeProxies(merged.proxies);
    // RECENT_FIRST_V1：导入的这批记成"刚加进来的"，排到第 1 屏（最多 20 条）。
    writeRecentProxies(incoming);
  }
  return merged;
}

// 自动清理（m09098）：每翻一批就「探活 → 删连不上的 → 留下来的测全部模型 →
// 一个模型都用不了的也删」。用户明确要求不要一个个点，全部自动跑。
let autoSweepRunning = false;
let lastAutoSweep = null;
// 触到兜底下限（整轮一个好用的都没有）就静默一段时间，否则每 30 秒重测同一批，
// 既费流量又永远筛不出结果。
let autoSweepPauseUntil = 0;
// 本轮「筛到 10 个可用为止」的整体进度（多少批、删了多少、现在几个能用）。
let lastSweepRun = null;
// 代理列表一次渲染多少条（m09178）。
// App 的 list 组件硬上限 50，且没有「滚动到底」回调，所以不做翻页按钮：
// 一次摆 50 条，用户自己上下滑动浏览，翻页那套按钮全部去掉。
// RUNTIME_PARAMS_V1（m13846）：这些数字以前是写死的常量，现在从「运行参数」读，
// 用 getter 包一层，用户改完下次取值就生效，不用重启桥接。
// MEM_BOUND_V1（m14786）：用户设多少就按多少探测/筛选，不设人为上限。
// 但 App 的 list 组件一屏最多渲染 50 项，显示层单独夹一次，否则多出来的看不见。
const LIST_RENDER_MAX = 50;
const PROXY_PAGE_SIZE = () => readRuntime().pageSize;
const PROXY_SHOW_SIZE = () => Math.min(readRuntime().pageSize, LIST_RENDER_MAX);
// 自动筛选每批扫多少条（和渲染无关：探活并发 × 3 秒，一批 10 个约 3~5 秒）。
// PAGE_SIZE_DUAL_V1（m14765）：每批探测条数跟着「出口 IP 池显示几条」走，不再单独一个旋钮。
const SWEEP_BATCH = () => readRuntime().pageSize;
// 删除下限：不管怎么筛，池里至少留这么多条（防止一次全删空）。
const SWEEP_SAFE_MIN = () => readRuntime().sweepSafeMin;
// 探活结果缓存：proxy → { ok, ms, at }。面板靠它决定「亮/暗」。
// 持久化到 .bridge-probe.json，重启后仍然能看到上次的亮暗结果。
const PROBE_CACHE_PATH = path.join(PLUGIN_DIR, '.bridge-probe.json');
let probeCache = null;
// 缓存版本号：面板的代理池行是绑定到 data 的，每秒重算一次太浪费，
// 用这几个计数器判断「有没有东西真的变了」，没变就直接复用上次算好的行。
let probeVersion = 0;
function readProbeCache() {
  if (probeCache) return probeCache;
  try {
    const data = JSON.parse(fs.readFileSync(PROBE_CACHE_PATH, 'utf8'));
    probeCache = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch { probeCache = {}; }
  return probeCache;
}
function writeProbeCache() {
  probeVersion += 1;
  try { fs.writeFileSync(PROBE_CACHE_PATH, JSON.stringify(probeCache || {}, null, 1), 'utf8'); } catch { /* 落盘失败不影响面板 */ }
}

// —— 模型矩阵：出口 × 模型 的可用性 ——
// 面板上给每个出口展开一行「这个出口配哪个模型能用」。
// 和探活（只看隧道通不通）是两件事：能连上 ≠ 有额度 ≠ 这个模型存在。
const MATRIX_PATH = path.join(PLUGIN_DIR, '.bridge-matrix.json');
let matrixCache = null;
function readMatrixCache() {
  if (matrixCache) return matrixCache;
  try {
    const d = JSON.parse(fs.readFileSync(MATRIX_PATH, 'utf8'));
    matrixCache = d && typeof d === 'object' && !Array.isArray(d) ? d : {};
  } catch { matrixCache = {}; }
  return matrixCache;
}
let matrixVersion = 0;
function writeMatrixCache() {
  matrixVersion += 1;
  try { fs.writeFileSync(MATRIX_PATH, JSON.stringify(matrixCache || {}, null, 1), 'utf8'); } catch { /* ignore */ }
}
// 矩阵里某一格：key = `${proxy}\n${model}` → { ok, kind, ms, at, detail }
function matrixKey(proxy, model) { return `${proxy}\n${model}`; }
function matrixCell(proxy, model) { return readMatrixCache()[matrixKey(proxy, model)] || null; }
let matrixRunning = '';
let lastMatrixRun = null;
// EXIT_MODEL_PROBE_ALL_V1：出口池「测试全部模型」照账号池的做法跑后台任务：
// 不占界面的 pending，进度每 5 秒随面板 data 刷新；关掉面板也会继续测完。
const exitModelProbe = { running: false, done: 0, total: 0, proxies: 0, models: 0, startedAt: 0, what: '' };

/** 读当前 bridge 站点对象（带 model/baseUrl/apiKey），没有就 null。 */
function readBridgeSite() {
  const cfg = readBridgeConfigFile();
  const sites = Array.isArray(cfg.sites) ? cfg.sites : [];
  const idx = bridgeSiteIndex(sites);
  return idx >= 0 ? sites[idx] : null;
}

/**
 * 面板显示顺序 = 探活顺序：亮的（隧道通）在前，其次是没测过的，最后是判死的。
 * 轮换用的是配置文件里的原顺序，这里只影响「先测谁、先看谁」。
 */
function orderedProxies() {
  const list = readBridgeProxies();
  const cache = readProbeCache();
  const mx = readMatrixCache();
  const models = DEFAULT_BRIDGE_MODELS;
  const now = Date.now();
  const FRESH = 30 * 60 * 1000;
  // 「可用」的判定 = 这条代理下至少有一个模型真能出字，且结论还新（m08609 + MATRIX_FRESH_V1）。
  const hasModel = (p) => models.some((m) => {
    const c = mx[`${p}\n${m}`];
    return !!c && c.ok && c.at && (now - c.at) < FRESH;
  });
  // ORDER_V2（m11137）：按「现在还能不能用」分五档，最该点的排最前。
  //   ① 能用（矩阵里有新鲜的 ok）          ② 今天额度用完（明天会恢复，别删）
  //   ③ 模型不能用（线路通，但模型对该身份关闭）  ④ 线路通但还没测模型
  //   ⑤ 连不上（network）  ⑥ 还没测
  const live = [];
  const quota = [];
  const modelOff = [];
  const tunnel = [];
  const dead = [];
  const unknown = [];
  for (const p of list) {
    const rec = cache[p];
    const recFresh = rec && rec.kind && rec.at && (now - rec.at) < FRESH ? rec : null;
    if (hasModel(p)) live.push(p);
    else if (recFresh && recFresh.kind === 'quota') quota.push(p);
    else if (recFresh && recFresh.kind === 'model') modelOff.push(p);
    else if (recFresh && recFresh.kind === 'network') dead.push(p);
    else if (recFresh && recFresh.kind === 'usable') live.push(p);
    else if (rec && rec.ok) tunnel.push(p);
    else unknown.push(p);
  }
  // RECENT_FIRST_V1：人手加的那几条永远在第 1 屏，不管状态如何。
  const recent = readRecentProxies();
  const recentSet = new Set(recent);
  const sorted = [...live, ...quota, ...modelOff, ...tunnel, ...unknown, ...dead].filter((p) => !recentSet.has(p));
  return [...recent, ...sorted];
}

/** 探一个出口 × 一批模型，结果写进矩阵缓存。 */
// 逐格串行测 10 个模型 = 最坏 10 × 20 秒 = 3 分多钟，用户嫌慢（m08716）。
// 改成小并发：同一出口同时发 8 个模型的请求，每个 12 秒超时，
// 实测 10 个模型一轮 12.0 秒（原来逐格串行 2~3 分钟）。
async function probeOneProxyMatrix(proxy, models, concurrency = 0, onCell = null) {
  // RUNTIME_PARAMS_V1：并发可由用户调，传 0 表示用配置里的值。
  const conc = concurrency > 0 ? concurrency : readRuntime().matrixConcurrency;
  const site = readBridgeSite();
  if (!site) return { error: '没有 Bridge 站点' };
  const rows = [];
  const queue = [...models];
  const workers = Array.from({ length: Math.max(1, Math.min(conc, queue.length)) }, async () => {
    for (;;) {
      const model = queue.shift();
      if (!model) return;
      // 单格实测 1~3 秒就返回（额度用完 / 模型下线都是立刻回 400/429），
      // 12 秒的上限只在真断网时才会用到，压到 6 秒让「卡住的格」早点放手。
      // PROBE_ACCOUNT_METHOD_V1：改用账号池同一套探针 `probeProxy`。
      // 经这条出口发一条按官方 CLI 整形过的最小请求，HTTP 200 就算能用。
      const probe = await probeProxy(proxy, {
        model,
        baseUrl: site.baseUrl,
        apiKey: site.apiKey,
        timeoutMs: readRuntime().matrixTimeoutMs,
      });
      const r = probe && !probe.ok && probe.kind === 'model' ? { ...probe, kind: 'unavailable' } : probe;
      const cell = { ...r, at: Date.now() };
      readMatrixCache()[matrixKey(proxy, model)] = cell;
      rows.push({ model, ...cell });
      writeMatrixCache();
      // 每测完一格就回报一次，面板上能看到「已测 3/10」而不是干等。
      try { onCell && onCell({ model, ok: !!r.ok, kind: r.kind }); } catch (_) {}
    }
  });
  await Promise.all(workers);
  // 按传入顺序还回去，界面上的行序不能因为并发而乱跳。
  rows.sort((a, b) => models.indexOf(a.model) - models.indexOf(b.model));
  return { rows };
}
/**
 * 延后一拍再跑自动清理。
 * 现在已经没有翻页按钮了（m09178），去重改由调用方的 30 秒冷却负责，
 * 这里只管「别让两个筛选同时跑」。
 */
/**
 * AUTO_PROBE_RESIDENT_V1（m16847）：三条自动探测的**唯一入口**，不依赖面板是否打开。
 *
 * 为什么要有这个函数：出口 IP 探测、模型矩阵测试、代理池自动筛选原来都写死在
 * `dshGo.panel('eagent-panel', { data })` 的回调里。那个回调只有面板打开时
 * 宿主才会驱动 —— 面板一关，三条链路全停；用户下次进来看到的是几小时前的旧数据，
 * 只能手动点。用户的原话是「为什么探测出口IP测试的时候都需要我自己点，
 * 它不是会自动测试吗」「测试模型的时候也是这样」（m16847 / m16869）。
 *
 * 现在由 apply() 里的常驻 setInterval 驱动，面板打开时再额外快速触发一次。
 * 所有子任务自带节流（exitIpIntervalMs / quoteIntervalMs / resultFreshMs），
 * 所以高频调用是安全的。
 */
function autoProbeTick() {
  // ① 代理池自动筛选 —— SWEEP_OFF_V1（m19010）：双缓冲结构下关掉了。
  // 它每 30 秒数一遍「可用的够不够」，不够就自己探一遍再**删掉**探不通的。
  // 现在池子里放的就是 A/B 两批正在跑的通道：这批刚好在重抽、或某条正被 Cloudflare 限流，
  // 它就当成死的删掉 —— 隧道还在跑，池子里的入口却没了，双缓冲直接被削掉一角。
  // 入口的生死现在只由批次自己负责（起通道时每一条都验过），这层旧的筛选不再参与。
  // 下面 ② 模型矩阵、③ 出口 IP 探测照旧。

  // ② 模型测试只在用户点「测试全部出口 / 单格」时运行，不再后台自动补测。

  // ③ 出口 IP：每 exitIpIntervalMs 探一次（在跑才有意义）。
  try {
    if (Date.now() - exitIpsAt > readRuntime().exitIpIntervalMs && warpStatus().running.length && !exitIpsRunning) {
      exitIpsRunning = true;
      probeExitIps({ timeoutMs: 9000 })
        .then((r) => {
          // EXIT_IP_PRUNE_V1（m15338）：probeExitIps 只探「那一刻在跑」的通道，
          // 但通道随时会被关掉换新的；旧记录留着会让面板同时显示
          // 「5 条通道 · 8 个额度桶」这种不可能的组合（桶不可能比通道多）。
          // 这里按当前在跑端口过滤一次，只留还活着的那几条。
          // 注意别把这个变量叫 alive —— 面板回调里有一个同名标志，以前就是它被遮蔽了。
          let live = new Set();
          try { live = new Set((warpStatus().running || []).map((x) => String(x.proxy))); } catch { live = new Set(); }
          exitIps = (Array.isArray(r) ? r : []).filter((x) => x && live.has(String(x.proxy)));
          exitIpsAt = Date.now();
        })
        .catch(() => {})
        .finally(() => { exitIpsRunning = false; });
    }
  } catch (e) { swallow(e, 'index.js:764'); }

  // ③.5 出口池与通道自动对齐（POOL_SYNC_V1）。
  //
  // 池子原来只追加（mergeBridgeProxies），隧道关掉后死端口永远留在池子里：
  // 面板上「出口池 22 条」而实际只有 18 条隧道在跑，用户看到的就是「不实时」。
  // 这里每 tick 做一次对齐：**只删「本机 WARP 端口、且已经没在跑」的那些**，
  // 手动导入的外部代理（非 127.0.0.1 的 socks）一律不动。
  try {
    if (Date.now() - lastPoolSyncAt > 15000) {
      lastPoolSyncAt = Date.now();
      syncPoolWithTunnels();
      // BATCH_SEGS_LIVE_V1：顺手把两批的 segs 按此刻真实 /64 刷新。
      // 撞桶（含运行期换账号重抽）换了 /64 之后，segs 还停在起批时的旧值，
      // 面板就一直在报「起通道时的旧撞桶」，怎么等都不归零。
      // 刷成实时的之后，撞桶归零 = 真的抽干净了。
      try { refreshBatchSegs('active'); } catch { /* ignore */ }
      try { refreshBatchSegs('standby'); } catch { /* ignore */ }
      // BATCH_REFILL_V1：缺条数就补（用户实测「B 批 7 条，从不触发重抽」）。
      void refillShortBatch().catch(() => {});
    }
  } catch (e) { swallow(e, 'index.js:768'); }

  // ④ 出口额度：给在跑的每条通道真发一句话，把能用/额度/连不上落到 exit-state。
  //
  // EXIT_STATE_REFRESH_V1：SWEEP_OFF_V1 把自动筛选关掉是对的（它会把正在重抽、
  // 或刚好被 Cloudflare 限流的通道当成死的**删掉**，双缓冲被削一角），
  // 但它连「探测」一起砍了 —— 于是 markExitState 只在起通道那一刻跑过一次，
  // 之后出口状态就冻住：面板上 10 条出口一直显示「还没测」，等多久都不会自己连上。
  //
  // 这里只补探测，**绝不删任何出口**：结论写进 exit-state，面板据此显示能用/不能用；
  // 入口的去留仍由批次自己负责，跟 SWEEP_OFF_V1 的原则不冲突。
  try {
    if (!exitProbeRunning
        && Date.now() - lastExitProbeAt > Math.max(15000, Number(readRuntime().exitIpIntervalMs) || 30000)) {
      refreshRunningExitStates().catch(() => {});
    }
  } catch (e) { swallow(e, 'index.js:766'); }
}

/**
 * BATCH_REFILL_V1：某批凑不满就自己补。
 *
 * 用户实测：「B 批为 7，发现他并没有触发重抽」—— 原来只有**撞桶**才重抽，
 * 缺条数（隧道挂了 / 重抽失败被剔掉）没有任何机制去补，那批就永远短一条腿，
 * 面板上一直显示 7 条。这里按「每批几条」检查，缺多少补多少，
 * 走 dualBatchSetup 的补批语义（skipAccounts 非空 = 只补备批，不动在用那批）。
 */
let refillRunning = false;
// LOCK_ATOMIC_V1：dualBatchSetup 终点上锁期间，运行期重抽/池子对齐不得进入。
// 起通道结束(warpRunning=false)到终点上锁完成之间有个窗口，运行期重抽会抢先
// 进来 stopWarpExit 拆锁。这个标志把这个窗口封死。
let lockingNow = false;
async function refillShortBatch() {
  if (refillRunning || warpRunning) return;
  // LOCK_HALTS_ALL_V1：上锁后（终态）补批也停 —— 锁住的这批是完整的，
  // 不该再因为「去重丢了几条」就去补，否则补批的 dualBatchSetup 又重抽又拆锁。
  try {
    const lk = readRedrawLock();
    if (lk && lk.locked && Array.isArray(lk.ports) && lk.ports.length) return;
  } catch { /* ignore */ }
  let want = 10;
  try { want = Math.max(1, Number(readRuntime().batchSize) || 10); } catch { want = 10; }
  const b = readBatches();
  // 只看「已经登记过、但条数不够」的批；两批都空说明还没起过通道，不归这里管。
  const shortOf = (sl) => {
    const x = b[sl];
    if (!x || !Array.isArray(x.ports) || !x.ports.length) return 0;
    return Math.max(0, want - x.ports.length);
  };
  const short = shortOf('active') + shortOf('standby');
  if (!short) return;
  refillRunning = true;
  try {
    blog(`补批：两批缺 ${short} 条（目标每批 ${want}），开始补`);
    const used = [];
    try { for (const r of (warpStatus().running || [])) if (r && r.account) used.push(String(r.account)); } catch { /* ignore */ }
    const r = await dualBatchSetup({
      perBatch: short,
      deadlineAt: Date.now() + warpBudgetMs(),
      skipAccounts: used,
      probeExit: (px) => probeTunnelLive(px, { timeoutMs: 10000 }),
    });
    const got = (r && (r.standby || []).length) || 0;
    blog(`补批完成：补到 ${got} 条`);
    // REFILL_MARK_BATCH_V1：补出来的隧道**必须登记进批次**。
    //
    // 原来只 mergeWarpIntoPool（进池子）+ blog，没有 markBatch。于是
    // batches.json 的 ports 一直是老的那几条，下次 refillShortBatch 一看
    // 「还缺 N 条」又补一轮 —— 每 15 秒补一次，隧道越堆越多（实测 34 条，
    // 其中 17 条不在任何批次里），全部占着 /64 桶。
    // 后果就是用户看到的：起通道特别慢、重抽一直「仍撞桶」，
    // 因为可用的桶被这堆僵尸隧道预先占了。
    if (got) {
      try {
        const ports = (r.standby || []).map((px) => Number(String(px).split(':').pop())).filter(Boolean);
        const merged = [...(readBatches().standby?.ports || []), ...ports];
        // 去重后按 batchSize 截断，别让备批无限长。
        const uniq = [...new Set(merged)].slice(0, want);
        markBatch('standby', uniq);
        blog(`补批登记：B 批现有 ${uniq.length} 条`);
      } catch { /* ignore */ }
      try { mergeWarpIntoPool(); } catch { /* ignore */ }
    }
  } catch (e) {
    blog(`补批失败：${String((e && e.message) || e).slice(0, 80)}`);
  } finally { refillRunning = false; }
}

/** POOL_SYNC_V1：让出口池与在跑的隧道保持一致。
 *
 * 只处理**本机 WARP 端口**（socks5://127.0.0.1:NNNN）：
 *   · 隧道已经不在跑 → 从池子里删掉（死端口留着只会让面板数字虚高、
 *     还会被 bridgeSend 挑中去撞 NO_PROXY）；
 *   · 隧道在跑但池子里没有 → 补进去（起通道中途被打断时会出现）。
 * 手动导入的外部代理（非 127.0.0.1）完全不动。
 */
function syncPoolWithTunnels() {
  // LOCK_PROTECT_ONLY_V1：上锁只保护「锁内的端口」，**死端口照样清**。
  // 原来的 LOCK_HALTS_ALL_V1 太粗暴：锁存在就整体 return，导致死端口
  // （旧批次残留、隧道已死）永远清不掉，出口池里堆着 network 的幽灵。
  // 正确逻辑：锁保护的只是锁里那批（全 usable 的），池子里「不在锁内、
  // 且隧道已死」的本机端口，是历史残留，该清就清。
  let lockPorts = new Set();
  try {
    const lk = readRedrawLock();
    if (lk && lk.locked && Array.isArray(lk.ports)) for (const x of lk.ports) lockPorts.add(String(x));
  } catch { /* ignore */ }
  if (lockingNow) return;  // 正在上锁，别插进来清池子
  let cur = [];
  try { cur = readBridgeProxies(); } catch { return; }
  const live = new Set();
  try {
    for (const r of (warpStatus().running || [])) if (r && r.proxy && !r.static) live.add(String(r.proxy));
  } catch { return; }
  const isLocalWarp = (p) => /^socks5:\/\/127\.0\.0\.1:\d+$/i.test(String(p || ''));
  // POOL_SYNC_GUARD_V1：**绝不能因为一次瞬时读空就把池子清光**。
  //
  // 实测踩到（16:11:35）：warpStatus().running 某一瞬间返回空（exits.json 正被
  // 另一个进程重写，或 usque 进程刚好在换账号重启），live 变成空集，
  // 于是 51 条本机端口全部被判成「已经不在跑」一次性删掉 ——
  // 面板上就是「起通路失败/没完成，过一会儿出口池又自己长回来」。
  //
  // 三道保护：
  //   · live 为空 → 直接跳过（没有任何在跑通道时，无从判断谁死了）；
  //   · 本机端口一个都没匹配上 → 跳过（说明这次读取本身就是坏的，不是真的全关了）；
  //   · 一次删掉超过一半 → 也跳过（真实退出是逐条发生的，不会一跳一半）。
  const localCur = cur.filter(isLocalWarp);
  // POOL_SYNC_DEAD_V1：live 为空要分两种情况，不能一律跳过。
  //
  //   · 真的全停了（用户点了清空 / 全部隧道挂了）→ 池子里本机端口本就该清掉，
  //     否则面板上一排「待探测」，点进去全是 network，用户以为出口坏了。
  //   · 瞬时读空（exits.json 正被另一进程重写）→ 绝不能当成全停。
  //
  // 用「连续两次都读到空」来区分：第一次读到空只记一笔，第二次仍空才真清。
  // 这样单次抖动的代价只是慢一个 tick（15 秒），而真停机不会留下死端口。
  if (!live.size) {
    if (!poolEmptyStreak) { poolEmptyStreak = true; return; }
    // POOL_SYNC_ACTIVITY_GUARD_V1：即使连续两次读到「没有在跑通道」，只要
    // 此刻还有任何起通道活动在进行，就**绝不能清空**。
    //
    // 实测踩到（19:04:46 → 19:05:46）：双缓冲去重刚把 20 条重抽成功，紧接着
    // 重抽的「关掉旧隧道 → 起新隧道」窗口期里，端口短暂不在监听，warpStatus()
    // 连续两次读到 live 为空，于是把 19 条正在重抽/还在用的出口当成死端口
    // 一次性清掉 —— 日志「清掉 19 个死端口」就是这么来的，那 19 条其实都能用。
    //
    // 清空的正确前提是「用户主动清空 / 全部隧道真的挂了」，而不是「某个
    // 起通道动作正在进行中」。所以这里加一道闸：只要 warpRunning（起通道）、
    // refillRunning（补批）、redrawInFlight（运行期重抽）、exitProbeRunning
    // （探活）任意一个在跑，就复位 streak 并跳过，等它们都结束再判断。
    const busyStarting = warpRunning || refillRunning || redrawInFlight.size > 0 || exitProbeRunning;
    if (busyStarting) {
      poolEmptyStreak = false;
      return;
    }
    // 连续两次确认：「确实没有在跑的通道」→ 放行清理（下面的 matched 判据会跳过，
    // 但 kept 会是「只剩非本机出口」，正好把死端口全摘掉）。
    if (localCur.length) {
      try {
        writeBridgeProxies(cur.filter((p) => !isLocalWarp(p)));
        try {
          const pin = readPinnedProxy();
          if (pin && isLocalWarp(pin)) writePinnedProxy('');
        } catch { /* ignore */ }
        blog(`出口池对齐：${cur.length} → ${cur.length - localCur.length} 条（连续两次确认没有在跑通道，清掉 ${localCur.length} 个死端口）`);
      } catch { /* ignore */ }
    }
    return;
  }
  poolEmptyStreak = false;
  if (localCur.length) {
    const matched = localCur.filter((p) => live.has(String(p))).length;
    if (!matched) return;
    if (localCur.length - matched > localCur.length / 2) return;
  }
  // LOCK_PROTECT_ONLY_V1：锁内端口即使当前不在 live（比如隧道刚重启还没被
  // warpStatus 报告），也要保留 —— 锁 = 终态，锁住的这批是稳定可用的。
  // 只有「既不在锁内、又不在 live」的本机端口才是死端口，该删。
  const kept = cur.filter((p) => {
    if (!isLocalWarp(p)) return true;
    if (live.has(String(p))) return true;
    const m = /^socks5:\/\/127\.0\.0\.1:(\d+)$/.exec(String(p || ''));
    if (m && lockPorts.has(m[1])) return true;  // 锁内端口保留
    return false;
  });
  // 补：在跑但池子里缺的
  const have = new Set(kept.map((p) => String(p)));
  const add = [];
  for (const px of live) if (!have.has(px)) add.push(px);
  if (kept.length === cur.length && !add.length) return;
  try {
    writeBridgeProxies(add.length ? [...add, ...kept] : kept);
    // 钉住的那条如果已经不在池里，一并摘掉（PIN_VALID_V1 的另一半：
    // 面板那边只是「不显示已选中」，池子里留着死钉住仍会让 bridgeSend 走空）。
    try {
      const pin = readPinnedProxy();
      if (pin && !kept.includes(pin) && !add.includes(pin)) writePinnedProxy('');
    } catch { /* ignore */ }
    blog(`出口池对齐：${cur.length} → ${kept.length + add.length} 条（删 ${cur.length - kept.length}，补 ${add.length}）`);
  } catch { /* ignore */ }
}

/**
 * 给当前在跑的每条出口探一次额度，写进 exit-state（不删、不关隧道）。
 * 并发上限 3 条 —— 探活本身要 1~7 秒，一次全发会把本机网络打满。
 */
async function refreshRunningExitStates() {
  if (exitProbeRunning) return;
  // LOCK_READONLY_PROBE_V1：上锁只阻止「重抽/换账号」（写操作），
  // **不阻止「探测/更新探活缓存」（只读）**。
  //
  // 原来的 LOCK_HALTS_ALL_V1 太粗暴：锁存在就整体 return，连探测一起停了。
  // 结果：锁是历史遗留的孤立 [28126]，跟当前批次无交集，于是出口池探活缓存
  // 永不更新，面板一直显示「不能用/还没测」，只有手动点选（走矩阵测试另一条路）
  // 才绕过。正确逻辑：锁内端口只探测不重抽；锁外端口正常探测+重抽。
  if (lockingNow) return;  // 正在上锁，别插进来拆锁
  // NO_REDRAW_DURING_START_V1：起通道（warpRunning）或补批（refillRunning）期间，
  // 运行期重抽**完全不插手**。
  //
  // 实测死锁循环（19:56:21 → 19:57:05）：
  //   起通道 dualBatchSetup 刚起好 20 条 → 本函数（每 15 秒）在起通道还没结束时
  //   就探活，发现 quota 就 runtimeRedrawExit 关隧道换账号 → 关掉重开窗口期
  //   隧道全空 → syncPoolWithTunnels「连续两次空」清空池子。
  // 起通道期间隧道本就在被它自己重抽/去重，运行期重抽不该再插一手。
  if (warpRunning || refillRunning) return;
  exitProbeRunning = true;
  lastExitProbeAt = Date.now();
  try {
    const list = (warpStatus().running || []).filter((x) => x && x.proxy && !x.static).map((x) => String(x.proxy));
    if (!list.length) return;
    const limit = 3;
    for (let i = 0; i < list.length; i += limit) {
      const band = list.slice(i, i + limit);
      // eslint-disable-next-line no-await-in-loop
      await Promise.all(band.map(async (proxy) => {
        const port = Number(String(proxy).split(':').pop());
        let res = null;
        // 周期巡检也只验隧道连通，不调用模型、不烧免费额度。
        try { res = await probeTunnelLive(proxy, { timeoutMs: 18000 }); }
        catch (e) { res = { kind: 'network', detail: String(e && e.message || e) }; }
        const kind = String(res.kind || (res.ok ? 'usable' : 'unknown'));
        // 真实请求已经写下 quota 的出口，不能被 15 秒后的连通探针改回 usable，
        // 否则同一个已经被限流的 /64 会被反复选中，用户一直 429。
        let keepQuota = false;
        try {
          const prev = readExitState()[String(port)];
          if (prev && prev.kind === 'quota' && prev.at) {
            const reset = Number(prev.resetInMs) || 3600000;
            if (Date.now() < Number(prev.at) + reset) keepQuota = true;
          }
        } catch { /* ignore */ }
        // RUNTIME_REDRAW_V1：从 usable 掉成 quota 的那条，换账号重抽一次。
        //
        // 只处理「原本能用、现在没额度」这个转折（不是一探到 quota 就抽）：
        // 起通道那一刻抽出来的都是 usable，之后额度被真实消耗才变成 quota ——
        // 用户口径是「重抽在 10 个都能连上之前一直有效」，所以这个转折正是该抽的时刻。
        // 已经在 quota 状态躺着的（下面 prevKind==='quota'）不再重复触发，
        // 否则每 15~30 秒就会把账号池烧一遍。
        let prevKind = '';
        try {
          const prev = readExitState()[String(port)];
          prevKind = String((prev && prev.kind) || '');
        } catch { /* ignore */ }
        // RUNTIME_REDRAW_ALWAYS_V1：**quota 就该抽**，不能只等「usable → quota」这个转折。
        //
        // 原来的条件是 prevKind === 'usable'，理由是「不想每 15 秒烧账号池」。
        // 但起通道那一刻抽到空桶的出口，头一次探活就直接落成 quota，
        // 永远走不到那个转折 —— 面板上那排 ✗ 就一直躺着（实测 4 条 quota 纹丝不动，
        // 而手动对它调 runtimeRedrawExit 立刻 ok:true 换账号成功）。
        //
        // 用三道闸代替那个转折条件，既能覆盖「一上来就 quota」，也不会空烧账号池：
        //   · 已锁（全打通之后）不抽；
        //   · 同上一条端口同时只抽一次（redrawInFlight）；
        //   · 抽过就进冷却（redrawCooldown），冷却期不重复抽。
        const locked = (() => { try { return !!redrawLockedFor(port); } catch { return false; } })();
        const shouldRedraw = kind === 'quota' && !locked
          && !redrawInFlight.has(port)
          && !redrawCooldown.has(`${port}`);
        if (shouldRedraw) {
          redrawInFlight.add(port);
          runtimeRedrawExit({
            port,
            probeExit: (px) => probeTunnelLive(px, { timeoutMs: 10000 }),
            // SWAP_LIMIT_FROM_HITRATE_V1：换账号次数必须跟**实测命中率**挂钩。
            //
            // 原来固定 3 次。实测抽样 10 个账号（pickAccountsRoundRobin，
            // 与重抽同一条路径）：usable 2 / quota 8 —— 命中率约 20%。
            // 那么 3 次全落空的概率是 0.8³ ≈ 51%，一半的重抽都是白试，
            // 表现出来就是「日志说重抽了，出口还是不能用」。
            // 账号池本身有 100+ 个，真正稀缺的是「这一时刻还有额度的桶」，
            // 所以正确做法是**多试几个账号**，而不是少试。
            // 10 次全落空 ≈ 0.8^10 ≈ 10.7%，配合 10 分钟冷却足够收敛。
            swapLimit: 10,
            waitMs: 12000,
            // SELF_SEG_FREE_V1：重抽这条出口时，它**自己那个旧 /64 必须放出来**。
            // 原来一律传「两批全部 segs」，等于把 20 个桶都算成占用 ——
            // 一条出口换 3 个账号、每次都撞回同一批，日志里那一串
            // 「换到 xxx 仍撞桶 …，再换」就是这么来的。
            // 现在按端口查出它当前的 /64 并从占用集合里剔掉（它马上要被关掉重开，
            // 那个桶先空出来才可能抽到「新」桶）。
            usedSegs: (() => {
              try {
                const segs = [
                  ...(readBatches().active?.segs || []),
                  ...(readBatches().standby?.segs || []),
                ].filter(Boolean).map((x) => String(x).toLowerCase());
                const own = String(segOfPort(port) || '').toLowerCase();
                const out = own ? segs.filter((sg) => sg !== own) : segs;
                return out;
              } catch { return []; }
            })(),
          })
            .then((r) => {
              // 一次不行就冷却 10 分钟再试，别把同一个端口做成无限循环。
              if (!r || !r.ok) redrawCooldown.set(`${port}`, Date.now() + 10 * 60 * 1000);
            })
            .catch(() => { redrawCooldown.set(`${port}`, Date.now() + 10 * 60 * 1000); })
            .finally(() => { redrawInFlight.delete(port); });
          // 重抽期间这条的状态由重抽自己回写，这里先跳过避免覆盖。
          return;
        }
        if (!keepQuota) {
          // 两个都要写：
          //  · exit-state 给双缓冲挑「备好那批」用；
          //  · probeCache（.bridge-probe.json）才是**面板**读的那一份 ——
          //    原来只写 exit-state，面板照样显示「还没测」，白探。
          try {
            markExitState(port, { kind, ms: (res && res.ms) || 0, resetInMs: (res && res.resetInMs) || 0 });
          } catch { /* ignore */ }
          try {
            const cache = readProbeCache();
            cache[proxy] = {
              ok: kind === 'usable',
              kind,
              ms: (res && res.ms) || 0,
              at: Date.now(),
              resetInMs: (res && res.resetInMs) || 0,
              detail: String((res && (res.detail || res.error)) || '').slice(0, 80),
            };
            probeCache = cache;
            writeProbeCache();
          } catch { /* ignore */ }
        }
      }));
    }
  } finally {
    exitProbeRunning = false;
  }
}

function scheduleAutoSweep() {
  if (autoSweepRunning) return false;
  if (Date.now() < autoSweepPauseUntil) return false;
  setTimeout(() => { autoSweepPage().catch(() => {}); }, 60);
  return true;
}


/**
 * 出口的显示名（模块级，startProxyMatrix 和 panelModel 共用）。
 * 本机 WARP 通道显示 IPv6 /64（额度桶），公共代理显示脱敏地址。
 * —— 原来这份逻辑是 panelModel 的局部函数，startProxyMatrix 调不到，
 * 报「exitLabelOf is not defined」，整个②段矩阵测试因此崩掉。
 */
function exitLabelOf(p) {
  const isLocal = /^socks5:\/\/127\.0\.0\.1:\d+$/i.test(String(p || ''));
  if (isLocal) {
    const info = Array.isArray(exitIps) ? exitIps.find((x) => x && x.proxy === p) : null;
    if (info && info.seg64) return info.seg64;
    const pn = String(p).split(':').pop();
    return `本机通道 :${pn}`;
  }
  return redactProxyText(p) || '（直连）';
}

function allExitProbeTargets() {
  const seen = new Set();
  const out = [];
  const add = (raw) => {
    const p = String(raw || '').trim();
    if (!p || seen.has(p)) return;
    seen.add(p);
    out.push(p);
  };
  try {
    for (const r of (warpStatus().running || [])) if (r && r.proxy) add(r.proxy);
  } catch { /* ignore */ }
  try { for (const p of readBridgeProxies()) add(p); } catch { /* ignore */ }
  return out;
}

const EXIT_LAST_PROBE_PATH = path.join(PLUGIN_DIR, '.exit-model-probe.json');
function readExitLastProbe() {
  try {
    const d = JSON.parse(fs.readFileSync(EXIT_LAST_PROBE_PATH, 'utf8'));
    return d && d.at ? d : null;
  } catch { return null; }
}
let exitLastProbe = readExitLastProbe();

/**
 * EXIT_MODEL_PROBE_1TO1_V1：与账号池 probeOcAccountsAll 1:1 对照，
 * 只是「额度来源」从账号 Key 换成出口 IP。
 * 用当前站点模型串行测每条出口一次，进度/汇总/行状态全部照账号池口径。
 */
async function probeExitPoolAll(limit = 0) {
  if (exitModelProbe.running) return null;
  const site = readBridgeSite();
  if (!site) return null;
  const targets = allExitProbeTargets();
  if (!targets.length) return null;
  const model = String(site.model || '').trim() || DEFAULT_BRIDGE_MODELS[0];
  const n = Number(limit) > 0 ? Math.min(Number(limit), targets.length) : targets.length;
  const started = Date.now();
  exitModelProbe.running = true;
  exitModelProbe.done = 0;
  exitModelProbe.total = n;
  exitModelProbe.proxies = targets.length;
  exitModelProbe.models = 1;
  exitModelProbe.startedAt = started;
  exitModelProbe.what = '';
  const results = [];
  try {
    for (let i = 0; i < n; i += 1) {
      if (i) await new Promise((r) => setTimeout(r, 700));
      const proxy = targets[i];
      const lab = exitLabelOf(proxy);
      exitModelProbe.what = lab;
      const t0 = Date.now();
      const raw = await probeProxy(proxy, {
        model,
        baseUrl: site.baseUrl,
        apiKey: site.apiKey,
        timeoutMs: 12000,
      }).catch(() => ({ ok: false, kind: 'network', ms: Date.now() - t0 }));
      const kind = raw.ok ? 'usable' : (raw.kind === 'model' ? 'unavailable' : (raw.kind || 'unknown'));
      const rec = {
        ok: kind === 'usable',
        kind,
        ms: raw.ms || (Date.now() - t0),
        at: Date.now(),
        resetInMs: raw.resetInMs || 0,
        detail: String(raw.detail || '').slice(0, 80),
        model,
      };
      const cache = readProbeCache();
      cache[proxy] = rec;
      probeCache = cache;
      writeProbeCache();
      results.push({ proxy, kind });
      exitModelProbe.done = results.length;
    }
  } finally {
    exitModelProbe.running = false;
    exitModelProbe.what = '';
  }
  const stat = {
    at: Date.now(),
    total: results.length,
    usable: results.filter((r) => r.kind === 'usable').length,
    quota: results.filter((r) => r.kind === 'quota').length,
    network: results.filter((r) => r.kind === 'network').length,
    unavailable: results.filter((r) => r.kind === 'unavailable').length,
    ms: Date.now() - started,
    model,
  };
  exitLastProbe = stat;
  try { fs.writeFileSync(EXIT_LAST_PROBE_PATH, JSON.stringify(stat, null, 1), 'utf8'); } catch { /* ignore */ }
  return stat;
}

/**
 * 自动清理一屏（m09098 用户要求）：探活 → 删连不上的 → 剩下的各测全部 10 个模型 →
 * 一个模型都出不了字的也删。全程不需要人点，翻批 / 开面板时自动跑。
 *
 * 删除口径（两条，都是用户原话）：
 *   ① 连不上：隧道 / TLS 握手就失败 → 直接删；
 *   ② 连上了但模型全不能用：10 个模型测完 ok=0 → 也删。
 * 只测了这一屏（PROXY_PAGE_SIZE 个），测完把结果写进 .bridge-matrix.json，
 * 面板上的「模型状态」页就有现成的逐模型状态给人看。
 */
async function sweepOneBand(batch) {
  const stat = { at: Date.now(), checked: 0, dead: 0, modelDead: 0, usable: 0, remain: 0, error: '', band: batch.length };
  if (!batch.length) { stat.remain = readBridgeProxies().length; return stat; }

  // —— 第一步：真发一次极小请求探活（REAL_PROBE_V1 / m11084）——
  // 以前探的是首页 GET，永远 200，跟能不能聊天无关；现在按返回码分五类：
  //   usable  → 200，能用
  //   quota   → 429，今日额度用完（不是这条出口的错，绝不能删）
  //   model   → 400/403/404/410，线路通但模型不给这个身份用（也不该删出口）
  //   network → 连不上 / 超时，这才是真该删的
  const cache = readProbeCache();
  const dead = [];
  let cursor = 0;
  // RUNTIME_PARAMS_V1：探活并发可调（默认 10 路）。
  const probeWorkers = Array.from({ length: Math.max(1, Math.min(batch.length, readRuntime().probeConcurrency)) }, async () => {
    while (cursor < batch.length) {
      const item = batch[cursor++];
      const res = await probeProxy(item, { timeoutMs: readRuntime().probeTimeoutMs });
      const kind = String(res.kind || (res.ok ? 'usable' : 'unknown'));
      cache[item] = {
        ok: kind === 'usable',
        kind,
        ms: res.ms || 0,
        at: Date.now(),
        resetInMs: res.resetInMs || 0,
        detail: String(res.detail || res.error || '').slice(0, 80),
      };
      if (kind === 'network') dead.push(item);
      else if (kind === 'quota') stat.quotaCount = (stat.quotaCount || 0) + 1;
      stat.checked += 1;
    }
  });
  await Promise.all(probeWorkers);
  probeCache = cache;
  writeProbeCache();

  // —— 第二步：连上的那些，各测全部模型 ——
  // 单条出口 10 个模型并发、约 3 秒；这里再同时推 3 条出口。
  //
  // 关键：「模型全不能用」有两种完全不同的原因，必须分开，否则会删错。
  //   ① 这条出口本身有问题（隧道不稳、被墙、被限流）→ 真该删。
  //   ② 本机出口 IP 的免费额度用完了 → 所有模型都回 quota，**每条出口都这样**，
  //      这是全局状态，代理本身没毛病。这时删了就是白白扔掉用户的代理。
  // 判定规则：一整条出口 10 个模型里，非网络类失败（quota/blocked/unavailable）占多数
  // 就当作「全局/上游状态」，标记跳过、不进删除名单。
  const site = readBridgeSite();
  const models = DEFAULT_BRIDGE_MODELS;
  const aliveList = batch.filter((p) => cache[p] && cache[p].ok);
  const modelDead = [];
  if (site && aliveList.length) {
    const queue = [...aliveList];
    const proxyWorkers = Array.from({ length: Math.max(1, Math.min(aliveList.length, 3)) }, async () => {
      for (;;) {
        const proxy = queue.shift();
        if (!proxy) return;
        const r = await probeOneProxyMatrix(proxy, models, 0);
        const rows = (r && r.rows) || [];
        const okN = rows.filter((x) => x.ok).length;
        if (okN > 0) { stat.usable += 1; continue; }
        const quotaN = rows.filter((x) => !x.ok && x.kind === 'quota').length;
        const gateN = rows.filter((x) => !x.ok && (x.kind === 'blocked' || x.kind === 'unavailable')).length;
        if (rows.length && quotaN + gateN >= Math.ceil(rows.length * 0.6)) {
          // 大概率是全局额度/上游状态，不是这条出口的错 → 不删，只记一笔
          stat.globalSkip = (stat.globalSkip || 0) + 1;
          continue;
        }
        modelDead.push(proxy);
      }
    });
    await Promise.all(proxyWorkers);
  }

  // —— 第三步：删掉两类不要的，留下的保留 ——
  // 但先自检（实测踩过：整批全判死其实是我这台机器的网络断了，
  // 照删就会把用户上万条代理一次性删空）。整批都不通时，用直连再探一次：
  // 直连也不通 = 本机没网，这一轮谁都不删。
  if (batch.length && dead.length === batch.length) {
    // NO_DIRECT_V1（m10386）：桥接没有本机直连出口，这里改用「本地网络自检」——
    // 拿 DNS 解析上游域名，解析不了就当本机没网，这一轮一条都不删。
    const netOk = await new Promise((done) => {
      dns.lookup('opencode.ai', (err) => done(!err));
    });
    if (!netOk) {
      stat.error = '整批都不通，域名也解析不了，像是本机没网，这次一条都没删';
      stat.remain = readBridgeProxies().length;
      stat.usable = countUsableProxies();
      return stat;
    }
  }
  const doomed = new Set([...dead, ...modelDead]);
  const list = readBridgeProxies();
  const keep = [];
  for (const p of list) {
    if (doomed.has(p)) { delete cache[p]; continue; }
    keep.push(p);
  }
  // 兜底下限（实测踩过：池子被一次删空，面板上只剩「还没配代理」）。
  // 只在「整轮筛下来一个好用的都没找到」时才启用：这时候全删基本是上游/本机出问题，
  // 不是这些出口真废了，留 SWEEP_SAFE_MIN 条给用户兜着。
  // 反过来，只要筛出了能用的，该删就删——那是用户要的效果。
  let floorHit = false;
  if (stat.usable === 0 && countUsableProxies() === 0) {
    const allowedDeletes = Math.max(0, list.length - SWEEP_SAFE_MIN());
    if (doomed.size > allowedDeletes) {
      floorHit = true;
      const drop = [...doomed].slice(allowedDeletes);
      for (const p of drop) { doomed.delete(p); keep.push(p); }
    }
  }
  if (doomed.size) {
    writeBridgeProxies(keep);
    // 被删的那条如果正好是钉住的，一并清掉，否则 bridgeSend 会一直用一个不存在的出口。
    const pinned = readPinnedProxy();
    if (pinned && doomed.has(pinned)) writePinnedProxy('');
  }
  probeCache = cache;
  writeProbeCache();

  if (floorHit) autoSweepPauseUntil = Date.now() + 10 * 60 * 1000;
  stat.floorHit = floorHit;
  // 报「真删掉的」而不是「判死的」——触到下限时有些判死的被留下了，
  // 数字要对得上用户看到的池子变化。
  stat.dead = dead.filter((p) => doomed.has(p)).length;
  stat.modelDead = modelDead.filter((p) => doomed.has(p)).length;
  stat.remain = keep.length;
  stat.kept = batch.length - doomed.size;
  stat.globalSkip = stat.globalSkip || 0;
  return stat;
}

/**
 * 数一下池里现在有多少条「至少有一个模型真能出字」的出口。
 * 这是「保留 10 个可用」这个目标的计量口径（m09146）。
 */
function countUsableProxies() {
  const mx = readMatrixCache() || {};
  const models = DEFAULT_BRIDGE_MODELS;
  const now = Date.now();
  const FRESH = 30 * 60 * 1000;
  let n = 0;
  for (const p of readBridgeProxies()) {
    if (models.some((m) => {
      const c = mx[`${p}\n${m}`];
      return !!c && c.ok && c.at && (now - c.at) < FRESH;
    })) n += 1;
  }
  return n;
}

// —— 本机直连自检（DIRECT_DIAG_V1，m10500）——
// 桥接本身不再走本机出口（NO_DIRECT_V1），但「本机 IP 到底能不能直连上游」
// 仍然是最有价值的诊断：它一个变量就能区分「代理池全死」和「网关/额度出问题」。
// 所以保留成面板上的一个只读诊断项，用户点一下才测，不参与发送路径。
let lastDirectCheck = null;   // { at, ok, kind, ms, model, detail }
let directCheckRunning = false;

async function checkDirectEgress() {
  if (directCheckRunning) return null;
  directCheckRunning = true;
  const started = Date.now();
  try {
    const site = readSites().find((x) => String(x.kind || '').toLowerCase() === 'bridge') || {};
    const model = String(site.model || '').trim() || DEFAULT_BRIDGE_MODELS[0];
    // proxy 传 null = 不走任何代理，直接用本机 IP 打上游。
    const r = await probeProxyModel(site, null, model, { timeoutMs: 15000 });
    lastDirectCheck = {
      at: Date.now(), ok: !!r.ok, kind: r.kind || '', ms: r.ms || (Date.now() - started),
      model, detail: r.detail || '',
    };
  } catch (err) {
    lastDirectCheck = {
      at: Date.now(), ok: false, kind: 'error', ms: Date.now() - started,
      model: '', detail: String((err && err.message) || err).slice(0, 120),
    };
  } finally {
    directCheckRunning = false;
  }
  return lastDirectCheck;
}

function directCheckText() {
  if (directCheckRunning) return { text: '正在用本机 IP 试一次…', short: '测试中', tone: 'muted' };
  if (!lastDirectCheck) return { text: '点这一行：用本机 IP 直连上游试一句，判断是出口 IP 池的问题还是额度问题', short: '未测', tone: 'muted' };
  const d = lastDirectCheck;
  const when = new Date(d.at).toLocaleTimeString('zh-CN', { hour12: false });
  const kindText = {
    ok: '能出字',
    quota: '不能用',
    blocked: '免费档被限制',
    unavailable: '模型下线',
    network: '网络不通',
    unknown: '未知',
    error: '出错',
  }[d.kind] || d.kind || '未知';
  const short = d.ok ? '能用' : kindText;
  const tail = d.detail ? ` · ${String(d.detail).replace(/^Bridge [^：]*：/, '').slice(0, 60)}` : '';
  return {
    text: `${when} 本机 IP ${kindText} · ${d.ms}ms · 模型 ${short_model(d.model)}${tail}`,
    short,
    tone: d.ok ? 'good' : (d.kind === 'quota' ? 'warn' : 'bad'),
  };
}

/**
 * WARP 出口池（WARP_EGRESS_V2）—— 面板里「换出口」那几行。
 *
 * 为什么要它：opencode 免费额度按出口 IP 分桶，本机只有一个 IP，用完就没了。
 * 本机 UDP 到 WARP 的 2408 全被墙，所以走不了 WireGuard；改用 usque 的
 * MASQUE over HTTP/2（TCP 443），每起一条就多一个 socks5://127.0.0.1:<port>，
 * 出口变成 Cloudflare 自己的 IP（实测 104.28.x.x），额度池跟着换。
 */
let lastWarpRun = null;
let warpRunning = false;
let warpAction = '';
// BG_SETUP_V1（m15338）：一键配置要下组件（~4 秒）+ 注册账号（~5 秒）
// + 起通道探 /64 + 真发验证，干净机器实测 23 秒、运气差能到 60 秒以上。
// 而 App 的 pending 硬上限是 60 秒（kit/lib/bridge/limits.js 的 pendingMaxMs），
// 超了就变成 {"t":"void","reason":"timeout"} —— 活其实干完了，用户却只看到「超时」。
// 所以这条动作不再用 pending：立刻回一句 toast，剩下的在后台跑，
// 进度靠面板每 5 秒的 data 刷新显示。
let warpProgress = '';
// FAST_TICK_V1：一键配置期间复用上一次的安装检查结果，避免 6~12 秒的探测把进度冻住。
let lastSetupCheck = null;
// SETUP_OFF_THREAD_V1：慢检查是否正在后台跑（避免每 5 秒叠一个新任务）。
let setupCheckRunning = false;
let lastSetupCheckAt = 0;
// RELAY_STATION_V1：网关模型列表缓存（后台拉，面板每 60 秒自己续一次）。
let relayModelsCache = { at: 0, ok: false, models: [], error: '' };
let relayPingRunning = false;
let relayPendingDel = '';
const relayTestResults = Object.create(null);
// BATCH_SIZE_V1（m18980）：每批几条现在由「运行参数 → 每批几条通道」决定。
const WARP_EXITS = 10;

/**
 * 起出口（WARP_FARM_PANEL_V1，android.42）。
 *
 * 关键认知（实测）：额度挂在 **WARP 设备凭证** 上，不是挂出口 IP ——
 * 同一个 104.28.208.136 下 4/9 个新账号能用、5 个已用完，且状态稳定不翻转。
 * 所以这里不是「随便起几条」，而是「攒够 want 个真能出字的账号」：
 * 逐个起出口 → 真发一句话验证 → 能用的留下、用完的停掉记一笔 → 不够就注册。
 */
// WARP_START_BUDGET_V1：「起通道」这一行最多能占多久。
// 界面的 pending 窗口与 farm 的预算必须是同一个数字，否则一个 45 秒、一个 60 秒，
// 就又会出现「界面说超时了、底层还在跑」的错位。
function warpBudgetMs() {
  const rt = readRuntime();
  const ms = Number(rt.setupBudgetMs) || 45000;
  // BATCH_SIZE_V1（m18980）：每批 10 条时 45 秒根本不够 —— 一条隧道起来要 5~8 秒，
  // 两批并行也得排队、还得探 /64 和额度。按批量自动放大：25 秒底 + 每条 9 秒。
  //
  // BUDGET_HONEST_V1：这个预算要覆盖**两批**，还要留出运行期重抽的余量。
  // 原来只按单批算（25000 + perBatch*9000 = 每批 10 条时 115 秒），而实测
  // 「起通道 → 两批各 10 条 → 去重重抽 8 条 → 补批」整条链要 2 分钟以上，
  // 于是 pending 窗口（budget+8000）先到点，界面上报「没完成」，
  // 而隧道其实还在后台继续起 —— 用户随后就看到出口池又自己长出 IP。
  const perBatch = Math.max(1, Number(rt.batchSize) || 10);
  const twoBatches = perBatch * 2;          // 两批都要起
  const need = 25000 + twoBatches * 9000;   // 每批 10 条 → 205 秒
  // BUDGET_PHASE3_V1：30 秒不够 —— 实测 17:48 那轮阶段② 吃到 235 秒预算的尽头，
  // 阶段③ 第 3 轮刚开 5 秒就被 deadline 掐掉（「还有 1 条 quota」不是修不掉，是没时间修）。
  // 阶段① 现在 30~60 秒就凑满，给重抽留 120 秒更合适。
  const redrawRoom = 120000;                // 运行期/去重重抽要用的余量
  return Math.max(10000, Math.min(Math.max(ms, need) + redrawRoom, 420000));
}
function warpBudgetDeadline() {
  return Date.now() + warpBudgetMs();
}

/**
 * UNIFIED_FRESH_SETUP_V1：三个入口（起通道 / 一键配置 / 补一次账号）
 * 都必须先走这一句，保证「新一批 = 第 1 轮」。
 *
 * 之前只有「起通道」做了这件事，「一键配置」走 bootstrapWarp 完全绕开了，
 * 于是它起的隧道不登记进批次 → 补批循环每 15 秒再补一轮 → 隧道越堆越多
 * （实测 40 条，批次里只有 14 条），全部占着 /64 桶。
 * 后果就是：起通道慢、重抽永远「仍撞桶」、点某条出口测出来全是 network。
 *
 * 做三件事：
 *   · 停掉上一轮所有隧道（它们占的 /64 桶必须放出来）；
 *   · 账号游标归零（新一批从账号池第 1 个号开始）；
 *   · 清空批次登记（不登记就等于僵尸）。
 */
async function startFreshRound(why = '') {
  let oldN = 0;
  try { oldN = (warpStatus().running || []).length; } catch { /* ignore */ }
  if (oldN) {
    try { await stopAllWarpExits(); } catch { /* 停不干净也让后面的重建覆盖 */ }
  }
  // 起新一批时把上一轮的 WireGuard 出口也收掉，避免旧静态出口混进池子。
  try { stopWarpWgExits(); } catch { /* ignore */ }
  try { writeAccountCursor(0, readAccountCycle()); } catch { /* ignore */ }
  try { markBatch('active', []); markBatch('standby', []); } catch { /* ignore */ }
  blog(`${why || '起通道'}：第 1 轮开始，先停掉上一轮的 ${oldN} 条隧道（不参与本轮去重）`);
  return oldN;
}

// FUSED_WARP_V1：起通道只留一个按钮 —— 先按原方案走 MASQUE（usque，TCP 443），
// 建不起来（被网络拦、开着全局 VPN 等）就自动改走 WireGuard（UDP 2408）。
// 两边都失败才报错，并且把两边的失败原因都带上。
// WG_MODEL_PROBE_V1：WireGuard 出口的验收口径跟 MASQUE 一致 —— 用模型真出一句
// 字才算能用。只探端口 / 204 只能证明隧道建起来了，不能证明这条出口 IP 的额度桶
// 还能出字；探不出来的当场剔掉，别把死出口塞进池子。
async function verifyModelTextProxies(proxies, timeoutMs = 12000, concurrency = 8) {
  const list = Array.isArray(proxies) ? proxies.slice() : [];
  const out = new Array(list.length);
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const i = cursor;
      cursor += 1;
      if (i >= list.length) return;
      const proxy = list[i];
      let r = null;
      try { r = await probeProxyText(proxy, { timeoutMs, requireText: true }); } catch { r = null; }
      out[i] = {
        proxy,
        ok: !!(r && r.ok && r.kind === 'usable'),
        text: !!(r && r.detail === '出字了'),
        kind: (r && r.kind) || 'unknown',
        detail: String((r && r.detail) || '').slice(0, 120),
        ms: Number((r && r.ms) || 0),
      };
    }
  };
  const lanes = Math.max(1, Math.min(concurrency, list.length || 1));
  await Promise.all(Array.from({ length: lanes }, worker));
  return out.filter(Boolean);
}

// WG_MODEL_PROBE_V1：WireGuard 出口的验收口径跟 MASQUE 一致 —— 用模型真出一句
// 字才算能用。只探端口 / 204 只能证明隧道建起来了，不能证明这条出口 IP 的额度桶
// 还能出字；探不出来的当场剔掉，别把死出口塞进池子。
async function verifyWarpWgModelText(exits) {
  const proxies = (exits || []).map((e) => `socks5://127.0.0.1:${Number(e.port)}`);
  // NO_MODEL_QUOTA_BURN_V1：WireGuard 出口也只验连通；额度留给真实请求。
  const rows = await Promise.all(proxies.map(async (proxy) => {
    const r = await probeTunnelLive(proxy, { timeoutMs: 15000 });
    return {
      proxy,
      ok: !!(r && r.ok),
      text: false,
      kind: (r && r.kind) || 'network',
      detail: String((r && r.detail) || '').slice(0, 120),
      ms: Number((r && r.ms) || 0),
    };
  }));
  return rows.filter((x) => x.ok);
}

async function warpFallbackWireGuard(why) {
  blog(`起通道：MASQUE 不通（${why}），自动改用 WireGuard`);
  let wg = null;
  try {
    const rt = readRuntime();
    wg = await ensureWarpWgExits({
      count: Math.max(1, Math.min(8, Number(rt.batchSize) || 8)),
      standby: Math.min(4, Math.max(1, Math.min(8, Number(rt.batchSize) || 8))),
      concurrency: 3,
      freshRound: true,
      deadlineAt: Date.now() + 120000,
    });
  } catch (e) {
    wg = { exits: [], started: 0, lastError: String((e && e.message) || e) };
  }
  if (wg && wg.exits.length) {
    // WG_MODEL_PROBE_V1：WireGuard 出口不能只看「端口通了」——要用模型真出一句
    // 字，才算这条出口 IP 的额度桶能用。探不出来的当场剔掉，别把死出口塞进池子。
    const good = await verifyWarpWgModelText(wg.exits);
    if (!good.length) {
      try { stopWarpWgExits(); } catch { /* ignore */ }
      const wgWhy2 = String((wg && wg.lastError) || '').slice(0, 40);
      const whyShort = String(why || '').slice(0, 40);
      const msg = `两种方式都不通：MASQUE 不通${whyShort ? `（${whyShort}）` : ''}；WireGuard 起了 ${wg.exits.length} 条但都连不上${wgWhy2 ? `（${wgWhy2}）` : ''}`;
      blog(`起通道：${msg}`);
      lastWarpRun = { at: Date.now(), ok: false, error: msg };
      return { toast: msg, refresh: true };
    }
    const goodProxies = good.map((x) => x.proxy);
    try {
      pruneWarpWgExits(goodProxies.map((p) => Number(String(p).split(':').pop())).filter(Boolean));
    } catch { /* ignore */ }
    try { mergeBridgeProxies(goodProxies); } catch { /* ignore */ }
    try { mergeWarpIntoPool(); } catch { /* ignore */ }
    try { startWarpWgCycle(120000, { count: 8, standby: 4 }); } catch { /* ignore */ }
    const coloTip = wg.colos && wg.colos.length ? `，机房 ${wg.colos.join('/')}` : '';
    const msg = `MASQUE 不通，已自动改用 WireGuard：${good.length}/${wg.exits.length} 条通道连通（未消耗模型额度）${coloTip}`;
    blog(`起通道：${msg}`);
    lastWarpRun = {
      at: Date.now(),
      ok: true,
      text: `WireGuard ${good.length} 条通道连通`,
      connectivity: { usable: good.length, total: wg.exits.length },
    };
    return { toast: msg, refresh: true };
  }
  const wgWhy = String((wg && wg.lastError) || '没起来').slice(0, 60);
  const msg = `两种方式都不通：MASQUE 不通（${String(why || '').slice(0, 40)}）；WireGuard ${wgWhy}`;
  blog(`起通道：${msg}`);
  lastWarpRun = { at: Date.now(), ok: false, error: msg };
  return { toast: msg, refresh: true };
}

const LOW_MEM_AVAILABLE_MB = 800;
const LOW_MEM_FREE_MB = 200;

function memInfoMb() {
  const out = { free: 0, available: 0 };
  try {
    const txt = fs.readFileSync('/proc/meminfo', 'utf8');
    for (const line of txt.split('\n')) {
      const m = /^(MemFree|MemAvailable):\s+(\d+)\s+kB/.exec(line);
      if (!m) continue;
      const mb = Math.floor(Number(m[2]) / 1024);
      if (m[1] === 'MemFree') out.free = mb;
      else out.available = mb;
    }
  } catch { /* ignore */ }
  return out;
}

async function runWarpExits(count, opts = {}) {
  const inner = !!(opts && opts.inner);
  if (!(Number(count) > 0)) {
    try { count = Number(readRuntime().batchSize) || WARP_EXITS; } catch { count = WARP_EXITS; }
  }
  if (warpRunning && !inner) return null;
  if (!inner) {
    warpRunning = true;
    warpAction = '攒能用出口';
  }
  try {
    // WSL_WARP_BIN_GUARD_V1：起通道不能假设 .warp/usque 已存在 —— WSL x64 端
    // 同步时剔除了压缩包里的 arm64 二进制，必须先确保本平台组件在位（没有就下载），
    // 否则 20 条隧道全部撞 NO_WARP_BIN，日志「攒到 0 条」。与「一键配置」同源。
    {
      const bin = await ensureWarpBin({ onLog: (e) => { if (e && e.kind) warpProgress = e.kind === 'download' ? '下载组件…' : String(e.text || e.kind); } });
      if (!bin.ok) {
        lastWarpRun = { at: Date.now(), ok: false, error: `组件下载失败：${(bin.errors || [])[0] || '未知'}` };
        return null;
      }
    }
    // EXITS_PER_ACCOUNT_V1：每个账号开几条隧道由运行参数决定（m14077）。
    const rtW = readRuntime();
    // DUAL_BATCH_V1（m18155）：「起通道」起的不是一批，是两批 ——
    // 用户原话：「起通道就是起了两批的通道，由于是双缓冲。当触发了换批机制，
    // 第一批通道失效，第三批通道开启」。
    // 所以这里一次备齐 A 批（在用）+ B 批（备好），两批各自打通并共用一个
    // /64 去重集合（BATCH_DEDUPE_V1），换批时 B 上台、再补第三批。
    // START_IS_FIRST_ROUND_V1：**「起通道」= 账号池轮数重置成第 1 批**。
    //
    // 用户口径：「每一次启通道意味着就是账号池轮数重置为第一批，也就不会有去重，
    // 因为它是第一批」。
    //
    // 原来起通道没有传 fromStart，游标接着上次的位置往下走；而且 dualBatchSetup
    // 会把**所有在跑隧道**的 /64 塞进 sharedSegs（RUNNING_SEGS_V1），连上一轮留下的
    // 那批也算成「已占用」。于是「全新起一批」变成了「接着上一轮回填」：
    // 先去重撞一轮、反复换账号重抽，慢还不说，本质上不是第 1 轮。
    //
    // 现在起通道显式走第 1 轮：
    //   · fromStart → 账号游标归零，从账号池第 1 个号开始；
    //   · freshRound → dualBatchSetup 不吸收在跑出口的 /64（第一批没有"上一批"
    //     要去重）；同时先停掉旧隧道，避免旧出口继续占桶又占端口。
    // 续批（换批补第三批）仍然走原来的 skipSegs 去重路径，不受影响。
    await startFreshRound('起通道');
    if (!inner) {
      const mem = memInfoMb();
      const rssMb = Math.round(process.memoryUsage().rss / 1048576);
      blog(`起通道前内存：可用 ${mem.available}MB / 空闲 ${mem.free}MB / 引擎 ${rssMb}MB`);
      if ((mem.available > 0 && mem.available < LOW_MEM_AVAILABLE_MB) || (mem.free > 0 && mem.free < LOW_MEM_FREE_MB)) {
        throw Object.assign(new Error(`可用内存不足（可用 ${mem.available}MB / 空闲 ${mem.free}MB），先关掉其他后台应用或重启 DSH 再起通道`), { code: 'LOW_MEMORY' });
      }
    }
    const dual = await dualBatchSetup({
      perBatch: count,
      fromStart: true,
      freshRound: true,
      // LOCK_AT_END_V1：只有「起通道」才在终点上锁（终态）。
      // 补批/换批补第三批不传，它们只补缺、不重写锁。
      lockAtEnd: true,
      // 两批共用同一个绝对截止时刻 —— 与界面的 pending 窗口同源，不再各说各话。
      deadlineAt: warpBudgetDeadline(),
      // NO_MODEL_QUOTA_BURN_V1：启动验收只验隧道连通，绝不调用模型。
      // 免费额度按出口 IP 的 /64 分桶，验一次就吃掉用户真正要用的那一份。
      probeExit: (proxy) => probeTunnelLive(proxy, { timeoutMs: 12000 }),
      // LIVE_POOL_V1：每条隧道探活完成的瞬间就入池，不用等 20 条全抽完。
      // 用户要「点起通道那一刻起，出口池实时冒出出口 IP，无论连上没连上」。
      // 原来 mergeWarpIntoPool() 在 dualBatchSetup 整个返回后才执行，中间几十秒
      // 隧道已经一条条起来，池子却一个字不写 —— 用户看到的就是「出口池空着」。
      // 现在每次探测出结论（usable/quota/network）都立刻把这条 merge 进池子，
      // 面板出口池跟着实时 +1。mergeWarpIntoPool 是幂等的（去重），可安全多次调。
      // LIVE_POOL_V1：每条隧道探活完成的瞬间就入池，不用等 20 条全抽完。
      // WARP_PROGRESS_LIVE_V1：同时更新 warpProgress，让「运行参数顶部状态」
      // 和「起通道按钮」在起通道期间逐条实时变化，而不是干等一个「正在攒能用出口」。
      onLog: (e) => {
        if (!e) return;
        if ((e.kind === 'usable' || e.kind === 'quota' || e.kind === 'network') && e.proxy) {
          try { mergeWarpIntoPool(); } catch { /* ignore */ }
        }
        // 进度文字：把当前在跑条数实时推进去，用户能看到「正在攒能用出口 · 3 条在跑」。
        try {
          const live = warpStatus().running.length;
          if (e.kind === 'usable') {
            const got = ((lastWarpRun && lastWarpRun.got) || 0) + 1;
            lastWarpRun = { at: Date.now(), started: [], got, progress: `第 ${got} 个能用` };
            warpProgress = `第 ${got} 个能用 · ${live} 条在跑`;
          } else if (e.kind === 'redraw' || e.kind === 'seg-dup') {
            warpProgress = `重抽换桶（第 ${e.attempt || 1} 次）· ${live} 条在跑`;
          } else if (e.kind === 'quota') {
            warpProgress = `这条额度用完 · ${live} 条在跑`;
          } else if (e.kind === 'network') {
            warpProgress = `这条连不上 · ${live} 条在跑`;
          }
        } catch { /* ignore */ }
      },
    });
    const proxies = [...dual.active, ...dual.standby];
    // NO_MODEL_QUOTA_BURN_V1：起完通道只验隧道连通，不再用真模型请求“验字”。
    // 免费额度按出口 IP 的 /64 分桶，启动时验一次就吃掉用户真正要用的那一份；
    // 实测 10:31 验字 10/10，10:32 用户请求 10 条全 FREE_USAGE_LIMIT。
    const verified = await Promise.all(proxies.map(async (proxy) => {
      const r = await probeTunnelLive(proxy, { timeoutMs: 12000 });
      return {
        proxy,
        ok: !!(r && r.ok),
        text: false,
        kind: (r && r.kind) || 'network',
        detail: String((r && r.detail) || '').slice(0, 120),
        ms: Number((r && r.ms) || 0),
      };
    }));
    const goodSet = new Set(verified.filter((x) => x.ok).map((x) => x.proxy));
    const goodProxies = proxies.filter((proxy) => goodSet.has(proxy));
    const badProxies = proxies.filter((proxy) => !goodSet.has(proxy));
    const beforeBatches = (() => { try { return readBatches(); } catch { return null; } })();
    for (const row of verified) {
      if (!row.ok) {
        blog(`通道连不上：${row.proxy}（${row.kind}${row.detail ? ` · ${row.detail}` : ''}）`.slice(0, 200));
      }
    }
    for (const proxy of badProxies) {
      const port = Number(String(proxy).split(':').pop());
      if (port) { try { await stopWarpExit(port); } catch { /* ignore */ } }
    }
    const goodPorts = new Set(goodProxies.map((p) => Number(String(p).split(':').pop())).filter(Boolean));
    if (beforeBatches) {
      for (const slot of ['active', 'standby']) {
        const rec = beforeBatches[slot];
        if (!rec) continue;
        const keepPorts = (rec.ports || []).map(Number).filter((p) => goodPorts.has(p));
        if (!keepPorts.length) {
          try { markBatch(slot, []); } catch { /* ignore */ }
          continue;
        }
        const segMap = {};
        const segs = [];
        for (const p of keepPorts) {
          const sg = String((rec.segMap && rec.segMap[String(p)]) || '').toLowerCase();
          if (sg) { segMap[String(p)] = sg; segs.push(sg); }
        }
        try { markBatch(slot, keepPorts, { segs, segMap, accounts: rec.accounts || [] }); } catch { /* ignore */ }
      }
    }
    if (badProxies.length) {
      try {
        const cur = readBridgeProxies();
        const keep = cur.filter((p) => !badProxies.includes(p));
        if (keep.length !== cur.length) writeBridgeProxies(keep);
      } catch { /* ignore */ }
    }
    lastWarpRun = {
      at: Date.now(),
      started: goodProxies.map((proxy) => ({ proxy, ready: true, port: Number(String(proxy).split(':').pop()) })),
      farm: {
        got: goodProxies.length,
        active: dual.active.filter((p) => goodSet.has(p)),
        standby: dual.standby.filter((p) => goodSet.has(p)),
      },
      connectivity: { usable: goodProxies.length, total: proxies.length },
    };
    if (!goodProxies.length) {
      const whyTxt = `抽到 ${proxies.length} 条通道，连通 0/${proxies.length} 条`;
      blog(`起通道：${whyTxt}，本轮不成立`);
      lastWarpRun.error = `${whyTxt}，全部停掉`;
      return null;
    }
    blog(`起通道：通道连通 ${goodProxies.length}/${proxies.length} 条（未消耗模型额度）`);
    lastWarpRun.ok = true;
    lastWarpRun.text = `${goodProxies.length} 条通道连通`;
    return lastWarpRun.started;
  } catch (err) {
    // 错误文案要能带完「先关掉 VPN 再试」这类关键提示，别截在 80 字。
    lastWarpRun = { at: Date.now(), started: [], code: (err && err.code) || '', error: String((err && err.message) || err).slice(0, 200) };
    return null;
  } finally {
    if (!inner) {
      warpRunning = false;
      warpAction = '';
      warpProgress = '';
    }
  }
}

async function startChannelFlow(opts = {}) {
  const inner = !!(opts && opts.inner);
  if (!inner && warpRunning) return { toast: `「${warpAction}」还在跑，稍等` };
  const fallback = async (why) => {
    if (!inner) {
      warpRunning = true;
      warpAction = '改用 WireGuard';
      warpProgress = '';
    }
    try {
      return await warpFallbackWireGuard(why);
    } finally {
      if (!inner) {
        warpRunning = false;
        warpAction = '';
        warpProgress = '';
      }
    }
  };
  if (opts && opts.preError) {
    const why = String(opts.preError).slice(0, 80);
    lastWarpRun = { at: Date.now(), ok: false, error: why };
    const r = await fallback(why);
    return r || { toast: `起通道失败：${why}`, refresh: true };
  }
  const list = await runWarpExits(undefined, { inner });
  if (!list) {
    if (lastWarpRun && lastWarpRun.code === 'LOW_MEMORY') {
      return { toast: String(lastWarpRun.error || '可用内存不足，先关掉后台应用再试'), refresh: true };
    }
    let why = '';
    if (lastWarpRun && lastWarpRun.error && Date.now() - (Number(lastWarpRun.at) || 0) < 8000) why = String(lastWarpRun.error).slice(0, 80);
    if (!why) return { toast: warpRunning ? '正在起通道，稍等' : '起通道失败', refresh: true };
    const r = await fallback(why);
    return r || { toast: `起通道失败：${why}`, refresh: true };
  }
  const ok = list.filter((x) => x && x.ready);
  for (const x of list) {
    if (x && !x.ready && x.port) { try { await stopWarpExit(x.port); } catch { /* ignore */ } }
  }
  if (!ok.length) {
    const why = (lastWarpRun && lastWarpRun.error) ? String(lastWarpRun.error).slice(0, 80) : '全部隧道都没起来';
    const r = await fallback(why);
    return r || { toast: `起通道失败：${why}`, refresh: true };
  }
  try { mergeWarpIntoPool(); } catch { /* ignore */ }
  let locked = false;
  try {
    const lk = readRedrawLock();
    if (lk && lk.locked && Array.isArray(lk.ports) && lk.ports.length) {
      const want = Math.max(1, Number(readRuntime().batchSize) || 10) * 2;
      locked = lk.ports.length >= want;
    }
  } catch { /* ignore */ }
  return locked ? { toast: '已达到锁平衡（已完成）', refresh: true } : { toast: '已开启通道', refresh: true };
}

/** 换一个新账号并重起出口（用户点「换个新账号」时调）。 */

/** EXIT_IP_CACHE_V1：出口 IP 探测结果缓存（每 30 秒刷一次，别每次都打 curl）。 */
let exitIps = [];
let exitIpsAt = 0;
let exitIpsRunning = false;
// EXIT_STATE_REFRESH_V1：刷新在跑出口额度状态的节流位（见 autoProbeTick ④）。
let exitProbeRunning = false;
let lastExitProbeAt = 0;
// POOL_SYNC_V1：池子与通道对齐的节流位。
let lastPoolSyncAt = 0;
// POOL_SYNC_DEAD_V1：连续读到「没有在跑通道」的计数（区分瞬时抖动与真停机）。
let poolEmptyStreak = false;
// RUNTIME_REDRAW_V1：运行期重抽的在飞/冷却标记（按端口），防止同一端口反复烧账号池。
const redrawInFlight = new Set();
const redrawCooldown = new Map();

function warpPanelText() {
  const st = warpStatus();
  if (warpRunning) {
    const step = warpProgress ? ` · ${warpProgress}` : '';
    return { text: `正在${warpAction || '处理'}${step}`, short: '进行中', tone: 'info' };
  }
  // FIRST_RUN_V1（m15338）：干净环境直接告诉他点哪儿，别只说「组件缺失」。
  if (!st.available) {
    const hint = firstRunHint();
    return { text: hint || '出口组件缺失（.warp/usque）', short: '点一键配置', tone: 'warn' };
  }
  const up = st.running.length;
  const s2 = st.accountStats || { total: 0, usable: 0, untested: 0, quota: 0, dead: 0 };
  // 出口在跑时只报「几条在跑 + 还能用的账号还剩几个」——这才是用户关心的余量。
  if (up) {
    // BUCKET_TEXT_V1（m14213）：出口数 ≠ 额度桶数。
    // 额度按隧道拿到的 IPv6 /64 计，同一个 /64 上的两条隧道共用一份额度。
    // 所以这里报的是「几个不同 /64」= 几个额度桶，才是用户真正能用的余量。
    // EXIT_IP_PRUNE_V1（m15338）：先只算「现在还在跑的端口」的 /64，
    // 否则会拼出「5 条通道 · 8 个额度桶」——桶不可能比通道多。
    // SEG_LIVE_BUCKET_V1：优先用进程内 segOfPort 的实时 /64（阶段③重抽刚换完桶时
    // exitIps 缓存可能还留着旧 /64，会短暂报「17 桶（3 撞）」，其实已经抽干净了）。
    const segs = st.running.map((x) => {
      const live = String(segOfPort(Number(x.port)) || '');
      if (live) return live;
      const hit = Array.isArray(exitIps) ? exitIps.find((e) => e && String(e.proxy) === String(x.proxy)) : null;
      return (hit && hit.seg64) ? String(hit.seg64) : '';
    }).filter(Boolean);
    const uniqSeg = [...new Set(segs)];
    const dupN = segs.length - uniqSeg.length;
    let bucket = '';
    if (uniqSeg.length) {
      bucket = ` · ${uniqSeg.length} 个额度桶`;
      if (dupN > 0) bucket += `（${dupN} 条撞了同一个 /64）`;
    }
    // BATCH_IP_TEXT_V1（m14655）：把这一批的出口 IP 直接列出来。
    // 用户要看到的不是「3 个出口」，而是「这三个出口分别是哪几段 /64」——
    // 因为额度是按 /64 算的，/64 才是他能拿去换额度的东西。
    const segList = uniqSeg.slice(0, 6).join(' ')+ (uniqSeg.length > 6 ? ` …+${uniqSeg.length - 6}` : '');
    // STANDBY_TEXT_V1（m14451）：双缓冲要看得出「在用几条 / 备用几条」。
    // DUAL_BATCH_TEXT_V1（m18155）：双缓冲是实实在在的两批，直接报 A/B 各几条。
    const es = exitStateStats();
    const ready = es.usable;
    const sb = standbyLast();
    const bx = readBatches();
    const aN = bx.active ? bx.active.ports.length : 0;
    const bN = bx.standby ? bx.standby.ports.length : 0;
    // BATCH_ROWS_V1（m19050）：提示文字先报「通道几条」，再把 A / B 两批各自的
    // 出口 IP 分行列出来。原来只有一句「A 批 2 条 / B 批 2 条」—— 条数对不上
    // 是哪几条 IP 在跑，而用户要看的正是这个。IP 还没探到时退回到端口，
    // 至少认得出是哪条隧道。
    const ipOfPort = (port) => {
      const px = `socks5://127.0.0.1:${port}`;
      const hit = Array.isArray(exitIps) ? exitIps.find((x) => x && String(x.proxy) === px) : null;
      return (hit && (hit.seg64 || hit.ip6 || hit.ip)) || `:${port}`;
    };
    // CROSS_BATCH_DUP_V1：跨批撞桶要**单独报**。
    // 原来 dupN 只按「exitIps 里所有在跑通道的 /64」去重，把 A、B 两批混在一起数，
    // 于是「A 批 10 条各自唯一、B 批 10 条各自唯一」时看不出问题 —— 而实际
    // A 用的 /64 里有几条又被 B 用了：两批共用一个额度桶，B 批「备好」是假的。
    // 这里按 b.segs（起批时登记的 /64）做 A∩B，并按批内去重分别统计。
    const segsOf = (b) => (Array.isArray(b && b.segs) ? b.segs.filter(Boolean).map((x) => String(x)) : []);
    const segA = segsOf(bx.active);
    const segB = segsOf(bx.standby);
    const setA = new Set(segA);
    const crossDup = segB.filter((sg) => setA.has(sg));
    const dupIn = (arr) => arr.length - new Set(arr).size;
    const batchLine = (name, b, note, segs) => {
      if (!b || !Array.isArray(b.ports) || !b.ports.length) return `${name}${note}还没备好`;
      const ips = b.ports.slice(0, 6).map((p) => ipOfPort(Number(p)));
      const more = b.ports.length > 6 ? ` …+${b.ports.length - 6}` : '';
      // 批内自我去重：同一个 /64 出现两次就是「白开了一条」，也要说。
      const dupSelf = segs.length ? dupIn(segs) : 0;
      const uniqSelf = segs.length ? new Set(segs).size : 0;
      const hint = segs.length
        ? `（唯一 ${uniqSelf}${dupSelf ? ` · 批内撞 ${dupSelf}` : ''}）`
        : '';
      return `${name}${note} ${b.ports.length} 条${hint}：${ips.join(' ')}${more}`;
    };
    const rows = aN || bN ? [
      batchLine('A 批', bx.active, '（在用）', segA),
      batchLine('B 批', bx.standby, '（备好）', segB),
    ] : [];
    // 撞桶结论单独一行，抽干净了要明确写「无撞桶」——用户要看到的就是这个。
    if (rows.length) {
      const dupA = dupIn(segA);
      const dupB = dupIn(segB);
      if (crossDup.length || dupA || dupB) {
        const parts = [];
        if (crossDup.length) parts.push(`跨批 ${crossDup.length} 个（${crossDup.slice(0, 3).join(' ')}${crossDup.length > 3 ? ' …' : ''}）`);
        if (dupA) parts.push(`A 批内 ${dupA}`);
        if (dupB) parts.push(`B 批内 ${dupB}`);
        rows.push(`撞桶：${parts.join(' · ')}　正在重抽换桶`);
      } else if (segA.length && segB.length) {
        rows.push('撞桶：无（两批共 ' + new Set([...segA, ...segB]).size + ' 个不同 /64）');
      }
    }
    let tail = '';
    // 两批都在时不必再说一遍条数（下面两行已经逐批列了）；没有批次登记时
    // 才退回原来那几种说法，免得只看到「通道 N 条」不知道 A/B 在哪。
    if (!rows.length) {
      if (ready >= up && up > 0) tail = ' · 全都在用';
      else if (ready > 0) tail = ` · 在用 ${up} 条 / 备好 ${ready} 条`;
      else if (sb && sb.at && Date.now() - sb.at < 10 * 60 * 1000) tail = ' · 备用的还没抽到';
    }
    // SETUP_DONE_TAIL_V1：一键配置刚跑完的 60 秒内，顺手报一句结果 ——
    // 否则用户点了之后只看到「N 条通道」的数字变了，不知道是成功还是碰巧。
    if (lastWarpRun && lastWarpRun.ok && lastWarpRun.at && Date.now() - lastWarpRun.at < 60000) {
      tail += ' · 刚配置完成';
    }
    // NO_MODEL_QUOTA_BURN_V1：顶部只报通道连通结果，不再报“模型出字”。
    if (lastWarpRun && lastWarpRun.connectivity && lastWarpRun.at && Date.now() - lastWarpRun.at < 60000) {
      const ct = lastWarpRun.connectivity;
      tail += ` · 通道连通 ${ct.usable}/${ct.total}`;
    }
    // 头部只放结论：几条通道 + 几个额度桶 + 账号余量；下面两行才是哪几条 IP。
    //
    // POOL_VS_TUNNEL_V1：**通道**（usque 隧道进程）和**出口 IP 池**（config.json
    // 的 proxies，桥接真正发请求用的列表）是两个独立的数，必须分开报。
    // 原来只报「通道 N 条」，用户清空出口池后看见这个数字没变，以为清空没生效 ——
    // 其实是隧道还在跑、池子确实空了。
    let poolN = 0;
    try { poolN = readBridgeProxies().length; } catch { poolN = 0; }
    const poolTxt = poolN ? `出口池 ${poolN} 条` : '出口池 0 条（清空了）';
    const head = `通道 ${up} 条${bucket} · ${poolTxt} · 账号池 ${s2.usable} 个还能用 / 共 ${s2.total} 个`;
    const body = rows.length ? rows.join('\n') : (segList ? `出口：${segList}` : '两批都还没备好');
    return {
      text: `${head}${tail}\n${body}`,
      short: uniqSeg.length ? `${uniqSeg.length} 桶` : `${up} 在跑`,
      tone: s2.usable > 0 || ready > 0 ? 'good' : 'warn',
    };
  }
  // FIRST_RUN_V1：组件有了但账号还是 0，也告诉他去点「一键配置」（不是点这一行 ——
  // 这一行只是「起通道」，没账号起不来）。
  if (!s2.total) return { text: firstRunHint() || '点上面「一键配置」：注册账号、起通道、试一句话', short: '点一键配置', tone: 'warn' };
  if (lastWarpRun && lastWarpRun.error) {
    return { text: `上次没成功：${lastWarpRun.error}`, short: '失败', tone: 'warn' };
  }
  if (lastWarpRun && lastWarpRun.ok && lastWarpRun.text) {
    return { text: `就绪（${lastWarpRun.text}），点这一行可以再起一批`, short: '就绪', tone: 'good' };
  }

  // 没在跑但账号池有货：直接说清还剩几个能用，省得用户瞎点。
  // POOL_VS_TUNNEL_V1：这里也带上出口池条数 —— 隧道停了不代表池子空，
  // 两者不同步时用户一眼就能看出差在哪。
  let poolN0 = 0;
  try { poolN0 = readBridgeProxies().length; } catch { poolN0 = 0; }
  const poolTip = poolN0 ? ` · 出口池还有 ${poolN0} 条` : ' · 出口池是空的';
  if (s2.usable) {
    return { text: `账号池有 ${s2.usable} 个还能用（共 ${s2.total} 个）${poolTip}，点这一行开出来`, short: '可启动', tone: 'info' };
  }
  return { text: `账号池 ${s2.total} 个，能用的 0 个${poolTip} —— 点这一行继续攒`, short: '需补货', tone: 'warn' };
}

/**
 * AUTO_REG_V1（m13260）：账号自动补充那一行的文案。
 * 只报两件事：多久补一次、下次还有多久。
 */
function autoRegText() {
  const cfg = readAutoReg();
  const st = warpStatus();
  const s2 = st.accountStats || { total: 0, usable: 0 };
  if (cfg.enabled === false) {
    return { text: '已关闭自动注册（点这一行可以打开）', short: '已关闭', tone: 'muted' };
  }
  if (!cfg.everyMinutes) {
    return { text: '关着 —— 点这一行选个间隔，之后自己攒账号', short: '未开启', tone: 'muted' };
  }
  const left = autoRegCountdown();
  const mins = Math.ceil(left / 60000);
  if (autoRegRunning()) return { text: `正在补账号…（现有 ${s2.usable}/${s2.total}）`, short: '补货中', tone: 'info' };
  const tail = cfg.lastResult ? ` · 上次：${cfg.lastResult}` : '';
  return {
    text: `每 ${cfg.everyMinutes} 分钟注册 ${cfg.count} 个账号 · ${left > 0 ? `${mins} 分钟后` : '马上'} · 账号池 ${s2.usable}/${s2.total} 可用${tail}`,
    short: left > 0 ? `${mins}分后` : '即将',
    tone: s2.usable > 0 ? 'good' : 'warn',
  };
}

/** 把在跑的出口并进代理池（用户点「加入代理池」时调）。 */
function mergeWarpIntoPool() {
  const st = warpStatus();
  // STATIC_OUT_OF_POOL_V1：static-exits.json 里的 VPN Gate / ssh -D 出口
  // 只用于「备用出口 ip」，不再混进出口 IP 池。它们不是 A/B 批的 WARP 出口，
  // 每次心跳被 merge 回来会把池子从 10 条又顶成 12 条。
  const incoming = st.running.filter((r) => !r.static).map((r) => r.proxy);
  if (!incoming.length) return 0;
  const before = readBridgeProxies().length;
  mergeBridgeProxies(incoming);
  writeRecentProxies(incoming);
  return readBridgeProxies().length - before;
}

function short_model(m) {
  return String(m || '').replace(/-free$/, '').replace(/^opencode\//, '');
}

/**
 * 自动清理（m09098 + m09146 用户要求）：
 * 一屏一屏往下筛，**删掉的立刻生效**，一直筛到池里留下 10 个能用的为止。
 *
 * 每批口径：
 *   ① 连不上（隧道 / TLS 失败）→ 删；
 *   ② 连上了但 10 个模型全不能用 → 删。
 * 循环条件：可用数 < 10 且还有没筛过的候选。
 * 单次最多筛 MAX_BANDS 批（防止一次跑太久），剩下的下次翻批 / 点按钮接着筛。
 */
const AUTO_SWEEP_KEEP = () => readRuntime().sweepKeep;
const AUTO_SWEEP_MAX_BANDS = () => readRuntime().sweepMaxBands;
async function autoSweepPage() {
  if (autoSweepRunning) return { alreadyRunning: true };
  autoSweepRunning = true;
  const run = {
    at: Date.now(), bands: 0, scanned: 0, dead: 0, modelDead: 0, usable: 0,
    remain: 0, keepTarget: AUTO_SWEEP_KEEP(), done: false, error: '', globalSkip: 0, quotaStop: false,
  };
  const swept = new Set();
  try {
    const models = DEFAULT_BRIDGE_MODELS;
    for (let i = 0; i < AUTO_SWEEP_MAX_BANDS(); i += 1) {
      // 每轮重算：删掉之后顺序和可用数都会变。
      const mx = readMatrixCache();
      const list = readBridgeProxies();
      const nowMs = Date.now();
      const FRESH = 30 * 60 * 1000;
      const usable = (p) => models.some((m) => {
        const c = mx[`${p}\n${m}`];
        return !!c && c.ok && c.at && (nowMs - c.at) < FRESH;
      });
      run.usable = list.filter(usable).length;
      if (run.usable >= AUTO_SWEEP_KEEP()) { run.done = true; break; }
      // 候选 = 还没能用、也没在本次跑过、也不是「已经判死但还没删」的。
      const batch = list.filter((p) => !usable(p) && !swept.has(p)).slice(0, SWEEP_BATCH());
      if (!batch.length) { run.done = true; break; }
      for (const p of batch) swept.add(p);
      run.bands += 1;
      run.scanned += batch.length;
      const one = await sweepOneBand(batch);
      run.dead += one.dead;
      run.modelDead += one.modelDead;
      run.globalSkip += one.globalSkip || 0;
      run.usable = countUsableProxies();
      run.remain = one.remain;
      lastSweepRun = { ...run };
      // QUOTA_STOP_SWEEP_V1（m11076）：整批都回 429 = 今天额度没了，再往下筛也没意义
      // （每条出口都是同一个 429），只会白白烧掉几十分钟。停下来，等重置。
      if (one.quotaCount > 0 && one.usable === 0 && run.usable === 0) {
        run.quotaStop = true;
        run.done = true;
        autoSweepPauseUntil = Date.now() + 30 * 60 * 1000;
        break;
      }
      // 中间结果也刷出去，面板上能看到「已经删了 N 个」在走。
      lastAutoSweep = {
        at: Date.now(), checked: run.scanned, dead: run.dead, modelDead: run.modelDead,
        usable: run.usable, remain: run.remain, error: '', globalSkip: run.globalSkip,
        quotaStop: !!run.quotaStop,
      };
      if (run.usable >= AUTO_SWEEP_KEEP()) { run.done = true; break; }
    }
    run.remain = readBridgeProxies().length;
    run.usable = countUsableProxies();
    run.done = run.done || run.usable >= AUTO_SWEEP_KEEP();
  } catch (e) {
    run.error = String((e && e.message) || e).slice(0, 120);
  } finally {
    autoSweepRunning = false;
    lastAutoSweep = {
      at: Date.now(), checked: run.scanned, dead: run.dead, modelDead: run.modelDead,
      usable: run.usable, remain: run.remain, error: run.error, done: run.done,
      globalSkip: run.globalSkip, quotaStop: !!run.quotaStop,
    };
    lastSweepRun = { ...run };
  }
  return run;
}

const STATE_TEXT = {
  usable: '✅ 能用', quota: '✗ 不能用', down: '✗ 不能用',
  dead: '✗ 不能用', tunnel: '✗ 不能用', unknown: '· 还没测',
};
const STATE_TONE = {
  usable: 'good', quota: 'warn', down: 'warn', dead: 'bad', tunnel: 'info', unknown: 'muted',
};

/**
 * 面板要显示的所有行，一次性算好。
 * 视图拿它出结构，data 流拿它每 5 秒刷新绑定——所以要缓存：
 * 代理池没变、探活结果没变、矩阵没变，就直接复用上次的对象。
 */
let panelModelKey = '';
let panelModelValue = null;
function panelModel() {
  const ps = readBridgeProxies();
  const batches = (() => { try { return readBatches(); } catch { return {}; } })();
  const probe = readProbeCache();
  const models = DEFAULT_BRIDGE_MODELS;
  // PIN_VALID_V1：钉住的那条如果已经被筛掉/删掉了，就不能再算「已选中」——
  // 否则面板会显示一个池子里根本不存在的出口（m09760 实测踩到）。
  const pinnedRaw = readPinnedProxy();
  // NO_DIRECT_V1（m10386）：'direct' 这类历史值不再算有效钉住（桥接没有直连出口）。
  const pinned = ps.includes(pinnedRaw) ? pinnedRaw : '';
  // LAST_PROXY_V1：桥接写下的「最近一次实际使用的出口」（另一进程），按 mtime 变化失效缓存。
  let lastUsed = null;
  try { lastUsed = readLastProxy(); } catch { /* ignore */ }
  // POOL_FINGERPRINT_V1：缓存键不能只用 ps.length。
  //
  // poolVersion 是本进程内的计数器，而池子真正的写入者常常是**另一个进程**
  // （桥接 / 起通道时 mergeWarpIntoPool 由宿主写、清空由动作写），宿主这边的
  // poolVersion 不会跟着变。原来键里能反映池子变化的只有 ps.length ——
  // 于是「清空到 0 → 重新起通道又回到同样条数」时，键一模一样，缓存命中，
  // 面板就沿用旧结果，看起来像「清空了却还显示旧的」「起来了却还是空的」，
  // 要等下一分钟（键里的 Math.floor(Date.now()/60000) 翻篇）才自己好。
  // 现在把池子内容本身做进指纹：条数 + 首尾两条 + 一份轻量哈希。
  const poolFingerprint = (() => {
    if (!ps.length) return '0';
    let h = 0;
    for (const x of ps) {
      for (let i = 0; i < x.length; i += 1) h = (h * 31 + x.charCodeAt(i)) | 0;
    }
    return `${ps.length}:${ps[0]}:${ps[ps.length - 1]}:${h}`;
  })();
  const key = [
    poolVersion, probeVersion, matrixVersion, pinned, poolFingerprint,
    matrixRunning, lastMatrixRun ? lastMatrixRun.at : 0, lastMatrixRun ? lastMatrixRun.done : 0,
    autoSweepRunning, lastAutoSweep ? lastAutoSweep.at : 0,
    exitModelProbe.running, exitModelProbe.done, exitLastProbe ? exitLastProbe.at : 0,
    lastUsed ? lastUsed.at : 0,
    // BATCH_DISPLAY_V1：A/B 换批、B 批补进来时都要重算，否则行还停在上一个批。
    batches.active ? batches.active.at : 0,
    batches.standby ? batches.standby.at : 0,
    readRecentProxies().join(','),
    // BUCKET_TITLE_V1：出口 /64 变了就得重算（否则标题会停在旧 /64）。
    exitIpsAt,
    // 额度倒计时每 5 秒要变一次，否则面板上「还有 22 小时 34 分」会冻住。
    Math.floor(Date.now() / 60000),
  ].join('|');
  if (key === panelModelKey && panelModelValue) return panelModelValue;

  const short = (m) => String(m).replace(/-free$/, '').replace(/^opencode\//, '');
  const cellOf = (p, m) => matrixCell(p, m);
  // MATRIX_FRESH_V1（m11137 实测踩到）：矩阵里「能用」的格子会一直留着，
  // 一小时后额度早用完了，面板却还显示「✅ 能用」——用户按这个去聊天必然失败。
  // 超过 30 分钟的 ok 不再算数（quota/unavailable 这类结论不受影响，它们只会更坏）。
  const CELL_FRESH_MS = 30 * 60 * 1000;
  const modelStat = (p) => {
    const now0 = Date.now();
    const cells = models.map((m) => cellOf(p, m));
    const measured = cells.filter(Boolean);
    const freshOk = (c) => c.ok && c.at && (now0 - c.at) < CELL_FRESH_MS;
    return {
      measured: measured.length,
      ok: measured.filter(freshOk).length,
      stale: measured.filter((c) => c.ok && !freshOk(c)).length,
      quota: measured.filter((c) => c.kind === 'quota').length,
      down: measured.filter((c) => c.kind === 'unavailable' || c.kind === 'blocked').length,
      net: measured.filter((c) => c.kind === 'network').length,
    };
  };
  /**
   * 一条代理的状态。
   * 口径按用户要求（m08609）：这条出口下有一个模型真能出字，才算「能用」。
   */
  // REAL_PROBE_V1（m11084）：探活现在真的发一条极短请求，缓存里带 kind，
  // 分类直接可信，优先级比「模型矩阵」高——矩阵是历史结果，探活是刚刚的事实。
  // PROBE_FRESH_V1：缓存里 android.36 之前的旧条目是「GET 首页 200」写下的，
  // 那个结论今天完全不可信（首页不耗额度，永远 200）。没有 kind 字段的一律当没测过，
  // 超过 30 分钟的也只当历史，避免面板拿一条过期结论骗人。
  const PROBE_FRESH_MS = readRuntime().resultFreshMs;
  const freshRec = (p) => {
    const rec = probe[p];
    if (!rec || !rec.kind) return null;
    if (!rec.at || Date.now() - rec.at > PROBE_FRESH_MS) return null;
    return rec;
  };
  // LOCK_TRUTH_V1：上锁后（平衡态），锁内端口一律按 usable 显示。
  // 探活缓存（probeCache）在锁后不再更新，旧的 quota 记录会一直显示「不能用」，
  // 误导用户以为平衡态里还有坏出口。锁 = 终态，锁住的这批就是全部可用的。
  const lockedPorts = new Set();
  try {
    const lk = readRedrawLock();
    if (lk && lk.locked && Array.isArray(lk.ports)) for (const x of lk.ports) lockedPorts.add(String(x));
  } catch { /* ignore */ }
  const stateOf = (p) => {
    // 本机端口若在锁内，直接 usable（平衡态终态）。
    if (lockedPorts.size) {
      const m = /^socks5:\/\/127\.0\.0\.1:(\d+)$/.exec(String(p || ''));
      if (m && lockedPorts.has(m[1])) return 'usable';
    }
    const rec = freshRec(p);
    const st = modelStat(p);
    if (st.ok > 0) return 'usable';
    if (rec && rec.kind === 'usable') return 'usable';
    if (rec && rec.kind === 'network') return 'dead';
    if (rec && rec.kind === 'quota') return 'quota';
    if (rec && rec.kind === 'model') return 'down';
    if (st.quota > 0 && st.down === 0) return 'quota';
    if (st.down > 0 && st.quota === 0) return 'down';
    if (st.quota > 0 && st.down > 0) return 'quota';
    return 'unknown';
  };

  const allStates = ps.map(stateOf);
  const usableCount = allStates.filter((x) => x === 'usable').length;
  const quotaCount = allStates.filter((x) => x === 'quota' || x === 'down').length;
  const deadCount = allStates.filter((x) => x === 'dead').length;
  const downCount = allStates.filter((x) => x === 'down').length;
  const unknownCount = allStates.filter((x) => x === 'unknown' || x === 'tunnel').length;

  const ordered = orderedProxies();
  const total = ordered.length;
  const proxyShown = ordered.slice(0, PROXY_SHOW_SIZE());
  // NO_DIRECT_V1（m10386）：桥接不再提供「本机直连」出口 —— 本机出口已经由
  // opencode 终端供应商覆盖，桥接只负责「经代理池换号池」这一件事。
  // EXIT_LABEL_V1（m14723）：出口的显示名统一走这里 ——
  // 本机 WARP 通道显示它占的 IPv6 /64（那才是额度桶），公共代理显示地址。

  const modelTarget = pinned || proxyShown[0] || '';

  const items = proxyShown.map((p) => {
    const st = stateOf(p);
    const m = modelStat(p);
    const isPinned = !!pinned && p === pinned;
    // 只答「能不能用」：不再堆 ⚠5 ⛔5 这种明细（m11230）。
    const detail = [];
    // 只认新鲜的真发探活记录（freshRec）；旧缓存和无 kind 的条目一律忽略。
    const rec = freshRec(p);
    const leftMs = rec && rec.resetInMs ? (Number(rec.at || 0) + Number(rec.resetInMs) - Date.now()) : 0;
    const sub = `${STATE_TEXT[st]}${rec && rec.ms ? ' · ' + rec.ms + 'ms' : ''}${leftMs > 0 ? ' · ' + Math.max(1, Math.round(leftMs / 60000)) + ' 分钟重置' : ''}`;
    // LAST_PROXY_V1：真正跑通的那条打上「上次用它」，和「钉住」区分开——
    // 钉住是用户的意愿，这里显示的是上一次请求实际走了谁（m09516）。
    // PIN_AS_CHECK_V1（m17290）：用户说「我点哪个，他那个对勾就打哪个就表示正在用，
    // 那个钉子就去掉」。原来用 📌 表示「选中」、✔ 表示「上次跑过」，两个符号两种含义，
    // 看起来像「点两次才生效」。现在统一成一个 ✔：点中就是 ✔「正在用」，
    // 实际跑过但没选中的那条只写文字「上次用它」，不再占用符号。
    const isLastUsed = !!(lastUsed && lastUsed.proxy) && p === lastUsed.proxy;
    // PIN_AS_CHECK_V1 修正：✔ 只给「真正选中（钉住）」的那一条；
    // 「上次实际跑过」的那条只写文字，不再打 ✔ —— 否则钉住一条、上次跑过
    // 另一条时，两条都带 ✔，用户看到「两个勾」以为点错了。
    const mark = isPinned ? '✔ ' : '';
    const tail = isPinned ? ' · 正在用' : (isLastUsed ? ' · 上次用它' : '');
    // BUCKET_TITLE_V1（m14213）：本机 WARP 出口不显示 socks5://127.0.0.1:28100
    // 这种没信息量的地址，直接显示它占的是哪个 IPv6 /64 —— 那才是「额度桶」。
    // 同一个 /64 出现两次时标出来，用户一眼能看出「这两条是同一个桶，白开了」。
    const isLocalExit = /^socks5:\/\/127\.0\.0\.1:\d+$/i.test(String(p || ''));
    // EXIT_IP_PRUNE_V1：这里（panelModel）拿不到 warpPanelText 里的 liveProxy，自己算一份。
    const livePorts = new Set(((() => { try { return warpStatus().running || []; } catch { return []; } })()).map((x) => String(x.proxy)));
    // EXIT_IP_PRUNE_V1（m15338）：只在「这条端口现在还在跑」时才用缓存的 /64，
    // 否则会显示一条已经关掉端口的旧 /64，和顶部数字对不上。
    const aliveP = livePorts.has(String(p));
    const segInfo = isLocalExit && aliveP ? exitIps.find((x) => x.proxy === p) : null;
    // SEG_FALLBACK_V1：exitIps 每 exitIpIntervalMs（默认 30 秒）才刷新一次，
    // 这段时间里**新重抽出来的端口**还没有记录，面板就显示「/64 待探测」——
    // 用户刚看到重抽成功、点进去却是「待探测」。运行期重抽本身已经探过它的
    // /64（segOfPort 是本进程缓存），先拿它兜底，别让用户等那 30 秒。
    let seg = segInfo && segInfo.seg64 ? segInfo.seg64 : '';
    if (!seg && isLocalExit) {
      try {
        const pn = Number(String(p).split(':').pop());
        seg = String(segOfPort(pn) || '');
      } catch { /* ignore */ }
    }
    let label = redactProxyText(p) || '（直连）';
    let segTail = '';
    // BATCH_TAG_V1（m14655）：这条出口是「正在用」还是「备好的那一批」。
    const isUsing = isLastUsed;
    const isReady = st === 'usable';
    if (isLocalExit) {
      if (seg) {
        const dupOf = exitIps.filter((x) => x.seg64 === seg && livePorts.has(String(x.proxy))).length;
        label = seg;
        segTail = dupOf > 1 ? ` · 与另 ${dupOf - 1} 条同桶` : ' · 独立桶';
        const pn = String(p).split(':').pop();
        label = `${seg}`;
        const tag = isUsing ? ' · 正在用' : (isReady ? ' · 备好' : '');
        segTail = `:${pn}${segTail}${tag}`;
      } else {
        label = '本机 WARP 出口';
        const pn = String(p).split(':').pop();
        segTail = `:${pn} · /64 待探测`;
      }
    }
    return {
      tone: st === 'usable' ? 'good' : (isPinned ? 'warn' : STATE_TONE[st]),
      title: `${mark}${label}`,
      subtitle: `${sub}${segTail}${tail}`,
      // 与账号池行尾徽标 1:1：在用 / 可用 / 额度 / 不通 / 模型不可用 / 未测。
      trailing: (() => {
        const kind = String(rec ? rec.kind : '');
        const okKind = kind === 'usable' || kind === 'ok' || st === 'usable';
        if (isPinned) return '在用';
        if (okKind) return '可用';
        if (kind === 'quota' || st === 'quota') return '额度';
        if (kind === 'network' || st === 'dead') return '不通';
        if (kind === 'unavailable' || kind === 'model' || kind === 'blocked' || st === 'down') return '模型不可用';
        return '未测';
      })(),
      action: { id: 'pinProxy', args: { value: p } },
    };
  });

  const out = {
    ps,
    modelTarget,
    items,
    // MATRIX_PROGRESS_SILENT_V1：只有「正在测 modelTarget 这条」时才显示进度数字，
    // 与账号池一致：只有手动测试运行时才显示进度，没有任何后台补测提示。
    matrixProgress: exitModelProbe.running
      ? `正在测试模型 ${exitModelProbe.done}/${exitModelProbe.total}${exitModelProbe.what ? ' · ' + exitModelProbe.what : ''}`
      : '',
    summary: (() => {
      if (!ps.length) return '还没有出口，先起通道或添加出口';
      const prog = exitModelProbe.running
        ? `正在测试出口 ${exitModelProbe.done}/${exitModelProbe.total}（后台跑，不占界面等待） · `
        : '';
      // EXIT_SUMMARY_LIVE_V1：顶部汇总直接按当前每条出口的状态算，
      // 不再引用可能已过期的「上次全量测试」快照（旧池子 21 条的快照
      // 会写成「15 条额度用完、1 条不通」，而下面 20 条明明都是可用）。
      const extra = [];
      if (quotaCount - downCount > 0) extra.push(`${quotaCount - downCount} 条额度用完`);
      if (deadCount) extra.push(`${deadCount} 条不通`);
      if (downCount) extra.push(`${downCount} 条模型不可用`);
      if (unknownCount) extra.push(`${unknownCount} 条未测`);
      return prog + `共 ${ps.length} 条出口，当前 ${usableCount} 条可用` + (extra.length ? '（' + extra.join('，') + '）' : '');
    })(),
    summaryTone: exitModelProbe.running ? 'info' : (usableCount ? 'good' : (quotaCount || deadCount ? 'warn' : 'info')),
    // 显示层夹到 50（list 组件上限），但要让用户知道「设了更多、只是没渲染」。
    pageText: (() => {
      const want = PROXY_PAGE_SIZE();
      const shown = proxyShown.length;
      // 只有「设置的数量超过了 list 硬上限、真被截断」才提一句；
      // 池子本来就没那么多条时那句话是废话（实测 8 条时仍打印「设置 20 条，最多渲染 8 条」）。
      const extra = want > LIST_RENDER_MAX ? `（设置 ${want} 条，列表最多渲染 ${LIST_RENDER_MAX} 条）` : '';
      return `共 ${total} 个 · 显示前 ${shown} 个${extra}${pinned ? ' · 已选 1 条' : ''}`;
    })(),
    // 自动筛选（m09098 / m09146）：翻批自动跑，一直筛到池里留下 10 个能用的为止。
    // QUOTA_STOP_SWEEP_V1：今天额度整体用完时，筛下去没有意义（每条出口都是同一个 429），
    // 直接把「什么时候恢复」告诉用户，而不是让他看着一直转。
    sweepText: (() => {
      if (lastAutoSweep && lastAutoSweep.quotaStop) return '都试过一遍，没有能用的，先不筛了';
      if (autoSweepRunning) return `筛选中 ${countUsableProxies()}/${AUTO_SWEEP_KEEP()} 可用…`;
      if (!lastAutoSweep) return '';
      if (lastAutoSweep.error) return `已暂停：${lastAutoSweep.error}`;
      return `上次筛：删 ${lastAutoSweep.dead + lastAutoSweep.modelDead} 个，现有 ${lastAutoSweep.usable}/${AUTO_SWEEP_KEEP()} 可用`
        + (lastAutoSweep.globalSkip ? `（${lastAutoSweep.globalSkip} 个不能用，没删）` : '');
    })(),
    // LAST_PROXY_V1：把「上一轮真的用了哪个出口 + 哪个模型」摊开给用户看（m09516）。
    usedText: lastUsed
      ? `上次实际使用：${lastUsed.proxy ? exitLabelOf(lastUsed.proxy) : '（已删除的出口）'}`
        + ` · 模型 ${lastUsed.model || '—'}`
        + (lastUsed.tried > 1 ? ` · 第 ${lastUsed.tried}/${lastUsed.total} 个才通` : '')
        + (lastUsed.at ? ` · ${new Date(lastUsed.at).toLocaleTimeString('zh-CN', { hour12: false })}` : '')
      : '',
  };
  panelModelKey = key;
  panelModelValue = out;
  return out;
}

function runChild(command, args, timeoutMs = 25000) {
  return new Promise((resolve) => {
    try {
      const child = spawn(command, args, { windowsHide: true });
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch (e) { swallow(e, 'index.js:1453'); }
        resolve({ ok: false, code: -1, out, err: err + ' timeout' });
      }, timeoutMs);
      child.stdout?.on('data', (d) => { out += String(d); });
      child.stderr?.on('data', (d) => { err += String(d); });
      child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, code: -1, out, err: String(e?.message || e) }); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, code, out, err }); });
    } catch (e) {
      resolve({ ok: false, code: -1, out: '', err: String(e?.message || e) });
    }
  });
}

/** 用 adb 把浏览器调试口接到本机 9228。返回 { ok, reason, target, output }。 */
/* ADB_AUTODISCOVER_V1：无线调试每次开关都换端口，靠用户记端口太折腾。
 * Android 会把 _adb-tls-connect._tcp 经 mDNS 广播（SRV 给端口，A 给 IP），
 * 这里自己发一条查询把 IP:端口 捞回来，再交给 adb connect。 */
function mdnsEncodeName(name) {
  const out = [];
  for (const label of String(name).split('.')) {
    if (!label) continue;
    out.push(label.length, ...Buffer.from(label, 'utf8'));
  }
  out.push(0);
  return Buffer.from(out);
}

function mdnsParseName(buf, off) {
  const parts = [];
  let jumped = false;
  let next = off;
  for (let guard = 0; guard < 64; guard += 1) {
    if (off >= buf.length) break;
    const len = buf[off];
    if (len === 0) { if (!jumped) next = off + 1; break; }
    if ((len & 0xc0) === 0xc0) {
      const ptr = ((len & 0x3f) << 8) | buf[off + 1];
      if (!jumped) next = off + 2;
      jumped = true;
      off = ptr;
      continue;
    }
    parts.push(buf.toString('utf8', off + 1, off + 1 + len));
    off += 1 + len;
    if (!jumped) next = off;
  }
  return { name: parts.join('.'), next };
}

/** 查 mDNS 拿无线调试地址，返回 { ip, port }；查不到返回空串。 */
function mdnsDiscoverAdb(timeoutMs = 4000) {
  return new Promise((resolve) => {
    const out = { ip: '', port: 0 };
    let sock = null;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      try { if (sock) sock.close(); } catch (e) { swallow(e, 'index.js:1511'); }
      resolve(out);
    };
    try { sock = dgramNode.createSocket({ type: 'udp4', reuseAddr: true }); } catch { finish(); return; }
    const timer = setTimeout(finish, timeoutMs);
    sock.on('message', (buf) => {
      try {
        const qd = buf.readUInt16BE(4);
        const an = buf.readUInt16BE(6);
        const ns = buf.readUInt16BE(8);
        const ar = buf.readUInt16BE(10);
        let off = 12;
        for (let i = 0; i < qd; i += 1) off = mdnsParseName(buf, off).next + 4;
        for (let i = 0; i < an + ns + ar; i += 1) {
          const rec = mdnsParseName(buf, off);
          off = rec.next;
          if (off + 10 > buf.length) break;
          const type = buf.readUInt16BE(off);
          const rdlen = buf.readUInt16BE(off + 8);
          const rd = off + 10;
          off = rd + rdlen;
          // 注意不能写成 else if：一条报文里 SRV 常排在 A 前面
          if (type === 33 && rdlen >= 7 && !out.port) out.port = buf.readUInt16BE(rd + 4);
          if (type === 1 && rdlen === 4 && !out.ip) out.ip = `${buf[rd]}.${buf[rd + 1]}.${buf[rd + 2]}.${buf[rd + 3]}`;
        }
        if (out.ip && out.port) { clearTimeout(timer); finish(); }
      } catch (e) { swallow(e, 'index.js:1537'); }
    });
    sock.on('error', () => { clearTimeout(timer); finish(); });
    sock.bind(() => {
      try { sock.setMulticastTTL(2); } catch (e) { swallow(e, 'index.js:1541'); }
      try { sock.addMembership('224.0.0.251'); } catch (e) { swallow(e, 'index.js:1542'); }
      const q = Buffer.concat([
        Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]),
        mdnsEncodeName('_adb-tls-connect._tcp.local'),
        Buffer.from([0, 12, 0, 1]),
      ]);
      sock.send(q, 5353, '224.0.0.251', () => {});
    });
  });
}

/** 热点模式下无线调试会被系统禁用，但 `adb tcpip <port>` 的监听独立于无线调试开关。
 *  试遍本机所有网卡 IPv4（含同网段网关 .1）的 <port> 端口，手机开热点时 adbd 监听热点网卡 IP。
 *  返回 target（如 "192.168.43.1:5555"），找不到返回空串。 */
async function discoverAdbTcpip(port = 5555) {
  const ips = localIpv4Candidates();
  for (const ip of ips) {
    const target = `${ip}:${port}`;
    const r = await runChild('adb', ['connect', target], 8000);
    if (/connected to|already connected/i.test(String(r.out || ''))) return target;
  }
  return '';
}

/** ADB_PORT_SCAN_V2：无线调试端口每次开都会变，mDNS 在 App 沙箱里又收不到组播。
 *  直接扫本机回环的临时端口段（adbd 落在 30000-61000 里），TLS 预筛后逐个 adb connect 复验。
 *  返回 { target, ports }：target 为空时 ports 是疑似 adbd 的端口，交给上层提示配对。 */
async function discoverAdbByPortScan() {
  let ports = [];
  try {
    ports = await scanAdbCandidates({ exclude: [readCdpPort(), 8788, 3080, 8080, 18082] });
  } catch (e) { swallow(e, 'index.js:discoverAdbByPortScan'); }
  for (const port of ports) {
    const target = `127.0.0.1:${port}`;
    const r = await runChild('adb', ['connect', target], 6000);
    if (/connected to|already connected/i.test(String(r.out || ''))) return { target, ports };
    try { await runChild('adb', ['disconnect', target], 3000); } catch (e) { swallow(e, 'index.js:discoverAdbByPortScan.dc'); }
  }
  return { target: '', ports };
}

/** 用 adb 把浏览器调试口接到本机 9228。返回 { ok, reason, target, output }。 */
async function ensureAdbForward(targetHint = '') {
  const port = readCdpPort();
  const cfg = readBridgeConfigFile();
  let hint = String(targetHint || cfg[ADB_TARGET_KEY] || '').trim();
  let discovered = false;
  if (!/^[0-9.]+:[0-9]+$/.test(hint)) {
    const tcp = await discoverAdbTcpip();
    if (tcp) { hint = tcp; discovered = true; }
  }
  if (!/^[0-9.]+:[0-9]+$/.test(hint)) {
    const found = await mdnsDiscoverAdb();
    if (found.ip && found.port) { hint = `${found.ip}:${found.port}`; discovered = true; }
  }
  if (!/^[0-9.]+:[0-9]+$/.test(hint)) {
    const scanned = await discoverAdbByPortScan();
    if (scanned.target) { hint = scanned.target; discovered = true; }
    else if (scanned.ports.length) {
      return {
        ok: false,
        reason: 'need-pair',
        ports: scanned.ports,
        message: `找到疑似无线调试端口（${scanned.ports.join(', ')}），但 adb 授权被拒：请在「开发者选项 → 无线调试 → 使用配对码配对设备」配对一次，再点连接`,
      };
    } else {
      return {
        ok: false,
        reason: 'need-target',
        message: '没找到无线调试端口：请确认「设置 → 开发者选项 → 无线调试」已打开',
      };
    }
  }
  let target = hint;
  let host = target.split(':')[0];
  let connect = await runChild('adb', ['connect', target], 20000);
  // 端口变了（手机重启后）→ 记下的旧地址会连不上，重新问一次 mDNS 再试
  if (!/connected to/i.test(String(connect.out || '')) || /failed|refused|unable/i.test(String(connect.err || ''))) {
    const tcp = await discoverAdbTcpip();
    if (tcp && tcp !== target) {
      target = tcp;
      discovered = true;
      connect = await runChild('adb', ['connect', target], 20000);
    }
    const again = await mdnsDiscoverAdb();
    if (again.ip && again.port) {
      const retry = `${again.ip}:${again.port}`;
      if (retry !== target) {
        target = retry;
        discovered = true;
        connect = await runChild('adb', ['connect', target], 20000);
      }
    }
  }
  // ADB_PORT_SCAN_V2：旧地址、旧端口、mDNS 全失效时，扫一遍本机端口把 adbd 找回来。
  if (!/connected to|already connected/i.test(String(connect.out || ''))) {
    const scanned = await discoverAdbByPortScan();
    if (scanned.target) {
      target = scanned.target;
      host = target.split(':')[0];
      discovered = true;
      connect = { ok: true, out: `connected to ${target}` };
    } else {
      return {
        ok: false,
        reason: scanned.ports.length ? 'need-pair' : 'adb-offline',
        target,
        ports: scanned.ports,
        message: scanned.ports.length
          ? `无线调试端口在（${scanned.ports.join(', ')}），但 adb 授权被拒：请在「无线调试 → 使用配对码配对设备」配对一次`
          : 'adb 连不上：无线调试可能已关闭，或手机换了网络',
      };
    }
  }
  // ADB_TCPIP_AUTO_V1：通过无线调试（非 5555 端口）连上后，自动切到固定 TCP 5555，
  // 这样手机开热点（无线调试被系统禁用）时也能连；5555 已是目标则跳过。
  if (/connected to|already connected/i.test(String(connect.out || '')) && target.split(':')[1] !== '5555') {
    const tcpSwitch = await runChild('adb', ['-s', target, 'tcpip', '5555'], 15000);
    if (/restarting|TCP mode/i.test(String(tcpSwitch.out || ''))) {
      await new Promise((r) => setTimeout(r, 2500));
      const nextTarget = `${host}:5555`;
      const reconnect = await runChild('adb', ['connect', nextTarget], 20000);
      if (/connected to|already connected/i.test(String(reconnect.out || ''))) {
        target = nextTarget;
        discovered = true;
        connect = reconnect;
      }
    }
  }
  const fwd = await runChild('adb', ['-s', target, 'forward', `tcp:${port}`, 'localabstract:chrome_devtools_remote'], 20000);
  await runChild('adb', ['-s', target, 'shell', 'am', 'start', '-n', EDGE_LAUNCH_ACTIVITY], 15000);
  let cdpUp = false;
  for (let i = 0; i < 10 && !cdpUp; i += 1) {
    cdpUp = await probeHostPort('127.0.0.1', port);
    if (!cdpUp) await new Promise((r) => setTimeout(r, 500));
  }
  if (cdpUp) writeBridgeConfigFile({ [ADB_TARGET_KEY]: target });
  return {
    ok: !!cdpUp && fwd.ok,
    reason: cdpUp ? '' : 'cdp-closed',
    target,
    host,
    forward: fwd.ok,
    output: [connect.out, connect.err, fwd.out, fwd.err].filter(Boolean).join(' ').trim().slice(0, 400),
    discovered,
    message: cdpUp ? (discovered ? 'adb 转发已就绪（已自动识别端口）' : 'adb 转发已就绪') : 'adb 连上了，但浏览器调试口没响应（Edge 可能被冻结，或无线调试端口已变）',
  };
}

/* ------------------------------------------------------------------ */
/* LLM adapter：provider `eagent`                                      */
/* ------------------------------------------------------------------ */

/** 把一整段回复切成小片，让原生聊天区看起来是流式落字。 */
async function* textChunks(text, size = 36) {
  for (let i = 0; i < text.length; i += size) {
    yield text.slice(i, i + size);
  }
}

/** 工具名 → 人话。 */
function toolLabel(tool) {
  const t = String(tool || '').toLowerCase();
  if (t === 'ps' || t === 'pwsh' || t === 'powershell' || t === 'shell') return 'PowerShell';
  if (t === 'dsh') return 'DSH 工具';
  return String(tool || '工具');
}

/** 从脚本里猜出「它要干什么」，输出一句话。
 *  思考区会把换行压平，所以这里只给单行结果，脚本原文不进思考区。 */
function whatItDoes(body) {
  const src = String(body || '');
  const lines = src.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const flat = lines.join(' ');
  const paths = src.match(/[A-Za-z]:\\[^'"\s)]+/g) || [];
  const target = paths.length ? paths[0] : '';
  const base = target ? target.split('\\').pop() : '';
  if (/New-Item|Set-Content|Out-File|WriteAllText|AppendLine|\.SaveAs\(|\.Save\(/.test(flat)) {
    return base ? `写入 ${base}` : '写入文件';
  }
  if (/Copy-Item/.test(flat)) return base ? `复制到 ${base}` : '复制文件';
  if (/Remove-Item/.test(flat)) return base ? `删除 ${base}` : '删除文件';
  if (/Get-ChildItem|Select-String/.test(flat)) return '列目录 / 搜索内容';
  if (/Get-Content|ReadAllText/.test(flat)) return base ? `读取 ${base}` : '读取文件';
  if (/Start-Process|Invoke-Item/.test(flat)) return '启动程序';
  if (/python|node\s+-e/.test(flat)) return '运行脚本';
  const first = lines[0] || '';
  return first.length > 36 ? `${first.slice(0, 36)}…` : first || '执行命令';
}

/** 去掉协议块，只留模型真正说的话（给思考区看）。 */
function stripProtocol(text) {
  return String(text || '')
    .replace(/EAGENT_CMD[^\n]*\r?\n[\s\S]*?EAGENT_CMD_END[^\n]*/g, '')
    .replace(/EAGENT_TOOL_BEGIN[^\n]*\r?\n[\s\S]*?EAGENT_TOOL_END[^\n]*/g, '')
    .replace(/^[ \t]*EAGENT_TOOL[ \t].*$/gm, '')
    .replace(/^[ \t]*§[^\n]*$/gm, '')
    // DeepSeek 原生 DSML 标签：整块删掉，剩下的孤立标签也删掉
    .replace(/<\s*\|?\s*DSML\s*\|?\s*calls\s*>[\s\S]*?<\s*\/\s*\|?\s*DSML\s*\|?\s*calls\s*>/gi, '')
    .replace(/<\s*\/?\s*\|?\s*DSML[^>]*>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 把多行输出压成一句给人看的摘要。 */
function briefOutput(output, limit = 110) {
  const lines = String(output || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return '（无输出）';
  const head = lines.slice(0, 2).join(' / ').replace(/\s+/g, ' ');
  const short = head.length > limit ? `${head.slice(0, limit)}…` : head;
  return lines.length > 2 ? `${short} …（共 ${lines.length} 行）` : short;
}

/** /agent/run 的 NDJSON 事件 → 要展示的片段。返回 null 表示忽略。 */
function describeEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;
  // QUIET_BRIDGE_V1（m13846）：代理池 / 终端模型走的是 OpenAI 兼容接口，
  // 官方输出就是「思考 + 正文」，中间没有「开始处理」「正在回复已收到 N 字」
  // 这一层层播报。用户的原话：「输出格式就应该和官方的输出格式一样」。
  // 下面这些事件只对网页路径有意义，非网页路径一律不渲染。
  if (ev.bridge || ev.cli) {
    switch (ev.type) {
      case 'state':
      case 'send':
      case 'progress':
      case 'mode':
      case 'approval':
      case 'delay':
      case 'image-upload':
      case 'context':
      case 'context-stats':
        return null;
      case 'cli-thinking':
      case 'bridge-thinking':
        return String(ev.text || '').trim() ? { kind: 'reason', text: String(ev.text) } : null;
      case 'assistant': {
        const said = stripProtocol(ev.text);
        return said ? { kind: 'reason', text: `${said}\n` } : null;
      }
      case 'done':
        return ev.final === true
          ? { kind: 'text', text: normalizeWebReply(String(ev.text || '')) }
          : { kind: 'error', text: ev.aborted || ev.reason === 'aborted' ? '任务已停止' : '任务尚未完成' };
      case 'error':
        return { kind: 'error', text: String(ev.error || ev.message || 'EAgent 运行失败').slice(0, 400) };
      case 'tool-start':
      case 'tool-result':
        // 工具调用过程对代理池模型是「结果会贴回来」的中间态，不播报。
        return null;
      default:
        return null;
    }
  }
  if (ev.type === 'assistant' || (ev.type === 'done' && ev.final === true)) {
    try { ev = { ...ev, text: normalizeWebReply(ev.text) }; }
    catch (error) { return { kind: 'error', text: error.message }; }
  }
  switch (ev.type) {
    case 'context': {
      // BRIDGE_CONTEXT_TEXT_V1（m11390）：代理池/CLI 没有网页标签页，
      // 再说"旧标签页已关闭"就是把两套东西混在一起了。
      const bridge = ev.bridge || ev.cli;
      const text = ev.phase === 'saving' ? '正在整理关键上下文并准备压缩'
        : ev.phase === 'fallback' ? '摘要不可用，已从现有上下文提取关键内容'
        : ev.phase === 'resumed' ? (bridge ? '已接续关键上下文，继续任务' : `已创建新会话，关键上下文已接续${ev.oldPageClosed ? '，旧标签页已关闭' : '；旧标签页暂保留'}`)
        : (bridge ? '已开启新的会话上下文，正在载入交接摘要继续任务' : '已开启新网页对话，正在载入交接摘要继续任务');
      return { kind: 'reason', text: `${text}。\n` };
    }
    case 'image-upload':
      return { kind: 'reason', text: `已上传 ${ev.count} 张图片到网页，等待模型识别。\n` };
    case 'cli-thinking':
      // CLI 终端模型的思考/工具过程：按 reasoning 块显示，跟原生模型一致。
      return { kind: 'reason', text: String(ev.text || '') };
    case 'bridge-thinking':
      // BRIDGE_THINKING_V1（m13493）：代理池模型的思考流之前完全没渲染（漏了这个 case），
      // 用户只看到最终答案，以为"没有思考"。与 CLI 一样按 reasoning 块显示。
      return String(ev.text || '').trim() ? { kind: 'reason', text: String(ev.text) } : null;
    case 'state':
      // QUIET_BRIDGE_V1（m13846）：这个事件在选定站点之前就发（循环外），
      // 拿不到 bridge/cli 标记，没法按路径分流。但"▶ 开始处理"本身没有信息量，
      // 官方接口也不会吐这种行 —— 一律不渲染。
      return null;
    case 'send': {
      const where = ev.bridge ? '出口 IP 池模型' : (ev.cli ? '终端模型' : '当前网页');
      return { kind: 'reason', text: `\n发送给${where}（${ev.chars} 字）\n` };
    }
    case 'assistant': {
      const said = stripProtocol(ev.text);
      return said ? { kind: 'reason', text: `${said}\n` } : null;
    }
    case 'tool-start': {
      const body = String(ev.body || '');
      const rows = body.split(/\r?\n/).filter((l) => l.trim()).length;
      return {
        kind: 'reason',
        text: `▶ 调用 ${toolLabel(ev.tool)}：${whatItDoes(body)}（${rows} 行脚本）\n`,
      };
    }
    case 'tool-result': {
      return { kind: 'reason', text: `◀ ${toolLabel(ev.tool)} 返回：${briefOutput(ev.output)}\n` };
    }
    case 'mode':
      return { kind: 'reason', text: '\n✔ 模型决定开始动手，继续执行\n' };
    case 'approval':
      return { kind: 'reason', text: '\n⏳ 等待确认…\n' };
    case 'delay':
      // 每秒的倒计时太吵，只在跨 10 秒节点提示
      if (ev.remaining !== ev.total && ev.remaining % 10 !== 0) return null;
      return { kind: 'reason', text: `⏳ 额外延迟，还有 ${ev.remaining} 秒\n` };
    case 'done':
      return ev.final === true ? { kind: 'text', text: String(ev.text || '') } : { kind: 'error', text: ev.aborted || ev.reason === 'aborted' ? '任务已停止' : '任务尚未完成' };
    case 'error':
      return { kind: 'error', text: String(ev.error || ev.message || 'EAgent 运行失败').slice(0, 400) };
    case 'progress': {
      // BRIDGE_PROGRESS_V1（m11390）：代理池直连的模型没有"网页"，以前这里
      // 一律写"网页正在回复"，用户看到以为走了 EAgent 网页端。三路分别措辞。
      const what = ev.bridge ? '出口 IP 池模型' : (ev.cli ? '终端' : '网页');
      // ROTATE_NOTICE_V1（m13765）：额度用完自动换号/续接，要让用户看到进度，
      // 否则这 20 秒在他看来就是「卡住了」。
      if (ev.rotating) return { kind: 'reason', text: `\n${ev.reason || '额度用完，正在换号'}…\n` };
      if (ev.reuseCount !== undefined) return { kind: 'reason', text: `先试现成的 ${ev.reuseCount} 个账号\n` };
      if (ev.rotated) return { kind: 'reason', text: `${ev.reason || '已换到新额度'}（${ev.rotated} 条出口），接着跑\n` };
      if (ev.resuming) return { kind: 'reason', text: '正在续读上次请求，没有重复发送提示词。\n' };
      if (ev.waiting) return { kind: 'reason', text: `正在等待${what}完整回复，已收到 ${ev.chars} 字；继续等待中。\n` };
      return { kind: 'reason', text: `${what}正在回复：已收到 ${ev.chars} 字\n` };
    }
    default:
      return null;
  }
}

export class EAgentLlmAdapter {
  constructor(ctx) { this.ctx = ctx; }
  providerInfo(provider) {
    return { id: provider, name: 'EAgent' };
  }

  providerRetryPolicy(_provider) {
    return undefined;
  }

  imageRequestPricing(_provider, _model) {
    return undefined;
  }

  /**
   * GUI 模型选择器只列 catalog 里的模型，必须 advertise 才可选。
   *
   * BRIDGE_MODEL_PICK_V1（m09516）：Bridge 站点不再只占「一条」，而是把它自己的
   * 10 个免费模型逐个列出来，用户可以直接在模型选择器里挑一个用。
   * id 用「站点::模型」复合形式（面板测过的可用性矩阵也是按这个维度记的），
   * 所以挑中的模型就是真正发出去的那个，不再是「选站点 + 站点里固定一个 model」。
   */
  async listModels(provider) {
    // BRIDGE_PROVIDER_V1：bridge 站点不再在这里展开成 `站点::模型`，
    // 它现在是独立供应商 `opencode-bridge`（见 BridgeLlmAdapter）。
    const sites = readSites();
    if (!sites.length) {
      return [{ provider, id: MODEL_ID, name: MODEL_NAME, description: MODEL_DESC, ...CAPABILITIES }];
    }
    const out = [];
    for (const s of sites) {
      if (String(s.kind || "").toLowerCase() === "bridge") continue;
      out.push({
        provider,
        id: s.id,
        name: s.name || s.id,
        description: s.url || (s.kind === "cli" ? "CLI 终端模型" : "网页模型"),
        ...CAPABILITIES,
      });
    }
    return out;
  }

  /** 把 `站点::模型` 拆开；不是复合 id 时 model 为空。 */
  static splitModelId(raw) {
    const s = String(raw || "");
    const at = s.indexOf("::");
    if (at <= 0) return { siteId: s, bridgeModel: "" };
    return { siteId: s.slice(0, at), bridgeModel: s.slice(at + 2) };
  }

  async resolveModel(provider, model) {
    const sites = readSites();
    const { siteId, bridgeModel } = EAgentLlmAdapter.splitModelId(model);
    const site = sites.find((x) => x.id === siteId);
    const shown = bridgeModel
      ? `${site ? (site.name || site.id) : siteId} · ${bridgeModel.replace(/-free$/, "")}`
      : (site ? (site.name || site.id) : (model || MODEL_NAME));
    return { provider, id: model, name: shown, description: site ? (site.url || MODEL_DESC) : MODEL_DESC, ...CAPABILITIES };
  }

  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    };
  }

  stream(options) {
    const agents = this.ctx.get('agents');
    const sessionId = options.sessionId || options.eagentAgentId;
    const initiator = agents?.currentInitiator?.();
    const agent = sessionId
      ? agents?.get?.(sessionId) || (initiator?.id === sessionId ? initiator : undefined)
      : initiator;
    return this.generate({ ...options, eagentAgentId: sessionId || agent?.id, eagentAgent: agent });
  }

  /**
   * 把一个 /agent/run 事件翻译成要流给 DSH 的内容：
   *  - reason：思考/工具过程 → reasoning 块
   *  - text：最终答复 → text 块
   *  - error：错误信息
   */
  async *generate(options) {
    const finishError = (message, code) => ({
      type: 'finish',
      reason: { kind: 'error', failure: { message, code } },
    });

    if (options.signal?.aborted) {
      yield { type: 'finish', reason: { kind: 'stop' } };
      return;
    }
    if (options.purpose === 'compaction') {
      const text = createHostCheckpoint(options.messages, options.maxTokens);
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'finish', reason: { kind: 'stop' } };
      return;
    }
    if (options.purpose !== undefined) {
      yield finishError(
        `eagent: "${options.purpose}" 是 harness 的辅助调用，不是对话轮次，EAgent 不服务`,
        'unsupported_purpose',
      );
      return;
    }

    const request = webRequestContent(options);
    if (!request) {
      yield finishError('eagent: 这条请求里没有可转发的用户消息', 'empty_prompt');
      return;
    }

    const { current, continuation, context } = request;

    if (options.signal && options.signal.aborted) {
      yield { type: 'finish', reason: { kind: 'stop' } };
      return;
    }

    let res;
    let stage = '检查 EAgent 桥接版本';
    try {
      const stateResponse = await loopbackFetch(`${readBridgeUrl()}/agent/state`, { signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000) });
      if (!stateResponse.ok) throw new Error(`桥接状态检查失败（HTTP ${stateResponse.status}）`);
      const bridgeState = (await stateResponse.json()).state;
      if (options.eagentSiteId && bridgeState?.siteRouting !== 'eagent-sites-v1') {
        yield finishError('EAgent 桥接需要加载多网页路由更新，请结束当前任务后重启桥接。', 'eagent_bridge_outdated');
        return;
      }
      if (bridgeState?.contextStorage !== 'memory' || bridgeState?.replyBinding !== 'request-marker-v1' || bridgeState?.conversationFlow !== 'original-eagent-v1') {
        yield finishError('EAgent 旧桥接仍在运行，本轮未发送。请在任务结束后重启 EAgent 桥接，加载原版完整消息流程；仅刷新网页或重启 DSH 不会结束旧桥接。', 'eagent_bridge_outdated');
        return;
      }
      stage = '读取图片附件';
      const images = await encodedImages(continuation?.blocks || current.blocks, this.ctx.get('attachments'), options.signal);
      const fileContext = attachedFileContext(current.blocks, this.ctx.get('attachments'));
      stage = '读取会话工作目录';
      const workdir = options.eagentAgent
        ? await this.ctx.get('workingDirectory').ensure(options.eagentAgent, options.signal)
        : undefined;
      stage = '发送到 EAgent 桥接';
      res = await fetchAgentRun(`${readBridgeUrl()}/agent/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // BRIDGE_MODEL_PICK_V1：复合 id `站点::模型` 在这里拆开——siteId 只留站点，
        // bridgeModel 单独传，桥接用它覆盖站点里配的那个 model（m09516）。
        body: JSON.stringify((() => {
          const raw = options.eagentSiteId || (options.model && options.model !== MODEL_ID ? options.model : '');
          const { siteId, bridgeModel } = EAgentLlmAdapter.splitModelId(raw);
          return {
            message: current.text || '请继续处理当前任务与附件',
            context, attachmentContext: fileContext, images,
            agentId: options.eagentAgentId,
            siteId,
            bridgeModel,
            workdir, nativeTools: true, tools: options.tools || [], continuation: !!continuation,
            reasoningEffort: options.reasoningEffort || '',
          };
        })()),
        signal: options.signal,
      });
    } catch (error) {
      if (options.signal && options.signal.aborted) {
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      const cause = error?.cause?.code || error?.cause?.message;
      const msg = `${stage}：${String(error?.message || error)}${cause ? ` (${cause})` : ''}`;
      const unreachable = ['检查 EAgent 桥接版本', '发送到 EAgent 桥接'].includes(stage) && /fetch failed|ECONNREFUSED|ECONNRESET|socket hang up/i.test(msg);
      yield finishError(
        unreachable
          ? `连不上 EAgent 桥接（${readBridgeUrl()}）。先在设置 → EAgent 里点「启动 EAgent」，再重发这条消息。（${msg}）`
          : msg,
        unreachable ? 'eagent_unreachable' : 'eagent_failed',
      );
      return;
    }

    if (!res.ok) {
      let raw = '';
      try {
        raw = await res.text();
      } catch {
        /* 读不到正文就用状态码 */
      }
      const notRunning = /还在运行|409/.test(raw) || res.status === 409;
      yield finishError(
        notRunning
          ? `EAgent 上一轮任务还在跑（HTTP ${res.status}）。等它结束，或在设置 → EAgent 里点「急停」。`
          : `EAgent 桥接返回失败（HTTP ${res.status}）：${raw.slice(0, 160)}`,
        'eagent_busy',
      );
      return;
    }

    let reasoning = '';
    let reasoningStarted = false;
    let finalText = '';
    let errorText = '';
    let nativeCalls = [];

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let stopped = false;

    try {
      while (!stopped) {
        const { value, done } = await reader.read();
        buf += done ? decoder.decode() + '\n' : decoder.decode(value, { stream: true });
        if (done) stopped = true;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line.trim()) continue;
          let ev;
          try {
            ev = JSON.parse(line);
          } catch {
            continue;
          }
          if (ev.type === 'native-tools') {
            nativeCalls = Array.isArray(ev.calls) ? ev.calls : [];
            continue;
          }
          const piece = describeEvent(ev);
          if (!piece) continue;
          if (piece.kind === 'text') {
            finalText = piece.text;
            continue;
          }
          if (piece.kind === 'error') {
            errorText = piece.text;
            continue;
          }
          if (!reasoningStarted) {
            reasoningStarted = true;
            yield { type: 'block-start', index: 0, blockType: 'reasoning' };
          }
          reasoning += piece.text;
          yield { type: 'reasoning-delta', index: 0, text: piece.text };
        }
      }
    } catch (error) {
      if (options.signal && options.signal.aborted) {
        if (reasoningStarted) {
          yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } };
        }
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      errorText = String((error && error.message) || error);
    }

    if (reasoningStarted) {
      yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } };
    }

    if (nativeCalls.length && !errorText) {
      for (const [offset, call] of nativeCalls.entries()) {
        const index = (reasoningStarted ? 1 : 0) + offset;
        const block = { type: 'tool-call', id: `eagent-${randomUUID()}`, name: call.name, arguments: JSON.stringify(call.arguments || {}) };
        yield { type: 'block-start', index, blockType: 'tool-call' };
        yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments };
        yield { type: 'block-end', index, block };
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
      return;
    }

    if (!finalText.trim()) {
      if (errorText) {
        yield finishError(errorText, 'eagent_failed');
        return;
      }
      if (reasoning) {
        yield finishError(
          'EAgent 没有拿到最终答复，请查看任务状态与上方的工具输出。',
          'eagent_no_final',
        );
        return;
      }
      yield { type: 'finish', reason: { kind: 'stop' } };
      return;
    }

    const textIndex = reasoningStarted ? 1 : 0;
    yield { type: 'block-start', index: textIndex, blockType: 'text' };
    for await (const piece of textChunks(finalText)) {
      yield { type: 'text-delta', index: textIndex, text: piece };
    }
    yield { type: 'block-end', index: textIndex, block: { type: 'text', text: finalText } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}


export class BridgeLlmAdapter extends EAgentLlmAdapter {
  providerInfo(provider) {
    return { id: provider, name: BRIDGE_DISPLAY };
  }

  /**
   * 裸模型名列表：就是 DEFAULT_BRIDGE_MODELS 这些，不再有 `站点::` 前缀。
   * AUTO_MODEL_REMOVED_V1（m17628）：原来首项是「自动（挑有额度的）」，用户
   * 明确说那是理解错了 —— 模型要用户自己选死，插件只负责换出口去凑额度。
   */
  async listModels(provider) {
    const short = (m) => String(m).replace(/-free$/, '');
    return DEFAULT_BRIDGE_MODELS.map((m) => ({
      provider,
      id: m,
      name: short(m),
      description: BRIDGE_DESC,
      ...capabilitiesFor(m),
      reasoning: BRIDGE_REASONING,
    }));
  }

  async resolveModel(provider, model) {
    const id = String(model || DEFAULT_BRIDGE_MODELS[0]);
    return {
      provider,
      id,
      name: id.replace(/-free$/, ''),
      description: BRIDGE_DESC,
      ...capabilitiesFor(id),
      reasoning: BRIDGE_REASONING,
    };
  }

  /** 找当前在用的 bridge 站点；没有就返回 null（下面会给出明确报错）。 */
  static bridgeSiteId() {
    const sites = readSites();
    // 出口池固定用 opencode-bridge 站点（本机网关匿名 lane）
    const preferred = sites.find((x) => String(x.id || '') === 'opencode-bridge');
    if (preferred) return preferred.id;
    const b = sites.find((x) => String(x.kind || '').toLowerCase() === 'bridge');
    return b ? b.id : '';
  }

  /**
   * 把「裸模型名」翻译成桥接认识的复合 id，交给父类原样发出去。
   * 父类 generate 用 eagentSiteId || model 决定站点，设定它就不再依赖
   * `eagent` 那个 provider 的语义（m09888）。
   */
  stream(options) {
    // POOL_SITE_ROUTING_V1：用 this.constructor 调 bridgeSiteId()，
    // 这样 PoolLlmAdapter 的覆盖才能生效 —— 账号池组固定走 eagent-pool 站点，
    // 出口池组固定走 opencode-bridge 站点，两条 lane 分开。
    const siteId = this.constructor.bridgeSiteId();
    if (!siteId) {
      const err = new Error('还没配置出口 IP 池站点：先在 EAgent 面板 → OpenCode → 添加出口 IP');
      err.code = 'NO_BRIDGE_SITE';
      throw err;
    }
    const model = String(options.model || DEFAULT_BRIDGE_MODELS[0]);
    return super.stream({ ...options, eagentSiteId: `${siteId}::${model}` });
  }
}

/**
 * POOL_LM_ADAPTER_V1：「EAgent 账号池」provider 的适配器。
 *
 * 和出口 IP 池共用同一套桥接逻辑（同一台本机网关、同一批模型），
 * 区别只有两点：显示名，以及固定用 `eagent-pool` 这个站点 ——
 * 这样顶部选择器里「EAgent 账号池」和「EAgent 出口 IP 池」是两条独立入口，
 * 谁在用哪条一眼能看出来。
 */
export class PoolLlmAdapter extends BridgeLlmAdapter {
  providerInfo(provider) {
    return { id: provider, name: POOL_DISPLAY };
  }

  /**
   * 账号池组列出网关当前真实可路由的模型（keyed lane 的目录，最多 117 个），
   * 与出口池组那份写死的 12 个静态模型区分开 —— 用户能一眼看出两组不是一回事。
   * 网关暂时不可用时退回父类的静态列表。
   */
  async listModels(provider) {
    try {
      const res = await fetch(`http://127.0.0.1:${OC2API_PORT}/v1/models`, {
        headers: { Authorization: 'Bearer local-test-key-2026' },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return super.listModels(provider);
      const json = await res.json().catch(() => null);
      const list = Array.isArray(json && json.data) ? json.data : [];
      if (!list.length) return super.listModels(provider);
      return list.map((m) => ({
        provider,
        id: String(m.id),
        name: String(m.name || m.id),
        description: POOL_MODEL_DESC,
        ...capabilitiesFor(m.id),
        reasoning: BRIDGE_REASONING,
      }));
    } catch {
      return super.listModels(provider);
    }
  }

  static bridgeSiteId() {
    const sites = readSites();
    const hit = sites.find((x) => String(x.id || '') === POOL_SITE_ID);
    if (hit) return hit.id;
    return BridgeLlmAdapter.bridgeSiteId();
  }
}

/* ------------------------------------------------------------------ */
/* DSH 工具通道：让网页端模型用上 DSH 的 skill 与插件工具               */
/* ------------------------------------------------------------------ */
/*
 * 网页端（chat.deepseek.com）的模型没法直接 import 任何插件，所以这里反过来做：
 * 由宿主半在本进程里注册两条 HTTP 路由，用 ctx.tools.execute() 真正执行 DSH 工具，
 * 桥接（http-bridge.js）收到 `# EAgent_dsh` 代码块时把 JSON 转发到这两条路由。
 * skill 也顺带解决了——`skill` 本身就是 DSH 的工具之一，调用它就能加载技能正文。
 */

const TOOL_ROUTE = '/api/eagent/tool';
const TOOLS_ROUTE = '/api/eagent/tools';
const ANNOUNCE_MS = 30000;

function sendJson(res, status, payload) {
  try {
    const body = JSON.stringify(payload);
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-length', Buffer.byteLength(body));
    res.end(body);
  } catch {
    /* 连接已断时静默 */
  }
}

/** 读并解析请求体；超过上限或坏 JSON 返回 null。 */
function readJsonBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        req.destroy();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

/** 工具结果 content（块数组 / 字符串）压成纯文本。 */
/** 过滤二进制内容（cat sqlite / 图片 / 压缩包等），防止乱码进上下文。 */
function sanitizeText(text) {
  if (typeof text !== 'string') return text;
  if (text.indexOf('\x00') >= 0) return '[二进制内容，已省略 ' + text.length + ' 字节]';
  const sample = text.length > 2000 ? text.slice(0, 2000) : text;
  let control = 0;
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i);
    if (c < 32 && c !== 9 && c !== 10 && c !== 13) control++;
  }
  if (control > sample.length * 0.1) return '[二进制内容，已省略 ' + text.length + ' 字节]';
  if (/^[\x00-\x1f\x7f]*(\x89PNG|SQLite format 3|MZ|PK\x03\x04|\x7fELF|Rar!|\x1f\x8b)/.test(text)) return '[二进制文件内容，已省略 ' + text.length + ' 字节]';
  return text;
}

function contentToText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return sanitizeText(content);
  if (!Array.isArray(content)) {
    try {
      return JSON.stringify(content);
    } catch {
      return String(content);
    }
  }
  const parts = [];
  for (const item of content) {
    if (item == null) continue;
    if (typeof item === 'string') {
      parts.push(sanitizeText(item));
      continue;
    }
    if (typeof item.text === 'string') {
      parts.push(sanitizeText(item.text));
      continue;
    }
    if (item.type === 'image') {
      parts.push(`[图片 ${item.mimeType || item.attachment?.mediaType || ''}：图片数据将作为网页附件传递]`);
      continue;
    }
    parts.push(JSON.stringify(item));
  }
  return parts.join('\n');
}

/** 归一化 ctx.tools 的目录返回，兼容新旧版 dsh-tools。 */
function toolCatalog(tools, scope, toolSet) {
  // EAGENT_TOOL_CATALOG_PER_ENTRY_V1：新版 dsh-tools（0.2.x）schemas(scope) 是
  // 整体投影，只要有一个 scope-local 工具的 parameters 不是 lossless JSON（如
  // dsh-superagent 的 orchestrator_read），schemaOf 就整体抛错 → 目录 0 个。
  // 改用 tools.view(scope).visible 逐条投影，单条失败只跳过该工具。
  if (tools && typeof tools.view === 'function') {
    try {
      const view = tools.view(scope);
      const entries = view && view.visible instanceof Map ? view.visible : null;
      if (entries) {
        const out = [];
        for (const def of entries.values()) {
          if (!def || typeof def.name !== 'string') continue;
          let parameters = def.parameters ?? null;
          try { parameters = JSON.parse(JSON.stringify(parameters)); } catch { parameters = null; }
          out.push({
            name: def.name,
            description: String(def.description || '').replace(/\s+/g, ' ').slice(0, 300),
            parameters,
          });
        }
        return out;
      }
    } catch {}
  }
  let list = [];
  try {
    list = typeof tools.schemas === 'function' ? tools.schemas(scope, toolSet) : [];
  } catch {
    list = [];
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const entry of list) {
    if (!entry || typeof entry.name !== 'string') continue;
    out.push({
      name: entry.name,
      description: String(entry.description || '').replace(/\s+/g, ' ').slice(0, 300),
      parameters: entry.parameters || entry.inputSchema || entry.schema || null,
    });
  }
  return out;
}

/** 对 duplicate 路由注册宽容处理：返回空 disposer 以复用已注册路由。 */
function moduleSafeRegister(webServer) {
  return (route) => {
    try { return webServer.register(route); }
    catch (e) {
      const msg = String((e && e.message) || e);
      if (msg.includes('duplicate')) return () => {};
      throw e;
    }
  };
}

/** 把端口 + 工具名录告诉桥接（8788）。桥接重启后会自己等下一次心跳。 */
async function announceToBridge(port, catalog) {
  const tools = catalog.map((t) => ({ name: t.name, description: t.description }));
  try {
    await fetch(`${readBridgeUrl()}/host/announce`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ port, tools }),
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    /* 桥接没起来时下一次心跳再试 */
  }
}

function registerToolChannel(ctx) {
  ctx.effect(() => {
    const webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : ctx.webServer;
    const tools = typeof ctx.get === 'function' ? ctx.get('tools') : ctx.tools;
    if (!webServer || typeof webServer.register !== 'function' || !tools) return;
    /*
     * 工具可见性是「按 agent 作用域」的：不带 scope 只看得见全局注册的工具
     * （插件 / MCP 的那些），核心工具（read / pwsh / skill / todo_write …）
     * 挂在 agent 上，必须把 agent 作为 scope 传进去。
     * HTTP 请求不在模型回合里，currentInitiator() 通常是 undefined，
     * 于是退回 agents.list() 里最近活跃的那个 agent。
     */
    const pickScope = (agentId) => {
      try {
        const agents = typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents;
        if (!agents) throw new Error('DSH agents 服务不可用');
        // agentId 为空或会话失效时，退回到最近活跃的 agent，让桥接能自动恢复会话
        if (agentId) {
          const agent = agents.get(agentId);
          if (agent) return agent;
          // 会话已失效，不抛错，退回最近活跃
        }
        const all = typeof agents.list === 'function' ? agents.list() : [];
        if (all && all.length > 0) {
          // EAGENT_SCOPE_PICK_V1：优先挑「已选模型」的会话，而不是盲目拿 list[0]。
          // 网页端/桌面端常有 orchestrator 之类的「未选模型」agent 排在 list 首位，
          // all[0] 会撞上 model.current() 为空 → withToolScope 抛「尚未选择模型」→ 工具目录 0 个。
          // 任何 model.current().provider 非空的会话都算「已选模型」，可当工具作用域。
          for (const candidate of all) {
            try {
              const cur = candidate && candidate.model ? candidate.model.current() : null;
              if (cur && cur.provider) return candidate;
            } catch {}
          }
          return all[0];
        }
        throw new Error('请先在 DSH 打开聊天会话并选择 EAgent 模型；多个会话同时存在时，请提供 agentId。桥接不会替其他会话执行工具。');
      } catch (error) {
        throw error;
      }
    };

    // EAGENT_DUP_ROUTE_TOLERANCE_V1：插件可能被 bundle 装配 + plugins 目录扫描
    // 双重 apply（DSH 重启日志报 duplicate exact route "/api/eagent/session"）。
    // 第二次 apply 的 register 抛 duplicate → 冒泡到 apply catch → registerLlm 被跳过
    // → 模型适配器丢失。duplicate 时静默复用已注册路由，保证两个 fiber 都走完 apply。
    const safeRegister = moduleSafeRegister(webServer);

    const offSession = safeRegister({
      kind: 'exact',
      path: '/api/eagent/session',
      handler: async (req, res) => {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: '只支持 POST' }); return; }
        try {
          const body = await readJsonBody(req);
          const scope = pickScope(body.agentId);
          if (!scope) throw new Error('请先在 DSH 打开聊天会话并选择 EAgent 模型；多个会话同时存在时，请提供 agentId。桥接不会替其他会话执行工具。');
          sendJson(res, 200, { ok: true, agentId: scope.id });
        } catch (error) { sendJson(res, 503, { ok: false, error: error.message }); }
      },
    });

    const offTools = safeRegister({
      kind: 'exact',
      path: TOOLS_ROUTE,
      handler: async (req, res) => {
        if (req.method !== 'GET') {
          sendJson(res, 405, { ok: false, error: '只支持 GET' });
          return;
        }
        try {
          const agentId = new URL(req.url, 'http://localhost').searchParams.get('agentId');
          const scope = pickScope(agentId);
          const catalog = await withToolScope(ctx, scope, AbortSignal.timeout(15000), toolSet => toolCatalog(tools, scope, toolSet));
          sendJson(res, 200, { ok: true, agentId: scope?.id, count: catalog.length, tools: catalog, contextProtocol: 'memory-request-v1', taskRoundLimit: null, contextUi: 'rolling-meter-v2', contextWindow: CONTEXT_WINDOW, hostCompaction: 'bounded-checkpoint-v1' });
        } catch (error) { sendJson(res, 400, { ok: false, error: error.message }); }
      },
    });

    // ADB_FORWARD_AUTOSTART_V1：前端「连接 EAgent」先打这个，把 adb 转发补上。
    const offAdb = safeRegister({
      kind: 'exact',
      path: '/api/eagent/adb',
      handler: async (req, res) => {
        try {
          if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: '只支持 POST' }); return; }
          const body = await readJsonBody(req).catch(() => ({}));
          sendJson(res, 200, await ensureAdbForward(body && body.target));
        } catch (error) {
          sendJson(res, 200, { ok: false, reason: 'error', message: String((error && error.message) || error) });
        }
      },
    });

    const offTool = safeRegister({
      kind: 'exact',
      path: TOOL_ROUTE,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: '只支持 POST' });
          return;
        }
        const body = await readJsonBody(req);
        if (!body || typeof body.name !== 'string' || !body.name) {
          sendJson(res, 400, { ok: false, error: '请求体必须是 {name, arguments}' });
          return;
        }
        const args = body.arguments && typeof body.arguments === 'object' ? body.arguments : {};
        const controller = new AbortController();
        const onClose = () => { if (!res.writableEnded) controller.abort(); };
        res.on('close', onClose);
        try {
          const scope = pickScope(body.agentId);
          await withToolScope(ctx, scope, controller.signal, async toolSet => {
          const catalog = toolCatalog(tools, scope, toolSet);
          if (body.name === '__skills') {
            if (!catalog.some((entry) => entry.name === 'skill')) throw new Error('当前会话未启用 skill 工具');
            const skills = ctx.get('skills');
            if (!skills) throw new Error('DSH skills 服务未加载');
            const cwd = scope ? await ctx.get('workingDirectory').ensure(scope, controller.signal) : undefined;
            const summaries = await skills.list({ cwd, scope, signal: controller.signal });
            const query = String(args.q || '').toLowerCase();
            const entries = summaries.filter((entry) => entry.invocation?.modelInvocable === true)
              .filter((entry) => !query || `${entry.name} ${entry.description}`.toLowerCase().includes(query))
              .map((entry) => ({ name: entry.name, description: entry.description }));
            const offset = Math.max(0, Number(args.offset) || 0);
            const limit = Math.max(1, Math.min(100, Number(args.limit) || 30));
            sendJson(res, 200, { ok: true, text: JSON.stringify({ total: entries.length, offset, skills: entries.slice(offset, offset + limit), nextOffset: offset + limit < entries.length ? offset + limit : null }) });
            return;
          }
          if (body.name === '__tools') {
            sendJson(res, 200, { ok: true, text: JSON.stringify(catalog) });
            return;
          }
          // 元查询：__schema 拿单个工具的参数表，__search 按关键词找工具。
          if (body.name === '__schema') {
            const hit = catalog.find((t) => t.name === String(args.name || ''));
            sendJson(res, 200, {
              ok: true,
              name: args.name || '',
              text: hit ? JSON.stringify(hit.parameters, null, 2) : `没有找到工具 ${args.name || ''}`,
            });
            return;
          }
          if (body.name === '__search') {
            const q = String(args.q || '').toLowerCase();
            const hits = catalog.filter(
              (t) => !q || t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q),
            );
            sendJson(res, 200, {
              ok: true,
              name: '__search',
              text: hits.map((t) => `- ${t.name}: ${t.description}`).join('\n') || '没有匹配的工具',
            });
            return;
          }

          if (!scope) throw new Error('需要有效 DSH 会话，请在会话中选择 EAgent 模型');
          if (!catalog.some((entry) => entry.name === body.name)) throw new Error(`当前会话不可调用工具：${body.name}`);
          // EAGENT_TOOL_EXECUTE_COMPAT_V1：新版 dsh-tools（0.2.x）execute(exec) 是单执行接口
          // （字段 name/arguments/agent/signal/callId，返回单 result 对象），旧版是批接口
          // execute({calls:[{id,name,arguments}],agent,signal}) 返回 {results:[{result}]}。
          // 用 tools.resolve 是否存在判定：新版已删除 resolve，旧版保留。
          const newTools = typeof tools.resolve !== 'function';
          const result = await ctx.get('agents').withInitiator(scope, () => newTools
            ? tools.execute({
                name: body.name,
                arguments: args,
                agent: scope,
                callId: `eagent-${Date.now()}`,
                // signal 必须给：执行管线与 guard 会读 signal.aborted，缺了直接抛
                // TypeError: Cannot read properties of undefined (reading 'aborted')
                signal: controller.signal,
              })
            : tools.execute({
                calls: [{ id: `eagent-${Date.now()}`, name: body.name, arguments: JSON.stringify(args) }],
                agent: scope,
                signal: controller.signal,
              }));
          const legacyResults = result && Array.isArray(result.results) ? result.results : null;
          const inner = legacyResults ? (legacyResults[0] ? legacyResults[0].result || {} : null) : (result || {});
          if (!inner) {
            sendJson(res, 200, { ok: false, error: `工具 ${body.name} 没有返回结果` });
            return;
          }
          const ok = !inner.isError;
          const content = inner.content || [];
          const images = await encodedImages(content, ctx.get('attachments'), controller.signal);
          sendJson(res, 200, {
            ok,
            name: body.name,
            isError: !!inner.isError,
            error: inner.isError ? contentToText(content) : undefined,
            text: contentToText(content),
            images,
            meta: inner.meta || null,
          });
          });
        } catch (e) {
          // 工具批执行失败时 DSH 抛 ToolBatchExecutionError，真正原因在 cause 里。
          const parts = [String((e && e.message) || e)];
          const cause = e && (e.cause || e.error);
          if (cause) {
            const text = String((cause && cause.message) || cause);
            if (text && text !== parts[0]) parts.push('原因：' + text);
          }
          const partial = e && e.result && Array.isArray(e.result.results) ? e.result.results : [];
          const texts = partial.map((r) => contentToText(r && r.content)).filter(Boolean);
          if (texts.length > 0) parts.push('结果：' + texts.join('\n'));
          sendJson(res, 200, { ok: false, error: '执行失败：' + parts.join(' | ') });
        } finally { res.off('close', onClose); }
      },
    });

    // 心跳：桥接重启、端口变化都能自愈。
    let timer = null;
    const beat = () => {
      const port = Number(webServer.port) || 0;
      if (port > 0) announceToBridge(port, toolCatalog(tools, pickScope()));
    };
    beat();
    timer = setInterval(beat, ANNOUNCE_MS);

    return () => {
      if (timer) clearInterval(timer);
      try {
        offTools();
        offTool();
        offSession();
      } catch {
        /* 卸载失败不影响退出 */
      }
    };
  }, 'eagent-ui: dsh tool channel');
}

/* ------------------------------------------------------------------ */
/* EAGENT_EXIT_API_V1：eagent 自己的出口池管理接口                      */
/*                                                                    */
/* 和官方 dsh-opencode-bridge 的 /api/opencode-bridge-proxies/* 完全    */
/* 独立 —— 那个接口管的是「官方插件自己的代理池」，这里的接口管的是    */
/* eagent 自己 bridge 站点 + WARP 出口池（config.json / .warp）。       */
/* 两个插件不混：读/写/重抽都只碰 eagent 自己的数据。                  */
/* ------------------------------------------------------------------ */
function registerExitApi(ctx) {
  ctx.effect(() => {
    const webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : ctx.webServer;
    if (!webServer || typeof webServer.register !== 'function') return;
    const safeRegister = moduleSafeRegister(webServer);

    // 把一个 WARP 出口的实时快照组装出来（端口 + 隧道活不活 + /64 + 模型状态）。
    const snapshotExits = async () => {
      const running = warpStatus().running || [];
      const st = readExitState();
      const now = Date.now();
      const lock = readRedrawLock();
      const lockedPorts = new Set((lock && Array.isArray(lock.ports) ? lock.ports : []).map(Number));
      const EXIT_STATE_FRESH_MS = 30 * 60 * 1000;
      // seg64 三级兜底：进程内 segOfPort → 批次登记的 segMap → exitIps 缓存。
      const batches = readBatches();
      const segByPort = {};
      for (const slot of ['active', 'standby']) {
        const b = batches[slot];
        const m = (b && b.segMap && typeof b.segMap === 'object') ? b.segMap : {};
        for (const [k, v] of Object.entries(m)) if (v) segByPort[Number(k)] = String(v);
      }
      const exitIpSeg = {};
      if (Array.isArray(exitIps)) {
        for (const e of exitIps) {
          const m = e && /:(\d+)$/.exec(String(e.proxy || ''));
          if (m && e.seg64) exitIpSeg[Number(m[1])] = String(e.seg64);
        }
      }
      const segOf = (p) => String(segOfPort(p) || segByPort[p] || exitIpSeg[p] || '');
      const out = running.map((r) => {
        const p = Number(r.port);
        const rec = st[String(p)];
        const fresh = rec && (now - (rec.at || 0)) < EXIT_STATE_FRESH_MS;
        return {
          port: p,
          proxy: String(r.proxy || `socks5://127.0.0.1:${p}`),
          seg64: segOf(p),
          kind: fresh ? String(rec.kind || 'unknown') : 'stale',
          ms: fresh ? (rec.ms || 0) : 0,
          resetInMs: fresh ? (rec.resetInMs || 0) : 0,
          locked: lockedPorts.has(p),
        };
      });
      const byPort = {};
      if (batches.active) for (const p of batches.active.ports || []) byPort[Number(p)] = 'active';
      if (batches.standby) for (const p of batches.standby.ports || []) byPort[Number(p)] = 'standby';
      for (const x of out) x.batch = byPort[x.port] || '';
      const stat = exitStateStats();
      return {
        total: out.length,
        stat,
        locked: !!(lock && lock.locked),
        lockReason: (lock && lock.reason) || '',
        exits: out,
        batches: {
          active: batches.active ? batches.active.ports : [],
          standby: batches.standby ? batches.standby.ports : [],
        },
      };
    };

    const offList = safeRegister({
      kind: 'exact',
      path: '/api/eagent/exits',
      handler: async (req, res) => {
        if (req.method !== 'GET') { sendJson(res, 405, { ok: false, error: '只支持 GET' }); return; }
        try {
          sendJson(res, 200, { ok: true, ...(await snapshotExits()) });
        } catch (error) {
          sendJson(res, 500, { ok: false, error: String((error && error.message) || error) });
        }
      },
    });

    const offProbe = safeRegister({
      kind: 'exact',
      path: '/api/eagent/exits/probe',
      handler: async (req, res) => {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: '只支持 POST' }); return; }
        const controller = new AbortController();
        const onClose = () => { if (!res.writableEnded) controller.abort(); };
        res.on('close', onClose);
        try {
          // 触发一轮「探测 + 按结果写 exit-state」：先探每个在跑出口的 deepseek 可用性。
          const running = warpStatus().running || [];
          const results = [];
          await Promise.all(running.map(async (r) => {
            const p = Number(r.port);
            const proxy = String(r.proxy || `socks5://127.0.0.1:${p}`);
            const t0 = Date.now();
            let kind = 'network'; let ms = 0; let resetInMs = 0; let detail = '';
            try {
              const pr = await probeTunnelLive(proxy, { timeoutMs: 18000 });
              kind = pr && pr.kind ? pr.kind : 'network';
              ms = (pr && pr.ms) || 0;
              resetInMs = (pr && pr.resetInMs) || 0;
              detail = (pr && pr.detail) || '';
              markExitState(p, { kind, ms, resetInMs });
            } catch (e) { detail = String((e && e.message) || e); markExitState(p, { kind: 'network' }); }
            results.push({ port: p, proxy, kind, ms, resetInMs, detail, seg64: String(segOfPort(p) || '') });
          }));
          results.sort((a, b) => a.port - b.port);
          sendJson(res, 200, { ok: true, results, ...(await snapshotExits()) });
        } catch (error) {
          sendJson(res, 500, { ok: false, error: String((error && error.message) || error) });
        } finally { res.off('close', onClose); }
      },
    });

    const offRedraw = safeRegister({
      kind: 'exact',
      path: '/api/eagent/exits/redraw',
      handler: async (req, res) => {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: '只支持 POST' }); return; }
        const body = await readJsonBody(req);
        const port = Number(body && body.port);
        if (!port) { sendJson(res, 400, { ok: false, error: '需要 {port}' }); return; }
        const controller = new AbortController();
        const onClose = () => { if (!res.writableEnded) controller.abort(); };
        res.on('close', onClose);
        try {
          const r = await runtimeRedrawExit({
            port,
            probeExit: (px) => probeTunnelLive(px, { timeoutMs: 10000 }),
            swapLimit: 10,
            waitMs: 12000,
          });
          sendJson(res, 200, { ok: !!r.ok, ...r });
        } catch (error) {
          sendJson(res, 500, { ok: false, error: String((error && error.message) || error) });
        } finally { res.off('close', onClose); }
      },
    });

    const offLock = safeRegister({
      kind: 'exact',
      path: '/api/eagent/exits/lock',
      handler: async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'POST') { sendJson(res, 405, { ok: false, error: '只支持 GET/POST' }); return; }
        try {
          const lock = readRedrawLock();
          if (req.method === 'POST') {
            const body = await readJsonBody(req).catch(() => ({}));
            if (body && body.clear) {
              const { unlockRedraw } = await import('./lib/warp-egress.js');
              const had = unlockRedraw();
              sendJson(res, 200, { ok: true, cleared: !!had });
              return;
            }
          }
          sendJson(res, 200, { ok: true, lock });
        } catch (error) {
          sendJson(res, 500, { ok: false, error: String((error && error.message) || error) });
        }
      },
    });

    return () => {
      try { offList(); } catch (e) { swallow(e, 'index.js:exitApi offList'); }
      try { offProbe(); } catch (e) { swallow(e, 'index.js:exitApi offProbe'); }
      try { offRedraw(); } catch (e) { swallow(e, 'index.js:exitApi offRedraw'); }
      try { offLock(); } catch (e) { swallow(e, 'index.js:exitApi offLock'); }
    };
  }, 'eagent-ui: exit api');
}

/* Web 控制台 API（WEB_PANEL_API_V1）                                  */
/*                                                                     */
/* dshGo 面板的「连接/断开/诊断、出口 IP 池、代理池管理」全部封装成    */
/* 同源 JSON API，供 client.js 的 Web UI 调用。这样 WSL 网页端不需要   */
/* dshGo 原生界面也能用上安卓版面板的全部功能。                          */
/* ------------------------------------------------------------------ */
function registerWebPanelApi(ctx) {
  ctx.effect(() => {
    const webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : ctx.webServer;
    if (!webServer || typeof webServer.register !== 'function') return;
    const safeRegister = moduleSafeRegister(webServer);

    // 面板全量状态快照：连接状态 + WARP 出口 + 代理池 + 自动注册 + 运行参数。
    // OC_POOL_WEB_V1：账号池面板数据（移动端 dshGo 账号池页 → Web 账号池 tab）。
    const snapshotOcPanel = () => {
      try { syncOcActiveFromGateway(); } catch { /* ignore */ }
      const pool = readOcPool();
      const rows = ocPoolItems();
      const active = (pool.accounts || []).find((a) => a.id === pool.activeId) || null;
      const usable = (pool.accounts || []).filter((a) => String((pool.state[a.id] || {}).kind || '') === 'usable').length;
      const ipResetAt = pool.ipQuotaAt
        ? Number(pool.ipQuotaAt) + (Number(pool.ipQuotaResetInMs) > 0 ? Number(pool.ipQuotaResetInMs) : 60 * 60 * 1000)
        : 0;
      const ipFresh = !!pool.ipQuotaAt && Date.now() < ipResetAt;
      const prog = ocProbeProgress.running
        ? (ocProbeProgress.phase === 'rotating'
          ? '本机出口 IP 被限流 → 请关闭再打开手机热点（WLAN 换 IP 后自动重测）… · '
          : `正在测试账号 ${ocProbeProgress.done}/${ocProbeProgress.total}… · `)
        : '';
      let summary;
      if (!pool.accounts.length) {
        summary = '还没有账号。加一个 opencode.ai 的 API Key，就会以「每个账号一份额度」的方式轮换使用——额度挂在账号上，换 IP 没用。';
      } else {
        const lp = pool.lastProbe;
        let lastNote = '';
        if (lp && !ocProbeProgress.running && !ipFresh) {
          const parts = [`${lp.usable || 0} 个能用`];
          if (lp.quota) parts.push(`${lp.quota} 个额度用完`);
          if (lp.network) parts.push(`${lp.network} 个不通`);
          if (lp.unavailable) parts.push(`${lp.unavailable} 个模型不可用`);
          const mins = Math.max(0, Math.round((Date.now() - Number(lp.at || 0)) / 60000));
          lastNote = `；上次测试 ${lp.total} 个账号：${parts.join('，')}（${mins ? mins + ' 分钟前' : '刚刚'}）`;
        }
        const lr = pool.lastIpRotate;
        if (lr && lr.at && !ocProbeProgress.running && Date.now() - Number(lr.at) < 15 * 60 * 1000) {
          lastNote += lr.ok
            ? `；已自动换出口（${lr.before || '?'} → ${lr.after || '?'}）并重测`
            : `；自动换出口失败：${lr.reason || '未知'}`;
        }
        const head = ipFresh
          ? `共 ${pool.accounts.length} 个账号；本机出口 IP 的 opencode.ai 免费额度被限流（约 ${Math.max(1, Math.round((ipResetAt - Date.now()) / 60000))} 分钟后恢复）—— 免费模型全都 429，换账号没用，要关闭再打开手机热点换出口 IP`
          : `共 ${pool.accounts.length} 个账号，上次测到 ${usable} 个可用`;
        summary = `${prog}${head}${lastNote}`
          + (active ? `；在用：${String(active.label || maskKey(active.key))}` : '')
          + (pool.accounts.length > 1 ? (pool.autoRotate === false ? '；自动轮换已关（只用当前账号）' : '；自动轮换开（额度用完换下一个，循环）') : '');
      }
      let tone = 'info';
      if (pool.accounts.length) {
        if (ocProbeProgress.running) tone = 'info';
        else if (ipFresh) tone = 'warn';
        else tone = usable ? 'good' : 'warn';
      }
      const lastGo = ocGoAuth.last || null;
      return {
        items: rows,
        models: ocModelItems(),
        summary,
        tone,
        autoRotate: pool.autoRotate !== false,
        rotateLabel: '自动轮换：' + (pool.autoRotate === false ? '关' : '开'),
        activeId: active ? active.id : '',
        activeTitle: active ? String(active.email || active.label || maskKey(active.key)) : '',
        ...ocManageData(),
        edit: ocEditId ? { ...ocForm } : null,
        probeRunning: !!ocProbeProgress.running,
        probeProgress: { done: ocProbeProgress.done || 0, total: ocProbeProgress.total || 0, phase: ocProbeProgress.phase || '' },
        goAuth: {
          pendingId: String(ocGoAuth.pendingId || ''),
          polling: !!ocGoAuth.polling,
          last: lastGo ? {
            connected: !!lastGo.connected,
            status: String((lastGo.pending && lastGo.pending.status) || ''),
            userCode: String((lastGo.pending && lastGo.pending.user_code) || ''),
            verificationUrl: String((lastGo.pending && lastGo.pending.verification_url) || ''),
          } : null,
        },
      };
    };

    const snapshotPanel = async () => {
      let st = null;
      try { st = await (await loopbackFetch(`${readBridgeUrl()}/status`, {}, { fetcher: globalThis.fetch, attempts: 1 })).json(); } catch (_) {}
      const connected = !!(st && st.ok && st.cdp);
      const siteName = (st && st.site && (st.site.name || st.site.id)) || '';
      const M = panelModel();
      const wp = warpPanelText();
      const dc = directCheckText();
      const ar = autoRegText();
      const rt = readRuntime();
      const autoCfg = readAutoReg();
      const exits = warpStatus();
      return {
        ok: true,
        connection: {
          connected,
          siteName,
          bridgePort: readBridgeUrl(),
        },
        panel: {
          status: connected ? `EAgent 已连接${siteName ? '（站点 ' + siteName + '）' : ''}` : 'EAgent 未连接',
          statusTone: connected ? 'good' : 'muted',
          warpText: wp.text, warpShort: wp.short, warpTone: wp.tone,
          directText: dc.text, directShort: dc.short, directTone: dc.tone,
          autoRegText: ar.text, autoRegShort: ar.short, autoRegTone: ar.tone,
          poolSummary: M.summary, poolTone: M.summaryTone, pageText: M.pageText, usedText: M.usedText,
          proxyItems: M.items,
          modelHeadText: M.modelHeadText, modelRows: M.modelRows, matrixProgress: M.matrixProgress,
        },
        auto: {
          enabled: autoCfg.enabled !== false,
          every: String(autoCfg.everyMinutes || 0),
          count: String(autoCfg.count || 2),
        },
        rt: (() => { const out = {}; for (const k of Object.keys(rt)) out[k] = String(rt[k]); return out; })(),
        exits: {
          running: (exits.running || []).length,
          available: !!(exits.available),
          accountStats: exits.accountStats || { total: 0, usable: 0 },
        },
        setupAll: {
          running: !!setupAllRunning,
          title: setupAllRunning ? '一键配置（全部组件）中…' : '一键配置（全部组件）',
          trailing: setupAllRunning ? (setupAllProgress || '…') : (setupAllLast ? setupAllLast.short : '装齐依赖并启动'),
          tone: setupAllRunning ? 'info' : (setupAllLast ? (setupAllLast.ok ? 'good' : 'warn') : 'info'),
        },
        oc: snapshotOcPanel(),
        // BACKUP_EXITS_WEB_V1：备用出口 ip 页数据（直连 / 服务器网关 / 静态 socks）
        backup: (() => {
          try {
            const bx = backupExitItems();
            return { items: bx.items, summary: bx.summary, tone: bx.tone, usableCount: bx.usableCount };
          } catch (e) { return { items: [], summary: '备用出口读取失败：' + String((e && e.message) || e), tone: 'warn', usableCount: 0 }; }
        })(),
        // RELAY_STATION_WEB_V1：中转站页数据（CLIProxyAPI config.yaml 映射）
        relay: (() => { try { return relayViewData(); } catch (e) { return { relaySummary: '中转站读取失败：' + String((e && e.message) || e), relayTone: 'bad', relayItems: [], relayModels: [], relayModelHead: '', relayDelLabel: '', relay: { type: '', baseUrl: '', models: '', keys: '' } }; } })(),
        log: (() => { try { return readBridgeLog(40).slice().reverse().join('\n') || '（空）'; } catch { return '（读不到）'; } })(),
      };
    };

    const offPanel = safeRegister({
      kind: 'exact',
      path: '/api/eagent/panel',
      handler: async (req, res) => {
        if (req.method !== 'GET') { sendJson(res, 405, { ok: false, error: '只支持 GET' }); return; }
        try { sendJson(res, 200, await snapshotPanel()); }
        catch (error) { sendJson(res, 500, { ok: false, error: String((error && error.message) || error) }); }
      },
    });

    // 动作分发：connect / disconnect / diagnose / warpSetup / warpStart / warpStop / warpAutoNow / checkDirect / saveProxy / clearProxy / pinProxy / removeProxy / importProxyPaste / rtSave / rtReset / warpAutoSet
    const offAction = safeRegister({
      kind: 'exact',
      path: '/api/eagent/panel/action',
      handler: async (req, res) => {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: '只支持 POST' }); return; }
        const body = await readJsonBody(req);
        if (!body || typeof body.action !== 'string') { sendJson(res, 400, { ok: false, error: '需要 {action}' }); return; }
        const a = body.action;
        const arg = body.arg;
        try {
          const reply = (payload) => sendJson(res, 200, { ok: true, ...payload });

          if (a === 'connect') {
            // 连接自愈链：adb 转发 → 桥接启动（同源代理会自动拉起桥接）
            try {
              await loopbackFetch(`${readBridgeUrl()}/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
              reply({ toast: 'EAgent 已启动' });
            } catch (e) {
              reply({ toast: '启动失败：' + String((e && e.message) || e).slice(0, 80) });
            }
            return;
          }
          if (a === 'disconnect') {
            try {
              await loopbackFetch(`${readBridgeUrl()}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
              reply({ toast: '已断开 EAgent' });
            } catch (e) {
              reply({ toast: '断开失败：' + String((e && e.message) || e).slice(0, 80) });
            }
            return;
          }
          if (a === 'diagnose') {
            const steps = [];
            const push = (label, status, detail) => steps.push({ label, status, detail: detail || '' });
            // WSL 版诊断链路：CDP 转发 → 桥接服务 → 浏览器 CDP（不查手机 ADB）
            push('CDP 转发', 'current', `检查 ${readCdpPort()} 端口…`);
            let fwdOk = await probeHostPort('127.0.0.1', readCdpPort());
            if (fwdOk) push('CDP 转发', 'done', `127.0.0.1:${readCdpPort()} 通`);
            else push('CDP 转发', 'failed', `${readCdpPort()} 端口不通`);
            push('桥接服务', 'current', '检查桥接…');
            let st = null;
            try { st = await (await loopbackFetch(`${readBridgeUrl()}/status`, {}, { fetcher: globalThis.fetch, attempts: 1 })).json(); } catch (_) {}
            if (!st || st.ok === false) push('桥接服务', 'failed', '桥接没在跑');
            else push('桥接服务', 'done', `${readBridgeUrl()} 在跑`);
            push('浏览器 CDP', 'current', '检查浏览器…');
            if (st && st.cdp) push('浏览器 CDP', 'done', `已连上（站点 ${(st.site && (st.site.name || st.site.id)) || '?'}）`);
            else push('浏览器 CDP', 'failed', '浏览器没连上');
            const okAll = fwdOk && !!(st && st.ok && st.cdp);
            reply({
              steps,
              summary: okAll ? '全部正常，可以开始使用' : '有环节不通，点「连接」自动修复',
              tone: okAll ? 'good' : 'warn',
            });
            return;
          }
          if (a === 'setupAll') {
            if (setupAllRunning) { reply({ toast: '一键配置还在跑，稍等', refresh: true }); return; }
            if (warpRunning) { reply({ toast: `「${warpAction}」还在跑，稍等`, refresh: true }); return; }
            setupAllRunning = true;
            setupAllProgress = '开始…';
            setupAllLast = null;
            void (async () => {
              try {
                await runAllSetup();
              } catch (e) {
                setupAllLast = { at: Date.now(), ok: false, failed: ['总流程'], lines: [], short: '失败：' + String((e && e.message) || e).slice(0, 40) };
                setupAllNote('异常：' + String((e && e.message) || e).slice(0, 120));
              } finally {
                setupAllRunning = false;
                setupAllProgress = '';
              }
            })();
            reply({ toast: '已开始全部组件一键配置，看这一行进度', refresh: true });
            return;
          }
          if (a === 'warpSetup') {
            if (warpRunning) { reply({ toast: `「${warpAction}」还在跑，稍等` }); return; }
            warpRunning = true;
            warpAction = '一键配置';
            warpProgress = '准备组件…';
            (async () => {
              try {
                const bin = await ensureWarpBin({ onLog: (e) => { if (e && e.kind) warpProgress = e.kind === 'download' ? '下载组件…' : String(e.text || e.kind); } });
                if (!bin.ok) {
                  const why = (bin.errors || [])[0] || '网络不通';
                  lastWarpRun = { at: Date.now(), ok: false, error: `组件下载失败：${why}` };
                  return;
                }
                warpProgress = '停掉上一轮…';
                await startFreshRound('一键配置');
                warpProgress = '注册账号…';
                const r = await bootstrapWarp({
                  want: 2,
                  probeExit: (proxy) => probeProxy(proxy, { timeoutMs: 18000 }),
                  onLog: (e) => {
                    if (!e || !e.kind) return;
                    if (e.kind === 'step') warpProgress = String(e.text || e.step || '');
                    else if (e.kind === 'redraw' || e.kind === 'seg-dup') warpProgress = `重抽额度桶（第 ${e.attempt} 次）…`;
                    else if (e.kind === 'usable') warpProgress = '验通一条通道…';
                  },
                });
                if (!r.ok) {
                  lastWarpRun = { at: Date.now(), ok: false, error: r.error || '配置失败' };
                  return;
                }
                mergeWarpIntoPool();
                const s2 = warpAccountStats();
                lastWarpRun = { at: Date.now(), ok: true, text: `${r.exits.length} 条通道能出字 · 账号池 ${s2.usable}/${s2.total}` };
              } catch (e) {
                lastWarpRun = { at: Date.now(), ok: false, error: String((e && e.message) || e) };
              } finally {
                warpRunning = false;
                warpAction = '';
                warpProgress = '';
              }
            })();
            reply({ toast: '已开始一键配置（约 20~60 秒）', refresh: true });
            return;
          }
          if (a === 'warpStart') {
            if (warpRunning) { reply({ toast: `「${warpAction}」还在跑，稍等` }); return; }
            (async () => {
              const list = await runWarpExits();
              if (!list) return;
              const ok = list.filter((x) => x.ready);
              for (const x of list) if (!x.ready && x.port) await stopWarpExit(x.port);
              if (!ok.length) return;
              mergeWarpIntoPool();
            })().catch(() => {});
            reply({ toast: '已开始起通道（约 1~3 分钟）', refresh: true });
            return;
          }
          if (a === 'warpStop') {
            (async () => {
              const n = await stopAllWarpExits();
              const cur = readBridgeProxies();
              const keep = cur.filter((p) => !/^socks5:\/\/127\.0\.0\.1:(27[5-9]\d\d|28\d\d)$/.test(p));
              if (keep.length !== cur.length) writeBridgeProxies(keep);
              sendJson(res, 200, { ok: true, toast: n ? `已关掉 ${n} 个出口` : '没有在跑的出口', refresh: true });
            })().catch(() => sendJson(res, 200, { ok: true, toast: '关出口失败' }));
            return;
          }
          if (a === 'warpAutoNow') {
            if (warpRunning || autoRegRunning()) { reply({ toast: '正在补，稍等' }); return; }
            writeAutoReg({ lastRunAt: 0 });
            const r = await autoRegTick({ probeExit: (proxy) => probeProxy(proxy, { timeoutMs: 18000 }) });
            if (!r.ran) {
              if (r.reason === 'disabled' || r.reason === 'off') { reply({ toast: '自动注册关着，先打开开关' }); return; }
              reply({ toast: '这次没跑起来' });
              return;
            }
            if (r.error) { reply({ toast: r.error }); return; }
            reply({ toast: r.msg || '补完了' });
            return;
          }
          if (a === 'checkDirect') {
            const r = await checkDirectEgress();
            if (!r) { reply({ toast: '正在测，稍等' }); return; }
            const kindText = r.ok ? '本机直连能用' : '本机直连不能用';
            reply({ toast: `${kindText} · ${r.ms}ms` });
            return;
          }
          if (a === 'saveProxy') {
            const host = String((arg && arg.host) || '').trim();
            const port = Number((arg && arg.port) || 0);
            if (!host) { reply({ toast: '请填写出口地址' }); return; }
            const hostPort = (port && !/:\d+$/.test(host)) ? `${host}:${port}` : host;
            const entry = buildProxyEntry('', hostPort);
            if (!entry) { reply({ toast: '协议或地址无效' }); return; }
            const exist = readBridgeProxies();
            const dup = exist.includes(entry);
            const next = [entry, ...exist.filter((p) => p !== entry)];
            writeBridgeProxies(next);
            writeRecentProxies([entry]);
            reply({ toast: dup ? '已在列表里，已提到第 1 条' : '已添加出口 IP（排在第 1 条）', refresh: true });
            return;
          }
          if (a === 'clearProxy') {
            const n = await stopAllWarpExits().catch(() => 0);
            writeBridgeProxies([]);
            try { writePinnedProxy(''); } catch { /* ignore */ }
            try { probeCache = {}; writeProbeCache(); } catch { /* ignore */ }
            reply({ toast: n ? `已清空出口池，关掉 ${n} 条通道` : '已清空出口池（清空后无法发送）', refresh: true });
            return;
          }
          if (a === 'pinProxy') {
            const proxy = String((arg && arg.proxy) || '').trim();
            if (!proxy) { reply({ toast: '没拿到这条出口 IP' }); return; }
            if (readPinnedProxy() === proxy) {
              writePinnedProxy('');
              reply({ toast: '已取消，之后自动换出口', refresh: true });
            } else {
              writePinnedProxy(proxy);
              enqueueUrgentMatrix(proxy);
              reply({ toast: '已切到这条，正在测它的模型', refresh: true });
            }
            return;
          }
          if (a === 'removeProxy') {
            const proxy = String((arg && arg.proxy) || '').trim();
            const list = readBridgeProxies();
            const at = proxy ? list.indexOf(proxy) : -1;
            if (at < 0) { reply({ toast: '这条出口 IP 已经不在列表里了' }); return; }
            list.splice(at, 1);
            writeBridgeProxies(list);
            const cache = readProbeCache();
            delete cache[proxy];
            probeCache = cache;
            writeProbeCache();
            reply({ toast: '已删掉这条出口 IP', refresh: true });
            return;
          }
          if (a === 'importProxyPaste') {
            const text = String((arg && arg.text) || '');
            if (!text.trim()) { reply({ toast: '先粘贴出口 IP 列表' }); return; }
            const parsed = parseProxySource(text, 'paste.txt');
            const segAdded = noteImportedSegs(parsed.segments || []);
            const merged = mergeBridgeProxies(parsed.proxies);
            const segText = segAdded ? `，登记了 ${segAdded} 个 /64 段` : '';
            if (!merged.added && !segAdded) { reply({ toast: `没有新的出口 IP（重复/无效 ${merged.dupe + parsed.skipped} 个）` }); return; }
            reply({ toast: `已导入 ${merged.added} 个出口 IP${segText}`, refresh: true });
            return;
          }
          if (a === 'warpAutoSet') {
            const every = Number((arg && arg.every) || 0);
            const count = Number((arg && arg.count) || 2);
            const rawEnabled = (arg && arg.enabled);
            const prevAuto = readAutoReg();
            const enabled = (rawEnabled === undefined || rawEnabled === null)
              ? prevAuto.enabled !== false
              : !(rawEnabled === false || rawEnabled === 'false' || rawEnabled === 0 || rawEnabled === '0' || rawEnabled === 'off');
            writeAutoReg({ enabled, everyMinutes: every, count, lastRunAt: enabled && every ? Date.now() : 0, lastResult: '' });
            if (!enabled) { reply({ toast: '已关闭自动注册', refresh: true }); return; }
            if (!every) { reply({ toast: '已保存（间隔为关闭，不会自动跑）', refresh: true }); return; }
            reply({ toast: `已开启：每 ${every} 分钟攒 ${count} 个能用的出口`, refresh: true });
            return;
          }
          if (a === 'rtSave') {
            const patch = {};
            const vals = (arg && arg.rt) || {};
            for (const key of Object.keys(RUNTIME_FIELDS)) {
              const raw = vals[key];
              if (raw === undefined || raw === null) continue;
              if (raw === '') {
                if (RUNTIME_FIELDS[key] && RUNTIME_FIELDS[key].type === 'toggle') continue;
                const f0 = RUNTIME_FIELDS[key];
                patch[key] = Number(f0 && f0.min) || 0;
                continue;
              }
              const f = RUNTIME_FIELDS[key];
              if (f && f.type === 'toggle') {
                const on = !(raw === false || raw === 0 || raw === '0' || raw === 'false' || raw === 'off');
                patch[key] = on ? 1 : 0;
                continue;
              }
              const n = Number(raw);
              if (Number.isFinite(n)) patch[key] = n;
            }
            if (!Object.keys(patch).length) { reply({ toast: '没有改动' }); return; }
            const before = readRuntime();
            const after = writeRuntime(patch);
            const changed = Object.keys(patch).filter(k => before[k] !== after[k]);
            if (!changed.length) { reply({ toast: '保存了，和原来一样' }); return; }
            reply({ toast: `已保存 ${changed.length} 项，下次刷新生效`, refresh: true });
            return;
          }
          if (a === 'rtReset') {
            resetRuntime();
            reply({ toast: '已恢复默认参数', refresh: true });
            return;
          }
          // —— 账号池动作（OC_POOL_WEB_V1：移植 dshGo 面板的账号池功能）——
          if (a === 'ocUseModel') {
            const model = String((arg && arg.model) || '').trim();
            if (!model) { reply({ toast: '没拿到模型名' }); return; }
            try {
              const cfgPath = path.join(PLUGIN_DIR, 'config.json');
              const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
              const site = (cfg.sites || []).find((x) => x && x.id === 'eagent-pool');
              if (!site) { reply({ toast: '找不到 EAgent 账号池 站点' }); return; }
              site.model = model;
              fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 1));
              reply({ toast: '已切到 ' + model, refresh: true });
            } catch (e) { reply({ toast: '切换失败：' + String((e && e.message) || e).slice(0, 40) }); }
            return;
          }
          if (a === 'ocCopyKey') {
            const pool = readOcPool();
            const acc = pool.accounts.find((x) => x.id === pool.activeId) || pool.accounts[0] || null;
            if (!acc || !acc.key) { reply({ toast: '账号池里还没有 Key' }); return; }
            reply({ key: String(acc.key), toast: '已复制 ' + (acc.email || acc.label || '当前账号') + ' 的完整 Key' });
            return;
          }
          if (a === 'ocOpenAuth') {
            reply({ url: 'https://opencode.ai/auth', toast: '已打开 opencode.ai 登录页' });
            return;
          }
          if (a === 'ocGoLogin') {
            try {
              const j = await ocAdminFetch('/api/go/auth/start', { method: 'POST', body: {}, timeoutMs: 8000 });
              if (!j || !j.pending || !j.pending.verification_url) { reply({ toast: '发起失败：网关未就绪' }); return; }
              ocGoAuth.pendingId = String(j.pending.id || '');
              ocGoAuth.last = j;
              ocGoAuthStartPolling();
              const url = String(j.pending.verification_url);
              const code = String(j.pending.user_code || '');
              reply({ url, code, toast: code ? ('授权代码 ' + code + '；已打开授权链接') : '已打开授权链接，登录 opencode' });
            } catch (e) { reply({ toast: '发起失败：' + String((e && e.message) || e).slice(0, 40) }); }
            return;
          }
          if (a === 'ocGoQuota') {
            try {
              const q = await ocAdminFetch('/api/model-quotas', { method: 'GET', timeoutMs: 8000 });
              if (!q) { reply({ toast: '读取失败：网关未就绪' }); return; }
              const line = (q.accounts && q.accounts.length)
                ? ('账号 ' + q.accounts.length + ' 个' + (q.scope ? ' · ' + q.scope : ''))
                : ('模型 ' + (q.catalog && q.catalog.exposed) + ' 个可见' + (q.note ? '；额度由上游共享' : ''));
              reply({ toast: line, quota: q, refresh: true });
            } catch (e) { reply({ toast: '读取失败：' + String((e && e.message) || e).slice(0, 40) }); }
            return;
          }
          if (a === 'ocAdd') {
            const email = String((arg && arg.email) || '').trim();
            const key = String((arg && arg.key) || '').trim();
            const label = String((arg && arg.label) || '').trim();
            const pool = readOcPool();
            if (ocEditId) {
              const acc = pool.accounts.find((x) => x.id === ocEditId);
              if (!acc) { ocEditId = ''; ocResetForm(); reply({ toast: '这个账号已经不在池子里了', refresh: true }); return; }
              if (key && pool.accounts.some((x) => x.id !== acc.id && x.key === key)) { reply({ toast: '这个 key 已经在别的账号上了' }); return; }
              acc.email = email;
              acc.label = label;
              if (key && key !== acc.key) {
                acc.key = key;
                if (pool.state) delete pool.state[acc.id];
              }
              acc.updatedAt = Date.now();
              writeOcPool(pool);
              if (pool.activeId === acc.id) applyOcPoolActive();
              const name = ocAccName(acc);
              ocEditId = '';
              ocResetForm();
              reply({ toast: '已保存修改：' + name.slice(0, 20), refresh: true });
              return;
            }
            if (!key) { reply({ toast: '请先填 API Key' }); return; }
            if (pool.accounts.some((x) => String(x.key || '').trim() === key)) { reply({ toast: '这个 key 已经在池子里了' }); return; }
            const id = 'k' + Date.now().toString(36);
            pool.accounts.push({ id, label: label || email || ('账号 ' + (pool.accounts.length + 1)), email, key, addedAt: Date.now() });
            const first = !pool.activeId;
            if (first) { pool.activeId = id; pool.activeLockAt = Date.now(); }
            writeOcPool(pool);
            applyOcPoolActive();
            ocSelId = id;
            ocResetForm();
            reply({ toast: first ? '已加入并切到这个账号' : '已加入账号池（额度用完会自动换到它）', refresh: true });
            return;
          }
          if (a === 'ocSwitch' || a === 'ocOpenAccount') {
            const id = String((arg && arg.id) || '');
            if (!id) { reply({ toast: '缺少账号 id' }); return; }
            const pool = readOcPool();
            const acc = pool.accounts.find((x) => x.id === id);
            if (!acc) { reply({ toast: '账号不存在' }); return; }
            ocSelId = id;
            ocEditId = '';
            ocDelArmed = '';
            ocResetForm();
            pool.activeId = id;
            pool.activeLockAt = Date.now();
            writeOcPool(pool);
            const r = applyOcPoolActive();
            reply(r && r.ok
              ? { toast: '已切到 ' + ocAccName(acc).slice(0, 20) + '，状态「在用」', refresh: true }
              : { toast: '切换失败：' + String((r && r.error) || '未知') });
            return;
          }
          if (a === 'ocEditSel') {
            const pool = readOcPool();
            const acc = pool.accounts.find((x) => x.id === ocSelId);
            if (!acc) { reply({ toast: '先点上面的某个邮箱' }); return; }
            if (ocEditId === acc.id) {
              ocEditId = '';
              ocResetForm();
              reply({ toast: '已取消修改', refresh: true });
              return;
            }
            ocEditId = acc.id;
            ocForm = { email: acc.email || '', key: '', label: acc.label || '' };
            reply({ toast: '已带入「添加」页的表单，去那边改完点「保存修改」', edit: ocForm, refresh: true });
            return;
          }
          if (a === 'ocDelAsk') {
            const pool = readOcPool();
            const acc = pool.accounts.find((x) => x.id === ocSelId);
            if (!acc) { reply({ toast: '先点上面的某个邮箱' }); return; }
            const name = ocAccName(acc).slice(0, 16);
            if (ocDelArmed !== acc.id || Date.now() - ocDelArmedAt > 15000) {
              ocDelArmed = acc.id;
              ocDelArmedAt = Date.now();
              reply({ toast: '再点一次「删除」确认删 ' + name });
              return;
            }
            const wasActive = pool.activeId === acc.id;
            pool.accounts = pool.accounts.filter((x) => x.id !== acc.id);
            if (pool.state) delete pool.state[acc.id];
            if (wasActive) {
              pool.activeId = pool.accounts[0] ? pool.accounts[0].id : '';
              pool.activeLockAt = Date.now();
            }
            writeOcPool(pool);
            if (wasActive) applyOcPoolActive();
            ocSelId = '';
            ocEditId = '';
            ocDelArmed = '';
            ocResetForm();
            const tail = wasActive ? (pool.accounts.length ? '，已切到下一个' : '，池子空了') : '';
            reply({ toast: '已删除 ' + name + tail, refresh: true });
            return;
          }
          if (a === 'ocCopySelEmail') {
            const pool = readOcPool();
            const acc = pool.accounts.find((x) => x.id === ocSelId);
            if (!acc) { reply({ toast: '先点上面的某个邮箱' }); return; }
            const email = String(acc.email || '').trim();
            if (!email) { reply({ toast: '这个账号没记邮箱' }); return; }
            reply({ copy: email, toast: '已复制邮箱' });
            return;
          }
          if (a === 'ocCopySelKey') {
            const pool = readOcPool();
            const acc = pool.accounts.find((x) => x.id === ocSelId);
            if (!acc) { reply({ toast: '先点上面的某个邮箱' }); return; }
            if (!acc.key) { reply({ toast: '这个账号没有 key' }); return; }
            reply({ copy: String(acc.key), toast: '已复制 API Key' });
            return;
          }
          if (a === 'ocTest') {
            const r0 = applyOcPoolActive();
            if (!r0 || !r0.ok) { reply({ toast: '切换失败：' + String((r0 && r0.error) || '未知') }); return; }
            try {
              await new Promise((res) => setTimeout(res, 2000));
              const site = readSites().find((x) => String(x.kind || '').toLowerCase() === 'bridge') || {};
              const model = String(site.model || '').trim() || DEFAULT_BRIDGE_MODELS[0];
              const pr = await probeProxyModel(site, null, model, { timeoutMs: 20000 });
              const pool = readOcPool();
              const id = pool.activeId || (pool.accounts[0] && pool.accounts[0].id);
              if (id) {
                pool.state[id] = { kind: pr.kind === 'ok' ? 'usable' : pr.kind, ms: pr.ms, resetInMs: pr.resetInMs || 0, at: Date.now() };
                writeOcPool(pool);
              }
              const text = pr.ok ? '这个账号能出字' : (pr.kind === 'quota' ? '额度用完' : '不通');
              reply({ toast: text + ' · ' + pr.ms + 'ms', refresh: true });
            } catch (e) { reply({ toast: '测试失败：' + String((e && e.message) || e).slice(0, 40) }); }
            return;
          }
          if (a === 'ocTestAll') {
            const pool = readOcPool();
            if (!pool.accounts.length) { reply({ toast: '账号池是空的' }); return; }
            if (ocAutoProbeRunning) {
              reply({ toast: `正在测试账号 ${ocProbeProgress.done}/${ocProbeProgress.total || pool.accounts.length}…`, refresh: true });
              return;
            }
            probeOcAccountsAll(0).catch(() => {});
            reply({ toast: `已开始测试 ${pool.accounts.length} 个账号（后台跑，约 1 分钟）；若本机出口 IP 被限流会提示关闭再打开手机热点，WLAN 换 IP 后自动重测`, refresh: true });
            return;
          }
          if (a === 'ocToggleRotate') {
            const pool = readOcPool();
            pool.autoRotate = pool.autoRotate === false;
            writeOcPool(pool);
            const r = applyOcPoolActive();
            if (!r || !r.ok) { reply({ toast: '切换失败：' + String((r && r.error) || '未知') }); return; }
            reply({ toast: pool.autoRotate ? '已开启自动轮换：额度用完换下一个（循环）' : '已关闭自动轮换：只用当前账号', refresh: true });
            return;
          }
          if (a === 'ocPoolExport') {
            try {
              const pool = readOcPool();
              const accounts = (pool.accounts || [])
                .filter((x) => x && String(x.key || '').trim())
                .map((x) => ({ email: String(x.email || ''), label: String(x.label || ''), key: String(x.key || ''), addedAt: Number(x.addedAt) || 0 }));
              const payload = { v: 1, kind: 'eagent-opencode-accounts', exportedAt: Date.now(), count: accounts.length, accounts };
              const stamp = exportStamp();
              const fileName = 'eagent-opencode-accounts-' + stamp + '.json';
              let saved = '';
              try {
                const dir = path.join(PLUGIN_DIR, '.warp', 'exports');
                fs.mkdirSync(dir, { recursive: true });
                saved = path.join(dir, fileName);
                fs.writeFileSync(saved, JSON.stringify(payload, null, 1));
              } catch { saved = ''; }
              reply({ text: JSON.stringify(payload), filename: fileName, count: accounts.length, toast: `已导出 ${accounts.length} 个邮箱账号` + (saved ? `（已另存 ${saved}）` : '') });
            } catch (e) { reply({ toast: '导出失败：' + String((e && e.message) || e).slice(0, 40) }); }
            return;
          }
          if (a === 'ocPoolImportText') {
            const texts = [];
            if (arg && Array.isArray(arg.texts)) for (const t of arg.texts) texts.push(String(t == null ? '' : t));
            else if (arg && typeof arg.text === 'string') texts.push(arg.text);
            if (!texts.length) { reply({ toast: '没有收到导入内容' }); return; }
            let added = 0;
            let skipped = 0;
            let bad = 0;
            for (const t of texts.slice(0, 8)) {
              const r = importOcAccountsFromText(t);
              if (r.error) { bad += 1; continue; }
              added += r.added;
              skipped += r.skipped + r.invalid;
            }
            if (!added && !skipped) { reply({ toast: `没有可导入的邮箱账号${bad ? '（文件不是 JSON）' : ''}` }); return; }
            reply({ toast: `已导入 ${added} 个邮箱账号${skipped + bad ? `，跳过 ${skipped + bad}` : ''}`, refresh: true });
            return;
          }
          // —— 备用出口 ip（BACKUP_EXITS_WEB_V1）——
          if (a === 'probeBackup') {
            const list = backupExitDescriptors();
            let ok = 0;
            const failed = [];
            let cursor = 0;
            const worker = async () => {
              for (;;) {
                const d = list[cursor++];
                if (!d) return;
                try {
                  const r = await probeOneExit(d.id);
                  if (r.kind === 'usable') ok += 1;
                  else failed.push(d.label + '：' + (BACKUP_KIND_TEXT[r.kind] || r.kind || '未知'));
                } catch (e) { failed.push(d.label + '：' + String((e && e.message) || e).slice(0, 20)); }
              }
            };
            await Promise.all([worker(), worker(), worker(), worker()]);
            const tail = failed.length ? ' · 不行：' + failed.slice(0, 2).join('、') : '';
            reply({ toast: ('可用 ' + ok + '/' + list.length + tail).slice(0, 120), refresh: true });
            return;
          }
          if (a === 'probeOne') {
            const id = String((arg && arg.id) || '');
            if (!id) { reply({ toast: '没认出这条通道' }); return; }
            try {
              const r = await probeOneExit(id);
              reply({ toast: (BACKUP_KIND_TEXT[r.kind] || r.kind || '未知') + (r.ms ? ' · ' + r.ms + 'ms' : ''), refresh: true });
            } catch (e) { reply({ toast: '探测失败：' + String((e && e.message) || e).slice(0, 40) }); }
            return;
          }
          if (a === 'copyBackup') {
            try {
              const bx = backupExitItems();
              const lines = [bx.summary];
              for (const it of bx.items) lines.push('- ' + it.title + ' · ' + (it.trailing || '') + (it.subtitle ? ' · ' + it.subtitle : ''));
              reply({ copy: lines.join('\n').slice(0, 8000), toast: '已复制通道清单' });
            } catch (e) { reply({ toast: '复制失败：' + String((e && e.message) || e).slice(0, 40) }); }
            return;
          }
          if (a === 'exitRedraw') {
            const port = Number((arg && arg.port) || 0);
            if (!port) { reply({ toast: '这条没有可重抽的端口' }); return; }
            try {
              const r = await runtimeRedrawExit({
                port,
                probeExit: (px) => probeProxy(px, { timeoutMs: 12000 }),
                swapLimit: 10,
                waitMs: 12000,
              });
              const kind = String((r && r.kind) || '');
              reply({ toast: r && r.ok ? ('已换新出口 · ' + (kind || '可用')) : ('重抽未成功 · ' + (kind || '未知')), refresh: true });
            } catch (e) { reply({ toast: '重抽失败：' + String((e && e.message) || e).slice(0, 60) }); }
            return;
          }
          // —— WARP 账号导出 / 导入（相机路径 /sdcard 在 WSL 不可用，改成浏览器下载 + .warp/exports）——
          if (a === 'warpAccExport') {
            try {
              const dir = path.join(PLUGIN_DIR, '.warp', 'accounts');
              const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')) : [];
              const accounts = [];
              for (const f of names) {
                try {
                  const cfg = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
                  if (cfg && cfg.private_key) accounts.push(cfg);
                } catch { /* skip bad file */ }
              }
              const payload = { v: 1, kind: 'eagent-warp-accounts', exportedAt: Date.now(), count: accounts.length, accounts };
              const stamp = exportStamp();
              const fileName = 'eagent-warp-accounts-' + stamp + '.json';
              let saved = '';
              try {
                const outDir = path.join(PLUGIN_DIR, '.warp', 'exports');
                fs.mkdirSync(outDir, { recursive: true });
                saved = path.join(outDir, fileName);
                fs.writeFileSync(saved, JSON.stringify(payload, null, 1));
              } catch { saved = ''; }
              reply({ text: JSON.stringify(payload), filename: fileName, count: accounts.length, toast: `已导出 ${accounts.length} 个 WARP 账号` + (saved ? `（已另存 ${saved}）` : '') });
            } catch (e) { reply({ toast: '导出失败：' + String((e && e.message) || e).slice(0, 40) }); }
            return;
          }
          if (a === 'warpAccImportText') {
            const texts = [];
            if (arg && Array.isArray(arg.texts)) for (const t of arg.texts) texts.push(String(t == null ? '' : t));
            else if (arg && typeof arg.text === 'string') texts.push(arg.text);
            if (!texts.length) { reply({ toast: '没有收到导入内容' }); return; }
            let configs = [];
            let bad = 0;
            for (const t of texts.slice(0, 8)) {
              try {
                const parsed = parseWarpAccountBundle(t);
                configs = configs.concat(parsed.accounts || []);
                bad += parsed.skipped || 0;
              } catch { bad += 1; }
            }
            if (!configs.length) { reply({ toast: `没有可导入的 WARP 账号（无效 ${bad} 个）` }); return; }
            const r = importWarpAccountConfigs(configs);
            const skip = r.skipped + r.invalid + bad;
            reply({ toast: `已导入 ${r.added} 个 WARP 账号${skip ? `，跳过 ${skip}` : ''}`, refresh: true });
            return;
          }
          // —— WARP-WG 双缓冲出口 ——
          if (a === 'warpWgUp') {
            try {
              const r = await ensureWarpWgExits({ count: 8, standby: 4, concurrency: 3, freshRound: true });
              try { startWarpWgCycle(120000, { count: 8, standby: 4 }); } catch { /* ignore */ }
              const fail = r.failed ? `，失败 ${r.failed} 条${r.lastError ? '（' + r.lastError.slice(0, 40) + '）' : ''}` : '';
              reply({ toast: `WARP-WG 在用 ${r.exits.length} 条（新起 ${r.started}，复用 ${r.reused}）+ 备好 ${r.standby} 条${fail}`, refresh: true });
            } catch (e) { reply({ toast: 'WARP-WG 失败：' + String((e && e.message) || e).slice(0, 80) }); }
            return;
          }
          if (a === 'warpWgDown') {
            const n = stopWarpWgExits();
            reply({ toast: `已停 ${n} 条 WARP-WG 出口`, refresh: true });
            return;
          }
          // —— 日志 / 状态复制（COPY_TEXT_V1）——
          if (a === 'refreshLog') { reply({ toast: '已取最新日志', refresh: true }); return; }
          if (a === 'clearBridgeLog') {
            try { clearBridgeLog(); reply({ toast: '日志已清空', refresh: true }); }
            catch (e) { reply({ toast: '清空失败：' + String((e && e.message) || e).slice(0, 40) }); }
            return;
          }
          if (a === 'copyWarpText') {
            try { reply({ copy: warpPanelText().text, toast: '已复制状态' }); }
            catch { reply({ toast: '复制失败' }); }
            return;
          }
          if (a === 'copyPoolSummary') {
            try { reply({ copy: panelModel().summary || '', toast: '已复制提示' }); }
            catch { reply({ toast: '复制失败' }); }
            return;
          }
          if (a === 'copyLog') {
            try {
              let text = readBridgeLog(120).slice().reverse().join('\n') || '（空）';
              if (text.length > 7800) text = text.slice(0, 7800) + '\n…（截断）';
              reply({ copy: text, toast: '已复制日志' });
            } catch { reply({ toast: '复制失败' }); }
            return;
          }
          // —— 模型矩阵探测 ——
          if (a === 'matrixProbe') {
            if (matrixRunning) { reply({ toast: '正在测，稍等一下' }); return; }
            const ps = readBridgeProxies();
            const cache = readProbeCache();
            const livePs = ps.filter((p) => cache[p] && cache[p].ok);
            if (!livePs.length) { reply({ toast: '还没有能连上的出口 IP，先测连接' }); return; }
            const models = DEFAULT_BRIDGE_MODELS.slice(0, 8);
            const targets = livePs.slice(0, 6);
            matrixRunning = 'run';
            (async () => {
              let done = 0;
              let ok = 0;
              let cursor = 0;
              const worker = async () => {
                for (;;) {
                  const proxy = targets[cursor++];
                  if (!proxy) return;
                  const total = targets.length * models.length;
                  await probeOneProxyMatrix(proxy, models, 0, (c) => {
                    done += 1;
                    if (c.ok) ok += 1;
                    lastMatrixRun = { at: Date.now(), done, ok, total };
                  });
                }
              };
              const total = targets.length * models.length;
              await Promise.all([worker(), worker()]);
              lastMatrixRun = { at: Date.now(), done, ok, total };
              matrixRunning = '';
            })().catch(() => { matrixRunning = ''; });
            reply({ toast: `开始测 ${targets.length} 条代理 × ${models.length} 个模型` });
            return;
          }
          if (a === 'matrixProbeCell') {
            const proxy = String((arg && arg.proxy) || '');
            const model = String((arg && arg.model) || '');
            if (!proxy || !model) { reply({ toast: '没拿到这一格' }); return; }
            if (matrixRunning) { reply({ toast: '正在测，稍等一下' }); return; }
            matrixRunning = 'cell';
            (async () => {
              await probeOneProxyMatrix(proxy, [model], 1);
              lastMatrixRun = { at: Date.now(), done: 1, ok: 0 };
              matrixRunning = '';
            })().catch(() => { matrixRunning = ''; });
            reply({ toast: `开始测 ${String(model).replace(/-free$/, '')}` });
            return;
          }
          // —— 中转站（CLIProxyAPI config.yaml 映射）——
          if (a === 'relaySave') {
            const provider = String((arg && arg.provider) || '').trim().toLowerCase() || 'gemini';
            const baseUrl = String((arg && arg.baseUrl) || '').trim();
            const linesOf = (v) => String(v || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
            const models = linesOf(arg && arg.models).map((line) => {
              const i = line.indexOf(':');
              return i > 0
                ? { name: line.slice(0, i).trim(), alias: line.slice(i + 1).trim() }
                : { name: line, alias: '' };
            });
            const keys = linesOf(arg && arg.keys).map((line) => {
              const m = line.match(/^(\S+)(?:\s+(\d{1,7}))?$/);
              return { apiKey: m ? m[1] : line, weight: m && m[2] ? Number(m[2]) : undefined };
            });
            if (!baseUrl) { reply({ toast: '先填 Base URL（比如 https://generativelanguage.googleapis.com）' }); return; }
            if (!models.length) { reply({ toast: '至少写一个模型' }); return; }
            if (!keys.length) { reply({ toast: '至少写一个 API Key' }); return; }
            try {
              const r = saveRelayEntry({ provider, baseUrl, models, keys });
              if (!r.ok) { reply({ toast: r.error || '保存失败' }); return; }
              const synced = syncRelayProvider();
              relayModelsCache.at = 0;
              relayPingAsync();
              const pick = synced.ok
                ? (synced.models ? `；选择器 +${synced.models} 模型（已登记）` : '；选择器里的中转站已移除')
                : '；选择器同步失败：' + synced.error;
              reply({
                toast: (r.action === 'updated' ? '已覆盖 ' : '已加 ') + r.provider + ' · ' + r.name + '（' + r.modelCount + ' 个模型 / ' + r.keyCount + ' 个 Key），CPA 自动重载' + pick,
                refresh: true,
              });
            } catch (e) { reply({ toast: '保存失败：' + String((e && e.message) || e).slice(0, 60) }); }
            return;
          }
          if (a === 'relayRefresh') {
            relayPendingDel = '';
            relayModelsCache.at = 0;
            relayPingAsync();
            reply({ toast: '已重新读配置，网关模型刷新中', refresh: true });
            return;
          }
          if (a === 'relayPing') {
            ensureRelayGateway().then(() => {
              relayModelsCache.at = 0;
              relayPingAsync();
            }).catch(() => {});
            reply({ toast: '正在检查本机网关（没在跑就自动拉起）…', refresh: true });
            return;
          }
          if (a === 'relaySync') {
            try {
              const r = syncRelayProvider();
              if (!r.ok) { reply({ toast: r.error }); return; }
              reply({
                toast: r.models
                  ? `已登记 ${r.models} 个模型到模型选择器（EAgent 中转站），选择器刷新后即可选`
                  : '中转站没有模型，已从模型选择器移除',
                refresh: true,
              });
            } catch (e) { reply({ toast: '同步失败：' + String((e && e.message) || e).slice(0, 60) }); }
            return;
          }
          if (a === 'relayDelAsk') {
            const id = String((arg && arg.id) || '');
            if (!id) { reply({ toast: '没拿到这个站点' }); return; }
            relayPendingDel = id;
            reply({ toast: '已选中 ' + id + '，再点「确认删除」', refresh: true });
            return;
          }
          if (a === 'relayDelConfirm') {
            if (!relayPendingDel) { reply({ toast: '先点某一行的站点' }); return; }
            try {
              const r = deleteRelayEntry(relayPendingDel);
              const which = relayPendingDel;
              relayPendingDel = '';
              if (!r.ok) { reply({ toast: r.error || '删除失败', refresh: true }); return; }
              relayModelsCache.at = 0;
              relayPingAsync();
              const synced = syncRelayProvider();
              const pick = synced.ok ? '；选择器已同步' : '；选择器同步失败：' + synced.error;
              reply({ toast: '已删除 ' + (r.provider || which) + ' · ' + (r.name || '站点') + '，CPA 会自动重载' + pick, refresh: true });
            } catch (e) { reply({ toast: '删除失败：' + String((e && e.message) || e).slice(0, 60) }); }
            return;
          }
          if (a === 'relayTestModel') {
            const model = String((arg && arg.model) || '');
            if (!model) { reply({ toast: '没拿到模型名' }); return; }
            try {
              const gw = readGateway();
              const boot = await ensureRelayGateway();
              if (!boot.ok) { reply({ toast: '网关起不来：' + boot.error }); return; }
              const r = await gatewayTestModel(model, gw, { timeoutMs: 30000 });
              relayTestResults[model] = r.ok ? 'ok' : 'fail';
              reply({
                toast: r.ok ? (model + ' 能出字：' + (r.text || '（空回复）')) : (model + ' 失败：' + r.error),
                refresh: true,
              });
            } catch (e) {
              relayTestResults[model] = 'fail';
              reply({ toast: model + ' 失败：' + String((e && e.message) || e).slice(0, 60), refresh: true });
            }
            return;
          }
          if (a === 'relayOpenKeyPage') {
            const wanted = String((arg && arg.provider) || 'gemini').toLowerCase();
            const pages = {
              gemini: 'https://aistudio.google.com/app/apikey',
              openai: 'https://platform.openai.com/api-keys',
              claude: 'https://console.anthropic.com/settings/keys',
            };
            reply({ url: pages[wanted] || pages.gemini, toast: '已打开建 Key 页面' });
            return;
          }
          reply({ ok: false, toast: '未知动作：' + a });
        } catch (error) {
          sendJson(res, 500, { ok: false, error: String((error && error.message) || error) });
        }
      },
    });

    return () => {
      try { offPanel(); } catch (e) { swallow(e, 'index.js:webPanelApi offPanel'); }
      try { offAction(); } catch (e) { swallow(e, 'index.js:webPanelApi offAction'); }
    };
  }, 'eagent-ui: web panel api');
}

/* ------------------------------------------------------------------ */
/* 挂载                                                                */
/* ------------------------------------------------------------------ */

// EAGENT_REG_LOG：把注册过程写进文件（引擎的 stdout 在 App 的管道里，读不到）。
const EAGENT_REG_LOG = process.platform === 'win32'
  ? path.join(PLUGIN_DIR, '.warp', 'eagent-reg.log')
  : '/tmp/eagent-reg.log';
function regLog(msg) {
  try { fs.appendFileSync(EAGENT_REG_LOG, new Date().toISOString().slice(11, 19) + ' ' + msg + '\n'); } catch { /* ignore */ }
}

function registerLlm(ctx, llm) {
  regLog('=== registerLlm 开始 ===');
  // 同步注册（apply 阶段就要进 catalog，不能等 ctx.effect 晚到）。
  //
  // 永久修复 NO_ADAPTER：registerAdapter 内部的 cleanup 挂在 llm 服务 fiber
  // （this.ctx = llm 服务 ctx），只在 llm fiber dispose 时才删表。eagent 插件
  // 热重载（改 index.js）只 unload/reload eagent 自己的 fiber，永不触发那个
  // cleanup → 表里的旧 'eagent' 永远在 → 每次 reload 的 registerAdapter 都撞
  // DUPLICATE_ADAPTER → 吞错 return → NO_ADAPTER，延迟重试也永远失败。
  //
  // 解法：用 globalThis 跨 fiber/跨模块缓存共享 adapter + handle，后续 reload
  // 用 handle.replace([PROVIDER]) 原子替换（owned 已含 PROVIDER，不撞
  // DUPLICATE），不再依赖 cleanup 腾位置。
  const G = globalThis;
  let retryTimer = null;

  // 共享 adapter 单例：跨 fiber 复用，ctx 每次更新到当前 fiber
  regLog('step1: 创建 adapter');
  const adapter = (G.__eagentSharedAdapter ??= new EAgentLlmAdapter(ctx));
  adapter.ctx = ctx;
  // BRIDGE_PROVIDER_V1（m09888）：代理池模型单独一个供应商，和网页 provider
  // 并列注册。两套 handle 各自 replace，互不覆盖。
  const bridgeAdapter = (G.__eagentBridgeAdapter ??= new BridgeLlmAdapter(ctx));
  bridgeAdapter.ctx = ctx;
  // 第三个 provider：账号池（独立 handle，独立 adapter 实例，互不覆盖）
  regLog('step2: 创建 bridge/pool adapter');
  const poolAdapter = (G.__eagentPoolAdapter ??= new PoolLlmAdapter(ctx));
  poolAdapter.ctx = ctx;

  regLog('step3: 定义注册函数');
  const registerConfigurable = () => {
    if (typeof llm.registerConfigurableProviders !== 'function') return;
    try {
      const entryId = ctx.fiber?.entry?.options?.id ?? 'dsh-eagent';
      const declared = [
        { provider: PROVIDER, displayName: MODEL_NAME, settingsNs: entryId, settingsPath: [], declared: true },
      ];
      // BRIDGE_VIA_PI_AI_V1：出口 IP 池由 llm-pi-ai 声明；插件再声明同 id 会 DUPLICATE。
      if (!BRIDGE_VIA_PI_AI) {
        declared.push({ provider: BRIDGE_PROVIDER, displayName: BRIDGE_DISPLAY, settingsNs: entryId, settingsPath: [], declared: true });
      }
      regLog('声明 provider: ' + declared.map((x) => x.provider).join(','));
      llm.registerConfigurableProviders(declared);
      // POOL_PROVIDER 不在这里声明：由独立插件 dsh-eagent-pool 声明。
      // 两边都声明同一个 id 会抛 DUPLICATE_DIRECTORY，而 registerConfigurableProviders
      // 是「全有或全无」—— 一个撞车，前面两个（eagent / opencode-pool）也一起丢失。
      // 这正是「EAgent、OpenCode 终端 都消失，只剩出口 IP 池」的原因。
      regLog('声明成功');
    } catch (e) {
      regLog('声明失败: ' + String((e && e.message) || e));
    }
  };

  /** 注册代理池 provider（同样的 handle.replace 复用策略，独立 handle）。 */
  /**
   * 注册网页 provider（EAgentLlmAdapter，handle.replace 复用策略）。
   * tryRegisterBridge 的同款实现 —— 之前的编辑曾把这一段误删，导致
   * registerLlm 里对 tryRegister() 的引用抛 ReferenceError：
   * 现象就是「eagent / opencode-cli 从 listProviders 里消失，只剩出口 IP 池」。
   */
  const tryRegister = () => {
    try {
      if (G.__eagentSharedHandle) {
        try { G.__eagentSharedHandle.replace([PROVIDER]); return true; }
        catch (e2) { G.__eagentSharedHandle = null; regLog('replace 失败，改为重新注册: ' + String((e2 && e2.message) || e2)); }
      }
      G.__eagentSharedHandle = llm.registerAdapter([PROVIDER], adapter);
      regLog('adapter 注册成功: ' + PROVIDER);
      return true;
    } catch (e) {
      try { console.error('[eagent] registerAdapter failed:', e && e.message, '| code:', e && e.code); } catch (e3) { swallow(e3, 'index.js:registerAdapter'); }
      regLog('adapter 注册失败: ' + String((e && e.message) || e) + ' | code: ' + String(e && e.code));
      return false;
    }
  };

  const tryRegisterBridge = () => {
    // BRIDGE_VIA_PI_AI_V1：出口 IP 池改由 llm-pi-ai 承载（cordis.patch.yml
    // 里 opencode-pool 指向独立出口池端点 127.0.0.1:8790/v1，openai-completions
    // 原生协议），由独立适配器转发到上游出口代理。
    // 插件必须跳过，否则同一个 provider id 会 DUPLICATE；若热重载前有旧 handle，
    // 先释放掉，避免旧 BridgeLlmAdapter 继续占着 opencode-pool。
    if (BRIDGE_VIA_PI_AI) {
      if (G.__eagentBridgeHandle) {
        try { G.__eagentBridgeHandle(); } catch { /* already disposed */ }
        G.__eagentBridgeHandle = null;
      }
      regLog('bridge: 由 llm-pi-ai 承载（cordis.patch.yml opencode-pool → 127.0.0.1:' + EXIT_POOL_OPENAI_PORT + '/v1 出口池端点），插件跳过');
      return true;
    }
    try {
      if (G.__eagentBridgeHandle) {
        try { G.__eagentBridgeHandle.replace([BRIDGE_PROVIDER]); return true; }
        catch { G.__eagentBridgeHandle = null; }
      }
      G.__eagentBridgeHandle = llm.registerAdapter([BRIDGE_PROVIDER], bridgeAdapter);
      return true;
    } catch (e) {
      try { console.error('[eagent] registerAdapter bridge failed:', e && e.message, '| code:', e && e.code); } catch (e) { swallow(e, 'index.js:2659'); }
      return false;
    }
  };

  /** 注册账号池 provider（同样的复用策略）。 */
  // POOL_MOVED_V1：账号池 provider 不在这里注册了。
  // 这里注册只能复用 BridgeLlmAdapter（EAgent 自己的网页桥接循环），
  // 工具调用会走文本协议、回复还带「网页端」字样 —— 和你要求的
  // 「与 dsh-opencode-bridge 完全一样」不是一回事。
  // 现在由独立插件 dsh-eagent-pool 用 opencode 适配器注册（原生 function calling）。
  // POOL_PROVIDER_IMPL_V1：账号池是 **eagent 扩展的一部分**，不是独立插件。
  //
  // 它必须和 dsh-opencode-bridge 用同一套适配器（原生 function calling + tool 消息回传），
  // 否则工具调用会退回文本协议、回复里还会带「网页端」字样。
  //
  // 做法：动态 import 那个插件的 apply，把 baseUrl 指到本机网关（127.0.0.1:8080/v1），
  // provider id 用 eagent-pool。注意两个坑：
  //   ① 它的 displayName 硬编码成 'OpenCode Bridge' → 必须在它注册的那一次就改写，
  //      否则二次声明会抛 DUPLICATE_DIRECTORY（全有或全无，会把 eagent/opencode-pool 一起拖没）。
  //   ② 它的 registerModelDiscovery 写死 'opencode-bridge' → 会撞真插件，同样要重定向。
  const tryRegisterPool = () => {
    // POOL_VIA_PI_AI_V1：账号池改由引擎自带的 llm-pi-ai 承载（cordis.patch.yml
    // 里 eagent-pool 指向 127.0.0.1:8080/v1，openai-completions 原生协议）。
    // 理由：pi-ai 的 provider 在启动时同步注册、App 一定能看到（custom-qnaigc 同路），
    // 而插件里异步注册的 provider 总是进不了 App 的第一次目录快照。
    // 插件这边必须跳过，否则同一个 provider id 会 DUPLICATE。
    if (POOL_VIA_PI_AI) {
      regLog('pool: 由 llm-pi-ai 承载（cordis.patch.yml eagent-pool → 127.0.0.1:' + OC2API_ENV_PORT + '/v1），插件跳过');
      return true;
    }
    if (POOL_APPLIED) return true;
    POOL_APPLIED = true;
    // POOL_NATIVE_V2：账号池组用 opencode 适配器（原生 function calling），
    // 异步注册。关键点：必须 **await** apply 的返回，补丁要在它内部
    // 完成目录声明之后才能还原 —— 否则还原过早，pad 失效，它按
    // 'opencode-bridge' 声明撞 DUPLICATE，目录里就没有 eagent-pool。
    regLog('pool: 开始异步注册（opencode 适配器 / 原生工具调用）');
    (async () => {
      let mod = null;
      try {
        const bridgeMod = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'profiles', 'superagent', 'node_modules', 'dsh-opencode-bridge', 'lib', 'index.js');
        mod = await import('file://' + bridgeMod);
      } catch (e) {
        regLog('pool: import 失败 ' + String((e && e.message) || e));
        return;
      }
      const svc = llm;
      const origProviders = svc.registerConfigurableProviders;
      const origDiscovery = svc.registerModelDiscovery;
      const origRA = svc.registerAdapter;
      try {
        if (typeof origRA === 'function') {
          svc.registerAdapter = function patchedRA(providers, adapter) {
            const list = Array.isArray(providers) ? providers : [];
            if (list.includes(POOL_PROVIDER) && adapter && typeof adapter === 'object') {
              const wrapped = Object.create(adapter);
              wrapped.providerInfo = (pv) => ({ id: pv, name: POOL_DISPLAY });
              return origRA.call(this, providers, wrapped);
            }
            return origRA.call(this, providers, adapter);
          };
        }
        if (typeof origProviders === 'function') {
          svc.registerConfigurableProviders = function patched(entries) {
            const fixed = (Array.isArray(entries) ? entries : []).map((e) => ({
              ...e, provider: POOL_PROVIDER, displayName: POOL_DISPLAY,
              settingsNs: String(ctx.fiber?.entry?.options?.id ?? 'dsh-eagent'),
              settingsPath: [], declared: true,
            }));
            regLog('pool: 目录声明 → ' + JSON.stringify(fixed.map((x) => x.provider + '=' + x.displayName)));
            return origProviders.call(this, fixed);
          };
        }
        if (typeof origDiscovery === 'function') {
          svc.registerModelDiscovery = function patchedDiscovery(_p, fn) {
            return origDiscovery.call(this, POOL_PROVIDER, fn);
          };
        }
        const ret = mod.apply(ctx, {
          ...(mod.Config ? mod.Config({}) : {}),
          baseUrl: `http://127.0.0.1:${OC2API_PORT}/v1`,
          apiKey: 'local-test-key-2026',
          providers: [POOL_PROVIDER],
          bunTransport: false,
          logLevel: 'warn',
        });
        if (ret && typeof ret.then === 'function') await ret;
        regLog('pool: apply 完成');
      } catch (e) {
        regLog('pool: apply 失败 ' + String((e && e.message) || e));
      } finally {
        if (typeof origProviders === 'function') svc.registerConfigurableProviders = origProviders;
        if (typeof origDiscovery === 'function') svc.registerModelDiscovery = origDiscovery;
        if (typeof origRA === 'function') svc.registerAdapter = origRA;
      }
      // 校验：引擎视角到底有没有这个 provider / 目录条目 / 模型
      try {
        const ps = (llm.listProviders && llm.listProviders()) || [];
        regLog('pool: 校验 providers 含 eagent-pool=' + ps.some((p) => p && p.id === POOL_PROVIDER) + ' 总数=' + ps.length);
        const dir = ((llm.listConfigurableProviders && llm.listConfigurableProviders()) || []).filter((d) => d && d.provider === POOL_PROVIDER);
        regLog('pool: 校验 目录条目=' + JSON.stringify(dir.map((d) => d.provider + '=' + d.displayName)));
        const ms = await llm.listModels(POOL_PROVIDER);
        regLog('pool: 校验 模型数=' + (Array.isArray(ms) ? ms.length : 'ERR ' + String(ms)));
      } catch (e) {
        regLog('pool: 校验失败 ' + String((e && e.message) || e));
      }
    })();
    return true;
  }

  // SYNC_REGISTRATION_V2：同步注册调用序列（放在最后一个定时器之后，
  // 避免以后改动 tryRegisterPool 时又被整段吞掉）。
  regLog('step4: 依次注册');
  tryRegisterBridge();
  regLog('step5: bridge 完成');
  tryRegisterPool();
  regLog('step6: pool 完成');
  registerConfigurable();
  regLog('step7: 声明目录完成');
  if (tryRegister()) {
    regLog('step8: eagent adapter ok');
  } else {
    regLog('step8: eagent adapter 失败，等 5 秒自检补注册');
  }

  // 注意：不再在 cleanup 里 handle() 删表——sharedHandle 跨 fiber 存活，
  // eagent reload 不能删（删了会导致 adapter 空窗 NO_ADAPTER）。它随
  // llm fiber 的自然生命周期（dispose）清理，或 DSH 重启时随进程清空。
  ctx.effect(() => () => {
    if (retryTimer) clearTimeout(retryTimer);
    if (autoregTimer) clearInterval(autoregTimer);
  }, 'eagent-ui: llm dispose');
}

/* ------------------------------------------------------------------ */
/* 同源反向代理                                                        */
/* ------------------------------------------------------------------ */

/**
 * 把 /dsh-eagent-ui/bridge/* 原样转发到 8788。
 * 页面直连 http://127.0.0.1:8788 可能被 CSP connect-src 或
 * Private Network Access 拦掉（表现为 fetch 直接 rejected，前端只能显示
 * "连不上桥接服务"）。走同源就没有跨源检查。
 */
function registerBridgeProxy(ctx) {
  // EAGENT_BRIDGE_PROXY_EFFECT_V1：原实现是 apply 阶段同步注册，但桌面端
  // webServer fiber 在 apply 时尚未就绪，ctx.get('webServer') 返回 undefined，
  // 落到 ctx.inject 补挂，补挂回调时序不可靠 → /dsh-eagent-ui/bridge prefix
  // 从未挂上（前端走同源代理 POST /start 撞 fallback resource → 405，点连接
  // 报「连不上桥接服务 8788」）。改成与 registerToolChannel 一致：ctx.effect
  // 里注册，回调执行时 webServer 已就绪；cleanup 一并注销两个 prefix。
  ctx.effect(() => {
    const webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : ctx.webServer;
    if (!webServer || typeof webServer.register !== 'function') return;
    // EAGENT_DUP_ROUTE_TOLERANCE_V1：duplicate 时静默复用，避免第二次 apply 抛错
    const safeRegister = moduleSafeRegister(webServer);

    try {
  // PROXY_HANDLER_ONE_V1（m15797）：原来 /dsh-eagent-ui/bridge/* 和 /status 各写了一份
  // 逐字相同的转发 handler（快 60 行），改一处忘一处。现在合成一个工厂：
  //   resolveTarget(req) 算出上游 URL，needEnsure 决定要不要先确保桥接活着。
  const makeBridgeProxyHandler = (resolveTarget, needEnsure = false) => async (req, res) => {
    const target = resolveTarget(req);
    const controller = new AbortController();
    const onClose = () => { if (!res.writableEnded) controller.abort(); };
    res.on('close', onClose);
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const headers = {};
      const ct = req.headers['content-type'];
      if (ct) headers['content-type'] = ct;
      const accept = req.headers['accept'];
      if (accept) headers['accept'] = accept;
      if (needEnsure && req.method === 'POST' && ['/start', '/start-browser'].includes(new URL(target).pathname)) await ensureBridge();
      controller.signal.throwIfAborted();
      const upstream = await fetch(target, { method: req.method, headers, body, signal: controller.signal });
      const outHeaders = { 'cache-control': 'no-store' };
      const upCt = upstream.headers.get('content-type');
      if (upCt) outHeaders['content-type'] = upCt;
      res.writeHead(upstream.status, outHeaders);
      if (upstream.body) {
        for await (const chunk of upstream.body) res.write(chunk);
      }
      res.end();
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'bridge proxy failed: ' + message }));
    } finally { res.off('close', onClose); }
  };

  // 同源代理：把 /dsh-eagent-ui/bridge/* 原样转发到 8788
  const prefix = BRIDGE_PROXY_ROUTE;
  const dispose = safeRegister({
    kind: 'prefix',
    path: prefix,
    handler: makeBridgeProxyHandler((req) => {
      const raw = String(req.url || '');
      const tail = raw.slice(prefix.length) || '/';
      return readBridgeUrl() + (tail.startsWith('/') ? tail : '/' + tail);
    }, true),
  });
  // 额外：把 /status 直接转发到桥接 8788，兼容前端直连 /status 的情况
  const disposeStatus = safeRegister({
    kind: 'prefix',
    path: '/status',
    handler: makeBridgeProxyHandler(() => readBridgeUrl() + '/status'),
  });

  return () => {
    try { dispose(); } catch (e) { swallow(e, 'index.js:2836'); }
    try { disposeStatus(); } catch (e) { swallow(e, 'index.js:2837'); }
  };
    } catch (error) {
      // HMR 热重载时 prefix 可能还没注销，重复注册会抛错；吞掉避免冒泡到 fiber failed
      try { console.error('[eagent] registerBridgeProxy failed:', error && error.message); } catch (e) { swallow(e, 'index.js:2841'); }
    }
  }, 'eagent-ui: bridge proxy');
  return true;
}

/**
 * PHONE_PROXY_AUTOSTART_V1：手机出口代理（本地 7890 端口）随引擎自启。
 *
 * WSL 里的 DSH superagent 通过它出网；引擎重启后它若不在，远端模型请求会全部超时。
 * 这里只负责拉起，不杀旧进程：手动启动或上一代引擎留下的实例照常复用。
 * Tailscale 地址还没就绪时脚本会绑定失败退出，常驻心跳会继续补拉。
 */
let phoneProxyLastAttempt = 0;
function ensurePhoneProxy() {
  try {
    const script = '/root/workspace/phone-proxy.py';
    if (!fs.existsSync(script)) return;
    for (const d of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const parts = fs.readFileSync('/proc/' + d + '/cmdline', 'utf8').split('\0').filter(Boolean);
        if (/python/.test(path.basename(parts[0] || '')) && parts.some((p) => String(p).endsWith('phone-proxy.py'))) return;
      } catch { /* 进程可能瞬间退出 */ }
    }
    const now = Date.now();
    if (now - phoneProxyLastAttempt < 30000) return;
    phoneProxyLastAttempt = now;
    const out = fs.openSync('/tmp/phone-proxy.out', 'a');
    const ch = spawn('python3', [script], { detached: true, stdio: ['ignore', out, out], env: { ...process.env } });
    ch.on('error', () => {});
    ch.unref();
    try { console.log(`[eagent] phone-proxy: 启动 pid=${ch.pid}`); } catch { /* ignore */ }
    try { if (typeof pushLog === 'function') pushLog(`phone-proxy: 出口代理已启动 pid=${ch.pid} (127.0.0.1:7890)`); } catch { /* ignore */ }
  } catch (e) {
    try { console.log(`[eagent] phone-proxy: 启动失败 ${String((e && e.message) || e).slice(0, 120)}`); } catch { /* ignore */ }
  }
}

/**
 * OC2API_WATCHDOG_AUTOSTART_V1：把本机 opencode2api（127.0.0.1:8080）的看护进程拉起来。
 *
 * 它是 eagent bridge 站点唯一的出海口：进程一没，eagent 就报
 * `eagent_failed ... tcp connect error: Connection refused (os error 111)`。
 * 桥接发送前也有一层自愈（ensureLocalBridgeUp），这里再保证「开机就有」，
 * 两者冗余，任何一层活下来都不会让整轮直接失败。
 */
function ensureOc2apiWatchdog() {
  try {
    const script = path.join(here, 'scripts', 'oc2api-watchdog.mjs');
    if (!fs.existsSync(script)) return;
    const isWin = process.platform === 'win32';
    if (isWin) {
      const lock = path.join(PLUGIN_DIR, '.warp', 'oc2api-watchdog.pid');
      try {
        const old = Number(fs.readFileSync(lock, 'utf8').trim());
        if (old > 0) {
          try { process.kill(old, 0); return; } catch { /* stale pid */ }
        }
      } catch { /* no lock */ }
      fs.mkdirSync(path.dirname(lock), { recursive: true });
      const out = fs.openSync(path.join(PLUGIN_DIR, '.warp', 'oc2api-watchdog.log'), 'a');
      const ch = spawn(process.env.EAGENT_NODE || 'node', [script], {
        detached: true,
        stdio: ['ignore', out, out],
        env: {
          ...process.env,
          EAGENT_OC2API_PORT: String(OC2API_PORT),
          EAGENT_OC2API_ADMIN_PORT: String(OC2API_ADMIN_PORT),
          EAGENT_ENV_PROXY_PORT: String(OC2API_ENV_PORT),
          EAGENT_ENV_UPSTREAM_PORT: String(OC2API_PORT),
          EAGENT_ENV_PROXY_LOG,
        },
        windowsHide: true,
      });
      try { fs.writeFileSync(lock, String(ch.pid)); } catch { /* ignore */ }
      ch.unref();
      pushLog(`oc2api: 看护进程已启动 pid=${ch.pid}`);
      return;
    }
    // 已经在跑就不再起第二个（两个看护会互相抢 8080 端口，形成启动风暴）。
    for (const d of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const parts = fs.readFileSync('/proc/' + d + '/cmdline', 'utf8').split('\0').filter(Boolean);
        if (parts.length === 2 && parts[0] === 'node' && parts[1].endsWith('oc2api-watchdog.mjs')) return;
      } catch { /* 进程可能瞬间消失 */ }
    }
    const out = fs.openSync('/tmp/oc2api-watchdog.log', 'a');
    const ch = spawn('node', [script], {
      detached: true,
      stdio: ['ignore', out, out],
      env: {
        ...process.env,
        EAGENT_OC2API_PORT: String(OC2API_PORT),
        EAGENT_OC2API_ADMIN_PORT: String(OC2API_ADMIN_PORT),
        EAGENT_ENV_PROXY_PORT: String(OC2API_ENV_PORT),
        EAGENT_ENV_UPSTREAM_PORT: String(OC2API_PORT),
        EAGENT_ENV_PROXY_LOG,
      },
    });
    ch.unref();
    pushLog(`oc2api: 看护进程已启动 pid=${ch.pid}`);
  } catch (e) {
    try { pushLog(`oc2api: 看护启动失败 ${String((e && e.message) || e).slice(0, 80)}`); } catch { /* ignore */ }
  }
}

function ensureExitPoolOpenAiServer() {
  try {
    const script = path.join(here, 'scripts', 'exit-pool-openai-server.mjs');
    if (!fs.existsSync(script)) return;
    const lock = path.join(PLUGIN_DIR, '.warp', 'exit-pool-openai.pid');
    try {
      const old = Number(fs.readFileSync(lock, 'utf8').trim());
      if (old > 0) {
        try { process.kill(old, 0); return; } catch { /* stale pid */ }
      }
    } catch { /* no lock */ }
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    const out = fs.openSync(EAGENT_EXIT_POOL_LOG, 'a');
    const ch = spawn(process.execPath || 'node', [script], {
      detached: true,
      stdio: ['ignore', out, out],
      windowsHide: true,
      env: {
        ...process.env,
        EAGENT_EXIT_POOL_PORT: String(EXIT_POOL_OPENAI_PORT),
        EAGENT_EXIT_POOL_API_KEY: process.env.EAGENT_EXIT_POOL_API_KEY || 'local-test-key-2026',
      },
    });
    try { fs.writeFileSync(lock, String(ch.pid)); } catch { /* ignore */ }
    ch.unref();
    pushLog(`exit-pool-openai: 独立出口池端点已启动 pid=${ch.pid} (127.0.0.1:${EXIT_POOL_OPENAI_PORT})`);
  } catch (e) {
    try { pushLog(`exit-pool-openai: 启动失败 ${String((e && e.message) || e).slice(0, 80)}`); } catch { /* ignore */ }
  }
}

// WARP_SELF_HEAL_V1：引擎重启会把还活着的 usque 当「孤儿」收掉（reapWarpOrphans），
// 于是用户看到的「原本都能用的 20 条」重启后全没了。这里定时补回来。
let WARP_HEAL_BUSY = false;

// AETHER_US_V1: 本机 Aether 美国出口（gemini 中转的 proxy-url 指向 127.0.0.1:17951）
function ensureAetherTunnel() {
  try {
    const bin = process.env.AETHER_ENSURE_BIN || path.join(os.homedir(), 'bin', 'aether-ensure');
    if (!fs.existsSync(bin)) return;
    const ch = spawn(bin, [], { detached: true, stdio: 'ignore' });
    ch.on('error', () => {});
    ch.unref();
  } catch { /* ignore */ }
}
/**
 * EASYTIER_AUTOSTART_V1：手机无 TUN 接入 EasyTier，127.0.0.1:23022 → WSL 22022。
 * 守护脚本自己循环拉起 easytier-core；这里只保证守护进程存在，不杀旧进程。
 */
let easyTierLastAttempt = 0;
function ensureEasyTier() {
  try {
    const dir = '/root/workspace/easytier';
    const script = dir + '/phone-watch.sh';
    if (!fs.existsSync(script)) return;
    for (const d of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const parts = fs.readFileSync('/proc/' + d + '/cmdline', 'utf8').split('\0').filter(Boolean);
        if (parts.some((p) => String(p).endsWith('/easytier/phone-watch.sh'))) return;
      } catch { /* 进程可能瞬间退出 */ }
    }
    const now = Date.now();
    if (now - easyTierLastAttempt < 30000) return;
    easyTierLastAttempt = now;
    fs.mkdirSync(dir + '/logs', { recursive: true });
    const out = fs.openSync(dir + '/logs/watch.out', 'a');
    const ch = spawn('bash', [script], { detached: true, stdio: ['ignore', out, out], env: { ...process.env } });
    ch.on('error', () => {});
    ch.unref();
    try { console.log(`[eagent] easytier: 启动 pid=${ch.pid}`); } catch { /* ignore */ }
    try { if (typeof pushLog === 'function') pushLog(`easytier: 直连隧道已启动 pid=${ch.pid}`); } catch { /* ignore */ }
  } catch (e) {
    try { console.log(`[eagent] easytier: 启动失败 ${String((e && e.message) || e).slice(0, 120)}`); } catch { /* ignore */ }
  }
}

export function apply(ctx, config) {
  try {
  // PHONE_PROXY_AUTOSTART_V1：出口代理先起，WSL 侧出网依赖它；绑定失败时心跳继续补
  ensurePhoneProxy();
  // EASYTIER_AUTOSTART_V1：手机无 TUN 直连隧道，端口 23022 → WSL 22022
  ensureEasyTier();
  // 0) 本机 opencode2api 看护（bridge 站点的出海口，死了整轮就 Connection refused）
  ensureOc2apiWatchdog();
  // CORE_PROVIDERS_AUTO_V1：新 profile 自动补 eagent-pool / opencode-pool 两个
  // llm-pi-ai provider 与对应凭据，缺什么补什么，已有内容不动。
  try { ensureCoreCredentials(); } catch { /* ignore */ }
  try { syncCoreProviders(); } catch { /* ignore */ }
  if (globalThis.__eagentOcSyncTimer) clearInterval(globalThis.__eagentOcSyncTimer);
  globalThis.__eagentOcSyncTimer = setInterval(() => { try { syncOcActiveFromGateway(); } catch {} }, 2000);
  globalThis.__eagentOcSyncTimer.unref?.();
  // RELAY_PICKER_V1：启动时把中转站模型镜像进 llm-pi-ai（写 cordis.patch.yml），
  // 保证选择器里的「EAgent 中转站」跟 config.yaml 不漂移；幂等，内容没变不写盘。
  try { syncRelayProvider(); } catch { /* ignore */ }
  // RELAY_GATEWAY_V1：CPA 网关不是引擎子进程，环境重启会把老进程清掉，
  // 于是选择器里的「EAgent 中转站」全部 Connection refused。启动时异步补拉，不挡引擎。
  ensureRelayGateway().then((r) => {
    if (r && r.ok && r.started) try { relayModelsCache.at = 0; relayPingAsync(); } catch { /* ignore */ }
  }).catch(() => {});
    ensureAetherTunnel();
    ensureExitPoolOpenAiServer();
    // OC_AUTOPROBE_ON_BOOT_V1：引擎/App 每次重启都把这批邮箱账号实测一遍，免得面板一直挂着旧的「额度」结论。
    setTimeout(() => { probeOcAccountsAll(1).catch(() => {}); }, 25000).unref?.();
  // 1) 桥接自启动 + CDP 转发器自启动（DSH 重启后 Windows 转发器不再丢）
  ctx.effect(
    () => {
      let cancelled = false;
      (async () => {
        try {
          if (cancelled) return;
          // REAP_ORPHANS_V1（m15797）：DSH 重启后，上一代 usque 进程可能还在
          // 占着 281xx 端口，.warp/exits.json 里也留着它们的记录。
          // 不清掉这些孤儿，新起的通道会 bind 失败（表现为「一键配置」偶发卡住）。
          try { reapWarpOrphans(); } catch { /* 清理失败不影响启动 */ }
          await ensureBridge();
          await ensureCdpForwarder();
        } catch {
          /* 任何失败都不影响 DSH 启动 */
        }
      })();
      return () => {
        cancelled = true;
      };
    },
    'eagent-ui: ensure bridge + cdp forwarder',
  );

  // 2) DSH 工具通道（webServer + tools 都在就直接挂；缺一个就等 inject 补挂）
  const webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : ctx.webServer;
  const toolsSvc = typeof ctx.get === 'function' ? ctx.get('tools') : ctx.tools;
  if (webServer && toolsSvc) {
    registerToolChannel(ctx);
  } else if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer', 'tools'], () => {
      const lateWs = typeof ctx.get === 'function' ? ctx.get('webServer') : ctx.webServer;
      const lateTools = typeof ctx.get === 'function' ? ctx.get('tools') : ctx.tools;
      if (lateWs && lateTools) registerToolChannel(ctx);
    });
  }

  // 2.5) 同源代理（webServer 晚到时补挂）
  if (webServer && typeof webServer.register === 'function') {
    registerBridgeProxy(ctx);
    registerExitApi(ctx);
    registerWebPanelApi(ctx);
  } else if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], () => { registerBridgeProxy(ctx); registerExitApi(ctx); registerWebPanelApi(ctx); });
  }

  // 3) LLM adapter 注册（llm 服务晚到时补挂一次）
  const llm = typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm;
  if (llm && typeof llm.registerAdapter === 'function') {
    registerLlm(ctx, llm);
    registerOpenCode(ctx, llm, config && config.opencode);
  } else if (typeof ctx.inject === 'function') {
    ctx.inject(['llm'], (inner) => {
      const late = typeof inner.get === 'function' ? inner.get('llm') : inner.llm;
      if (late && typeof late.registerAdapter === 'function') { registerLlm(ctx, late); registerOpenCode(ctx, late, config && config.opencode); }
    });
  }

  // 3.5) AUTO_PROBE_RESIDENT_V1（m16847）：三条自动探测的常驻驱动。
  //      以前它们只挂在面板的 data 回调里，面板不开就全停 —— 用户只能手点。
  //      这里用宿主 effect 起一个 15 秒的心跳（子任务各自还有节流），
  //      面板打开时另外快速触发一次，进面板就能看到新鲜数据。
  ctx.effect(
    () => {
      let cancelled = false;
      let running = false;
      const beat = () => {
        if (cancelled || running) return;
        running = true;
        // ENV_PROXY_RESIDENT_V1：看护进程只在 apply 时起，热重载后旧的看护
        // 没有 <env> 代理代码；这里每 15 秒确认一次，保证代理始终在跑。
        try { ensureOc2apiWatchdog(); } catch (e) { swallow(e, 'index.js:watchdog-resident'); }
        try { ensureExitPoolOpenAiServer(); } catch (e) { swallow(e, 'index.js:exit-pool-openai'); }
        try { ensurePhoneProxy(); } catch (e) { swallow(e, 'index.js:phone-proxy'); }
        try { ensureEasyTier(); } catch (e) { swallow(e, 'index.js:easytier'); }
        try { autoProbeTick(); } catch (e) { swallow(e, 'index.js:2920'); }
        running = false;
      };
      const t = setInterval(beat, 15000);
      const warm = setTimeout(beat, 4000);
      return () => {
        cancelled = true;
        clearInterval(t);
        clearTimeout(warm);
      };
    },
    'eagent-ui: resident auto probe',
  );

  // 4) dsh-go 原生界面：输入框上方一个「EAgent」状态条胶囊，点一下真正开启 EAgent。
  //    dsh-go 桥接（/opt/dsh-go/dsh-go-bridge）会扫描启用插件 package.json 里的 dshGo
  //    清单，并把 strip/on 处理器经 ctx.inject(['dshGo']) 接进来。
  //    回调 /api/eagent/adb 走 loopbackFetch 现签 host cookie，绕过 401 route guard。
  registerDshGo(ctx);
  } catch (applyError) {
    // 任何 apply 阶段的同步抛错都不冒泡，否则 cordis 会把整个 fiber 标记 failed → NO_ADAPTER
    try { console.error('[eagent] apply failed:', applyError && applyError.message); } catch (e) { swallow(e, 'index.js:2912'); }
  }
}

/**
 * EAgent 诊断：按「无线调试 → adb 连接 → CDP 转发 → 桥接服务 → 浏览器 CDP」链路逐项检查，
 * 每完成一项就 emit(partial) 刷新面板；最后 emit 终态。返回 { ok, steps, summary, tone, target, site }。
 */
async function runEagentDiagnostics(emit) {
  const steps = [];
  const push = (label, status, detail) => {
    steps.push({ label, status, detail: detail || '' });
    if (emit) emit({ running: true, steps: steps.slice() });
  };

  // 1) 设备发现（热点固定端口 5555 或 WiFi 无线调试，任一路找到就算连上）
  push('设备连接', 'current', '正在找手机…');
  let target = '';
  let via = '';
  const tcp = await discoverAdbTcpip();
  if (tcp) { target = tcp; via = '热点固定端口'; }
  if (!target) {
    const found = await mdnsDiscoverAdb(3000);
    if (found && found.ip && found.port) { target = `${found.ip}:${found.port}`; via = '无线调试'; }
  }
  if (!target) {
    push('设备连接', 'failed', '没找到手机：连 WiFi 开无线调试，或确认热点 5555 已启用');
    push('adb 连接', 'todo', '');
    push('CDP 转发', 'todo', '');
    push('桥接服务', 'todo', '');
    push('浏览器 CDP', 'todo', '');
    if (emit) emit({ running: false, steps: steps.slice(), summary: '没找到手机（无线调试或热点都没开）', tone: 'warn' });
    return { ok: false, steps, summary: '没找到手机', tone: 'warn', target: '' };
  }
  push('设备连接', 'done', `${via} ${target}`);

  // 2) adb 连接
  push('adb 连接', 'current', `连接 ${target}…`);
  const conn = await runChild('adb', ['connect', target], 15000);
  const connOk = /connected to/i.test(String(conn.out || '')) && !/failed|refused|unable/i.test(String(conn.err || ''));
  if (!connOk) {
    push('adb 连接', 'failed', (String(conn.err || conn.out || '') || '连接失败').slice(0, 80));
    push('CDP 转发', 'todo', '');
    push('桥接服务', 'todo', '');
    push('浏览器 CDP', 'todo', '');
    if (emit) emit({ running: false, steps: steps.slice(), summary: 'adb 连不上手机', tone: 'warn' });
    return { ok: false, steps, summary: 'adb 连不上手机', tone: 'warn', target };
  }
  push('adb 连接', 'done', target);

  // 3) CDP 转发（9228）
  const port = readCdpPort();
  push('CDP 转发', 'current', `检查 ${port} 端口…`);
  let fwdOk = await probeHostPort('127.0.0.1', port);
  if (!fwdOk) {
    await runChild('adb', ['-s', target, 'forward', `tcp:${port}`, 'localabstract:chrome_devtools_remote'], 15000);
    fwdOk = await probeHostPort('127.0.0.1', port);
  }
  if (!fwdOk) {
    push('CDP 转发', 'failed', `${port} 端口不通，转发没建起来`);
    push('桥接服务', 'todo', '');
    push('浏览器 CDP', 'todo', '');
    if (emit) emit({ running: false, steps: steps.slice(), summary: 'CDP 转发没建起来', tone: 'warn' });
    return { ok: false, steps, summary: 'CDP 转发没建起来', tone: 'warn', target };
  }
  push('CDP 转发', 'done', `127.0.0.1:${port} 通`);

  // 4) 桥接服务（8788）
  push('桥接服务', 'current', '检查 8788…');
  let bridgeStatus = null;
  try {
    const res = await loopbackFetch(`${BRIDGE_URL}/status`, {}, { fetcher: globalThis.fetch, attempts: 1 });
    bridgeStatus = await res.json();
  } catch (_) { /* 桥接没在跑 */ }
  if (!bridgeStatus || bridgeStatus.ok === false) {
    push('桥接服务', 'failed', '8788 桥接没在跑：点「EAgent」胶囊启动');
    push('浏览器 CDP', 'todo', '');
    if (emit) emit({ running: false, steps: steps.slice(), summary: '桥接服务没在跑', tone: 'warn' });
    return { ok: false, steps, summary: '桥接服务没在跑', tone: 'warn', target };
  }
  push('桥接服务', 'done', '8788 在跑');

  // 5) 浏览器 CDP
  if (!bridgeStatus.cdp) {
    push('浏览器 CDP', 'failed', '桥接连不上浏览器：Edge 可能被冻结，点「EAgent」胶囊会自动拉起');
    if (emit) emit({ running: false, steps: steps.slice(), summary: 'Edge 浏览器没连上', tone: 'warn' });
    return { ok: false, steps, summary: 'Edge 浏览器没连上', tone: 'warn', target };
  }
  const site = bridgeStatus.site || (readBridgeConfigFile() || {}).activeSite || '';
  push('浏览器 CDP', 'done', `已连上（站点 ${site || '?'}）`);

  const summary = '全部正常，可以开始使用';
  if (emit) emit({ running: false, steps: steps.slice(), summary, tone: 'good' });
  return { ok: true, steps, summary, tone: 'good', target, site };
}

/**
 * dsh-go 原生界面（手机 App）：
 * - strip('eagent')：轮询 8788 /status，实时推送「EAgent 已连接 / 未连接」。
 * - panel('eagent-panel')：连接 / 断开 / 诊断 三个按钮 + 实时状态。
 * - micro('eagent-diag-feed') + overlay：诊断的弹幕式悬浮字幕。
 */
/* EAGENT_SETUP_CHECK_V1：配置自检 + 缺项安装。
 * 返回各项配置状态，面板据此显示「哪里没配好」，每项给对应动作。 */
function adbAvailable() {
  try {
    const r = spawnSync('adb', ['version'], { windowsHide: true, timeout: 4000, encoding: 'utf8' });
    return r.status === 0 && /Android Debug Bridge/i.test(String(r.stdout || ''));
  } catch {
    return false;
  }
}

function aptAvailable() {
  try {
    return fs.existsSync('/usr/bin/apt-get') || fs.existsSync('/bin/apt-get');
  } catch {
    return false;
  }
}

function isRootUser() {
  try {
    return typeof process.getuid === 'function' ? process.getuid() === 0 : true;
  } catch {
    return true;
  }
}

/* OPENCODE_AUTO_SETUP_V1：OpenCode 终端的一键安装 + 自动配置。
 * 任意安卓机的 DSH Go 环境里，点一下就把 opencode CLI 装好，
 * 并写好 ~/.config/opencode/opencode.jsonc 与站点配置（bin/workspace）。 */
const OPENCODE_CONFIG_PATH = path.join(os.homedir(), '.config', 'opencode', 'opencode.jsonc');
const opencodeInstall = { running: false, startedAt: 0, message: '' };
const OPENCODE_DEFAULT_MODEL = 'opencode/deepseek-v4.1-flash-free';
const OPENCODE_BIN_CANDIDATES = [
  '/usr/local/bin/opencode',
  '/usr/bin/opencode',
  path.join(os.homedir(), '.local', 'bin', 'opencode'),
  path.join(os.homedir(), '.opencode', 'bin', 'opencode'),
  path.join(os.homedir(), '.npm-global', 'bin', 'opencode'),
];

let ocBinCache = { at: 0, value: '' };
let ocVerCache = { at: 0, bin: '', value: '' };
let npmCache = { at: 0, value: false };
/** 面板 5 秒轮询会反复调用这些探测，缓存一下，避免每 5 秒 spawn 一次 npm/opencode。 */
function resetOpencodeCaches() {
  ocBinCache = { at: 0, value: '' };
  ocVerCache = { at: 0, bin: '', value: '' };
  npmCache = { at: 0, value: false };
}

function npmAvailable() {
  const now = Date.now();
  if (now - npmCache.at < 30000) return npmCache.value;
  let ok = false;
  try {
    const r = spawnSync('npm', ['--version'], { windowsHide: true, timeout: 6000, encoding: 'utf8' });
    ok = r.status === 0;
  } catch { ok = false; }
  npmCache = { at: now, value: ok };
  return ok;
}
/** 找 opencode 可执行文件：先看常见安装位置，再回退 PATH（30 秒缓存）。 */
function opencodeBinary() {
  const now = Date.now();
  if (now - ocBinCache.at < 30000) return ocBinCache.value;
  let found = '';
  for (const candidate of OPENCODE_BIN_CANDIDATES) {
    try { if (fs.existsSync(candidate)) { found = candidate; break; } } catch { /* ignore */ }
  }
  if (!found) {
    try {
      const which = spawnSync('sh', ['-lc', 'command -v opencode'], { windowsHide: true, timeout: 6000, encoding: 'utf8' });
      const hit = String(which.stdout || '').trim().split(String.fromCharCode(10))[0];
      if (hit) { try { if (fs.existsSync(hit)) found = hit; } catch { /* ignore */ } }
    } catch { /* ignore */ }
  }
  ocBinCache = { at: now, value: found };
  return found;
}
function opencodeVersion(bin) {
  const now = Date.now();
  if (ocVerCache.bin === bin && now - ocVerCache.at < 60000) return ocVerCache.value;
  let version = '';
  try {
    const r = spawnSync(bin || 'opencode', ['--version'], { windowsHide: true, timeout: 15000, encoding: 'utf8' });
    if (r.status === 0) version = String(r.stdout || '').trim().split(String.fromCharCode(10))[0].slice(0, 24);
  } catch { /* ignore */ }
  ocVerCache = { at: now, bin, value: version };
  return version;
}
function opencodeWorkspace() {
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'workspace');
}

/** 写/补 opencode 全局配置：没有 model 就补一个默认免费模型，不动用户已有配置。 */
function ensureOpencodeConfig() {
  try {
    fs.mkdirSync(path.dirname(OPENCODE_CONFIG_PATH), { recursive: true });
    let text = '';
    try { text = fs.readFileSync(OPENCODE_CONFIG_PATH, 'utf8'); } catch { /* 还没配置 */ }
    if (!text.trim()) {
      fs.writeFileSync(OPENCODE_CONFIG_PATH,
        JSON.stringify({ $schema: 'https://opencode.ai/config.json', model: OPENCODE_DEFAULT_MODEL }, null, 2) + '\n');
      return true;
    }
    if (!/"model"\s*:/.test(text)) {
      const at = text.indexOf('{');
      if (at >= 0) {
        const injected = text.slice(0, at + 1) + '\n  "model": "' + OPENCODE_DEFAULT_MODEL + '",' + text.slice(at + 1);
        fs.writeFileSync(OPENCODE_CONFIG_PATH, injected);
      }
    }
    return true;
  } catch { return false; }
}

/** 把站点配置里的 OpenCode 条目补成可用的绝对路径（bin/workspace/model）。 */
function patchOpencodeSite(binPath) {
  try {
    const cfg = readBridgeConfigFile();
    const sites = Array.isArray(cfg.sites) ? cfg.sites : [];
    const site = sites.find((entry) => entry && String(entry.id).toLowerCase() === 'opencode');
    if (!site) return false;
    let changed = false;
    const workspace = opencodeWorkspace();
    try { fs.mkdirSync(workspace, { recursive: true }); } catch { /* ignore */ }
    if (binPath && site.bin !== binPath) { site.bin = binPath; changed = true; }
    // 旧版本曾把空值错误序列化成字符串 "''"，这里一并修掉。
    if (!site.workspace || String(site.workspace) === "''" || !fs.existsSync(String(site.workspace))) {
      site.workspace = workspace; changed = true;
    }
    if (site.kind !== 'cli') { site.kind = 'cli'; changed = true; }
    if (site.provider !== 'opencode') { site.provider = 'opencode'; changed = true; }
    if (!site.model) { site.model = OPENCODE_DEFAULT_MODEL; changed = true; }
    if (changed) fs.writeFileSync(BRIDGE_CONFIG_JS, JSON.stringify(cfg, null, 2));
    return true;
  } catch { return false; }
}

/** 安装 opencode CLI（npm 全局）并自动完成配置。 */
async function installOpencodeCli() {
  resetOpencodeCaches();
  const registry = '--registry=https://registry.npmmirror.com';
  let r = await runChild('npm', ['install', '-g', 'opencode-ai', registry], 600000);
  if (!r.ok) {
    // 新版 npm 默认拦截安装脚本；个别版本需要显式放行才能落平台二进制。
    r = await runChild('npm', ['install', '-g', 'opencode-ai', registry, '--allow-scripts=opencode-ai'], 600000);
  }
  resetOpencodeCaches();
  const bin = opencodeBinary();
  if (!bin) {
    const detail = String(r.err || r.out || '').trim().split('\n').slice(-2).join(' · ').slice(0, 120);
    return { ok: false, message: '安装失败：' + (detail || '没有找到 opencode 可执行文件') };
  }
  const version = opencodeVersion(bin);
  ensureOpencodeConfig();
  patchOpencodeSite(bin);
  return { ok: true, message: 'OpenCode' + (version ? ' v' + version : '') + ' 已装好并完成配置', bin, version };
}

/** 后台安装：不占界面 pending，装完自动写配置；面板 5 秒轮询能看到状态变化。 */
function startOpencodeInstall() {
  if (opencodeInstall.running) return false;
  opencodeInstall.running = true;
  opencodeInstall.startedAt = Date.now();
  void (async () => {
    try {
      opencodeInstall.message = await installOpencodeCli();
    } catch (e) {
      opencodeInstall.message = { ok: false, message: '安装失败：' + String((e && e.message) || e) };
    } finally {
      opencodeInstall.running = false;
    }
  })();
  return true;
}


/* SETUP_ALL_V1：面板「一键配置（全部组件）」。
 * 原来的「一键配置」只配 WARP 通道；这里补齐整个插件依赖的其它项目：
 * OpenCode CLI、opencode2api（8080/8082）、CLIProxyAPI（8317）、gembridge（8320）、
 * aether（17951）、WARP/usque 通道、出口池端点 8790 和桥接 8788（不含 VPN Gate）。
 * 每一步先检查已存在/已在跑就跳过，重复点不会重复下载或重启服务。 */
let setupAllRunning = false;
let setupAllProgress = '';
let setupAllLast = null;

function setupAllNote(line) {
  try { pushLog('[一键配置] ' + line); } catch { /* ignore */ }
}

function setupPlatformInfo() {
  const osName = process.platform === 'linux' ? 'linux' : (process.platform === 'darwin' ? 'darwin' : '');
  const arch = process.arch === 'arm64' ? 'arm64' : (process.arch === 'x64' ? 'amd64' : '');
  const cpaArch = arch === 'arm64' ? 'aarch64' : 'amd64';
  return { osName, arch, cpaArch };
}

async function setupCurlText(url, timeoutMs = 20000) {
  try {
    const r = await runChild('curl', ['-fsSL', '--connect-timeout', '8', '-m', String(Math.max(3, Math.ceil(timeoutMs / 1000))), url], timeoutMs + 5000);
    return r && r.ok ? String(r.out || '') : '';
  } catch { return ''; }
}

function setupMirrorUrls(url) {
  return ['https://ghproxy.net/' + url, url, 'https://gh-proxy.com/' + url, 'https://github.moeyy.xyz/' + url];
}

async function setupDownload(urls, out, timeoutMs = 420000) {
  const sec = Math.max(30, Math.ceil(timeoutMs / 1000));
  const tried = [];
  for (const u of urls) {
    try {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      const r = await runChild('curl', ['-4', '-fsSL', '--retry', '1', '--connect-timeout', '10', '-m', String(sec), '-o', out, u], timeoutMs + 10000);
      if (r && r.ok) {
        let size = 0;
        try { size = fs.statSync(out).size; } catch { size = 0; }
        if (size > 50000) return { ok: true, url: u, bytes: size };
        tried.push('文件太小 ' + size);
      } else tried.push('失败 ' + u);
    } catch (e) { tried.push(String((e && e.message) || e).slice(0, 60)); }
  }
  return { ok: false, tried };
}

async function setupGithubAsset(repo, test, fallbacks = []) {
  const raw = await setupCurlText('https://api.github.com/repos/' + repo + '/releases/latest');
  if (raw) {
    try {
      const j = JSON.parse(raw);
      const hit = (j.assets || []).find((a) => test(String((a && a.name) || '')));
      if (hit && hit.browser_download_url) return hit.browser_download_url;
    } catch { /* ignore */ }
  }
  const n = fallbacks[0];
  return n ? 'https://github.com/' + repo + '/releases/latest/download/' + n : '';
}

async function setupExtract(file, outDir) {
  try { fs.rmSync(outDir, { recursive: true, force: true }); } catch { /* ignore */ }
  fs.mkdirSync(outDir, { recursive: true });
  if (/\.zip$/i.test(file)) {
    let r = await runChild('unzip', ['-oq', file, '-d', outDir], 120000);
    if (!r.ok) r = await runChild('python3', ['-c', 'import sys,zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', file, outDir], 120000);
    return r.ok;
  }
  let r = await runChild('tar', ['-xzf', file, '-C', outDir], 180000);
  if (!r.ok) r = await runChild('python3', ['-c', 'import sys,tarfile; tarfile.open(sys.argv[1]).extractall(sys.argv[2])', file, outDir], 180000);
  return r.ok;
}

function setupFindBinary(dir, re, minSize = 500000) {
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) { stack.push(full); continue; }
      if (!e.isFile() || !re.test(e.name)) continue;
      try { if (fs.statSync(full).size >= minSize) return full; } catch { /* ignore */ }
    }
  }
  return '';
}

async function setupWaitPort(port, ms = 12000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await probe(port, 600)) return true;
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 400));
  }
}

function setupSpawnBg(command, args, cwd, logPath) {
  let fd = 'ignore';
  try { fd = fs.openSync(logPath, 'a'); } catch { fd = 'ignore'; }
  try {
    const ch = spawn(command, args, { cwd, detached: true, stdio: ['ignore', fd, fd], env: { ...process.env } });
    ch.unref();
    return ch.pid || 0;
  } catch { return 0; }
  finally { if (typeof fd === 'number') { try { fs.closeSync(fd); } catch { /* ignore */ } } }
}

async function setupRunOpencode() {
  let bin = opencodeBinary();
  if (!bin) {
    setupAllProgress = '安装 OpenCode CLI…';
    const r = await installOpencodeCli();
    if (!r || !r.ok) return { ok: false, text: (r && r.message) || '安装失败' };
    bin = opencodeBinary();
  }
  if (!bin) return { ok: false, text: '找不到 opencode 可执行文件' };
  ensureOpencodeConfig();
  patchOpencodeSite(bin);
  const v = opencodeVersion(bin);
  return { ok: true, text: 'OpenCode' + (v ? ' v' + v : '') };
}

async function setupRunOc2api() {
  const { osName, arch } = setupPlatformInfo();
  if (!osName || !arch) return { ok: false, text: '不支持的平台 ' + process.platform + '/' + process.arch };
  const bin = path.join(PLUGIN_DIR, 'bin', 'opencode2api');
  const cfg = path.join(PLUGIN_DIR, 'bin', 'opencode2api-config.json');
  let need = true;
  try { need = !(fs.existsSync(bin) && fs.statSync(bin).size > 1000000); } catch { need = true; }
  if (need) {
    setupAllProgress = '下载 opencode2api…';
    const url = await setupGithubAsset('jasonxu114514/opencode2api',
      (n) => new RegExp('^opencode2api_.*' + osName + '_' + arch + '\\.(tar\\.gz|zip)$', 'i').test(n),
      ['opencode2api_v1.5.2_' + osName + '_' + arch + '.tar.gz']);
    if (!url) return { ok: false, text: 'GitHub 上找不到 ' + osName + '-' + arch + ' 的发布包' };
    const tmp = '/tmp/eagent-opencode2api' + (/\.zip$/i.test(url) ? '.zip' : '.tar.gz');
    const dl = await setupDownload(setupMirrorUrls(url), tmp);
    if (!dl.ok) return { ok: false, text: '下载失败' };
    const outDir = '/tmp/eagent-opencode2api-out';
    if (!(await setupExtract(tmp, outDir))) return { ok: false, text: '解压失败' };
    const exe = setupFindBinary(outDir, /opencode2api/i, 1000000);
    if (!exe) return { ok: false, text: '压缩包里没有 opencode2api' };
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.copyFileSync(exe, bin);
    fs.chmodSync(bin, 0o755);
    try { fs.rmSync(outDir, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
  if (!fs.existsSync(cfg)) {
    fs.mkdirSync(path.dirname(cfg), { recursive: true });
    fs.writeFileSync(cfg, JSON.stringify({
      listen: '127.0.0.1:8080',
      server_keys: ['local-test-key-2026', 'public'],
      zen_keys: [],
      go_keys: [],
      anonymous: true,
      warp: false,
      proxies: [],
      rotation: { enabled: false },
    }, null, 2) + '\n');
  }
  ensureOc2apiWatchdog();
  setupAllProgress = '等待 opencode2api（8080 / 8082）…';
  const up = await setupWaitPort(8080, 20000);
  const envUp = await setupWaitPort(8082, 12000);
  let warn = '';
  try {
    const c = JSON.parse(fs.readFileSync(cfg, 'utf8'));
    const nk = (Array.isArray(c.zen_keys) ? c.zen_keys.length : 0) + (Array.isArray(c.go_keys) ? c.go_keys.length : 0);
    if (!nk) warn = '；上游 Key 为空';
  } catch { /* ignore */ }
  return { ok: up && envUp, text: '8080' + (up ? '✓' : '✗') + ' · 8082' + (envUp ? '✓' : '✗') + warn };
}

function setupReadCpaPort(cfg) {
  try {
    const text = fs.readFileSync(cfg, 'utf8');
    const block = /^server:\s*\n((?:[ \t]+.*\n?)*)/m.exec(text);
    const m = block && /^[ \t]+port:\s*"?(\d{2,5})"?/m.exec(block[1]);
    return m ? Number(m[1]) : 8317;
  } catch { return 8317; }
}

async function setupRunCpa() {
  const { osName, cpaArch } = setupPlatformInfo();
  const dir = process.env.EAGENT_CPA_DIR || path.join(os.homedir(), 'workspace', 'cpa');
  const bin = path.join(dir, 'cli-proxy-api');
  const cfg = path.join(dir, 'config.yaml');
  let need = true;
  try { need = !(fs.existsSync(bin) && fs.statSync(bin).size > 5000000); } catch { need = true; }
  if (need) {
    if (!osName) return { ok: false, text: '不支持的平台' };
    setupAllProgress = '下载 CLIProxyAPI…';
    const url = await setupGithubAsset('router-for-me/CLIProxyAPI',
      (n) => new RegExp('^CLIProxyAPI_.*' + osName + '_' + cpaArch + '\\.tar\\.gz$', 'i').test(n) && !/no-plugin/i.test(n),
      ['CLIProxyAPI_8.1.43_' + osName + '_' + cpaArch + '.tar.gz']);
    if (!url) return { ok: false, text: 'GitHub 上找不到 CLIProxyAPI 发布包' };
    const tmp = '/tmp/eagent-cpa.tar.gz';
    const dl = await setupDownload(setupMirrorUrls(url), tmp);
    if (!dl.ok) return { ok: false, text: '下载失败' };
    const outDir = '/tmp/eagent-cpa-out';
    if (!(await setupExtract(tmp, outDir))) return { ok: false, text: '解压失败' };
    const exe = setupFindBinary(outDir, /^cli-proxy-api$/i, 5000000);
    if (!exe) return { ok: false, text: '压缩包里没有 cli-proxy-api' };
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(exe, bin);
    fs.chmodSync(bin, 0o755);
    try { fs.rmSync(outDir, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
  fs.mkdirSync(path.join(dir, 'auths'), { recursive: true });
  if (!fs.existsSync(cfg)) {
    fs.writeFileSync(cfg, [
      'config-version: 8',
      'server:',
      '  host: "127.0.0.1"',
      '  port: 8317',
      'access:',
      '  api-keys:',
      '    - "sk-phone-cpa-2026"',
      'oauth:',
      '  auth-dir: "' + path.join(dir, 'auths') + '"',
      'api-keys: {}',
      '',
    ].join('\n'));
  }
  const port = setupReadCpaPort(cfg);
  if (!(await probe(port, 600))) {
    setupAllProgress = '启动 CLIProxyAPI（' + port + '）…';
    setupSpawnBg(bin, ['-config', path.basename(cfg)], dir, path.join(dir, 'server.log'));
  }
  const up = await setupWaitPort(port, 15000);
  return { ok: up, text: up ? port + ' 在线' : port + ' 未起（看 ' + dir + '/server.log）' };
}

async function setupRunGembridge() {
  const dir = process.env.EAGENT_GEMBRIDGE_DIR || path.join(os.homedir(), 'opt', 'gembridge');
  const target = path.join(dir, 'bridge.mjs');
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(target)) {
    const src = path.join(PLUGIN_DIR, 'scripts', 'gembridge-bridge.mjs');
    if (!fs.existsSync(src)) return { ok: false, text: '缺 bridge.mjs（应随插件 scripts/gembridge-bridge.mjs）' };
    fs.copyFileSync(src, target);
  }
  let up = await probe(8320, 600);
  if (!up) {
    setupAllProgress = '启动 gembridge（8320）…';
    setupSpawnBg(process.execPath || 'node', [target], dir, path.join(dir, 'bridge.log'));
    up = await setupWaitPort(8320, 10000);
  }
  return { ok: up, text: up ? '8320 在线' : '8320 未起' };
}

async function setupRunAether() {
  const { osName, arch } = setupPlatformInfo();
  const dir = process.env.EAGENT_AETHER_DIR || path.join(os.homedir(), 'opt', 'aether');
  const bin = path.join(dir, 'aether');
  let need = true;
  try { need = !(fs.existsSync(bin) && fs.statSync(bin).size > 5000000); } catch { need = true; }
  if (need) {
    if (!osName || !arch) return { ok: false, text: '不支持的平台 ' + process.platform + '/' + process.arch };
    const cands = osName === 'darwin'
      ? [arch === 'arm64' ? 'aether-macos-arm64.tar.gz' : 'aether-macos-x86_64.tar.gz']
      : (arch === 'arm64'
        ? ['aether-linux-arm64.tar.gz', 'aether-linux-aarch64-musl.tar.gz']
        : ['aether-linux-x86_64.tar.gz']);
    setupAllProgress = '下载 aether…';
    const url = await setupGithubAsset('CluvexStudio/Aether', (n) => cands.includes(n), cands);
    if (!url) return { ok: false, text: 'GitHub 上找不到 aether 发布包' };
    const tmp = '/tmp/eagent-aether.tar.gz';
    const dl = await setupDownload(setupMirrorUrls(url), tmp, 300000);
    if (!dl.ok) return { ok: false, text: 'aether 下载失败' };
    const outDir = '/tmp/eagent-aether-out';
    if (!(await setupExtract(tmp, outDir))) return { ok: false, text: 'aether 解压失败' };
    const exe = setupFindBinary(outDir, /^aether$/i, 5000000);
    if (!exe) return { ok: false, text: '压缩包里没有 aether 可执行文件' };
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(exe, bin);
    fs.chmodSync(bin, 0o755);
    try { fs.rmSync(outDir, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
  try {
    const binDir = path.join(os.homedir(), 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    for (const name of ['aether-ctl', 'aether-ensure', 'aether-watch']) {
      const dst = path.join(binDir, name);
      if (fs.existsSync(dst)) continue;
      const src = path.join(PLUGIN_DIR, 'scripts', name);
      if (fs.existsSync(src)) { fs.copyFileSync(src, dst); fs.chmodSync(dst, 0o755); }
    }
  } catch { /* ignore */ }
  let up = await probe(17951, 600);
  if (!up) {
    const ctl = path.join(binDir, 'aether-ctl');
    if (fs.existsSync(ctl)) {
      setupAllProgress = '启动 aether（17951）…';
      await runChild('bash', [ctl, 'start'], 20000);
    }
    up = await setupWaitPort(17951, 12000);
  }
  return { ok: up, text: up ? '17951 在线' : '17951 未起（看 ' + dir + '/run/aether.log）' };
}

async function setupRunRelaySync() {
  try {
    const r = syncRelayProvider();
    try { relayModelsCache.at = 0; relayPingAsync(); } catch { /* ignore */ }
    return { ok: !!(r && r.ok), text: r && r.ok ? (r.models ? '已同步 ' + r.models + ' 个模型' : '已同步（无模型）') : String((r && r.error) || '同步失败').slice(0, 60) };
  } catch (e) { return { ok: false, text: String((e && e.message) || e).slice(0, 60) }; }
}

function ensureCoreCredentials() {
  try {
    const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
    const file = path.join(home, '.credentials.yaml');
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { text = ''; }
    const need = {};
    if (!/^\s*EAGENT_POOL_API_KEY:/m.test(text)) need.EAGENT_POOL_API_KEY = 'local-test-key-2026';
    if (!/^\s*EAGENT_EXIT_POOL_API_KEY:/m.test(text)) need.EAGENT_EXIT_POOL_API_KEY = 'sk-exit-' + randomUUID().replace(/-/g, '').slice(0, 16);
    const keys = Object.keys(need);
    if (!keys.length) return { ok: true, changed: false, added: [] };
    const lines = text ? text.split('\n') : [];
    const adds = keys.map((k) => '  ' + k + ': ' + need[k]);
    const refsAt = lines.findIndex((l) => /^refs:\s*(#.*)?$/.test(l));
    if (refsAt < 0) {
      while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
      lines.push('refs:', ...adds, '');
    } else {
      let end = lines.length;
      for (let i = refsAt + 1; i < lines.length; i += 1) {
        const line = lines[i];
        if (!line.trim() || line.startsWith('#')) continue;
        if (!/^\s/.test(line)) { end = i; break; }
      }
      let at = end;
      while (at > refsAt + 1 && !lines[at - 1].trim()) at -= 1;
      lines.splice(at, 0, ...adds);
    }
    fs.mkdirSync(home, { recursive: true });
    if (text) { try { fs.copyFileSync(file, file + '.bak-' + Date.now()); } catch { /* ignore */ } }
    fs.writeFileSync(file, lines.join('\n'));
    for (const k of keys) { try { if (!process.env[k]) process.env[k] = need[k]; } catch { /* ignore */ } }
    return { ok: true, changed: true, added: keys };
  } catch (e) {
    return { ok: false, changed: false, added: [], error: String((e && e.message) || e).slice(0, 80) };
  }
}

async function setupRunProfile() {
  const cred = ensureCoreCredentials();
  const cp = syncCoreProviders();
  if (!cred.ok || !cp.ok) return { ok: false, text: String(cred.error || cp.error || '配置写入失败').slice(0, 80) };
  const bits = [];
  if (cred.changed) bits.push('补凭据 ' + cred.added.join('、'));
  if (cp.changed) bits.push('补 provider ' + (cp.added.join('、') || '已写'));
  if (!bits.length) return { ok: true, text: 'provider / 凭据已就绪' };
  return { ok: true, text: bits.join('；') + '（重启引擎生效）' };
}

async function runWarpChannelSetup(onProgress = () => {}) {
  const say = (t) => { try { onProgress(String(t)); } catch { /* ignore */ } };
  try {
    say('准备组件…');
    const bin = await ensureWarpBin({
      onLog: (e) => { if (e && e.kind) say(e.kind === 'download' ? '下载组件…' : String(e.text || e.kind)); },
    });
    if (!bin.ok) {
      const why = `组件下载失败：${(bin.errors || [])[0] || '网络不通'}`;
      say('改用 WireGuard…');
      await startChannelFlow({ inner: true, preError: why });
      return;
    }
    let accounts = [];
    try { accounts = listWarpAccounts(); } catch { accounts = []; }
    if (!accounts.length) {
      say('注册账号…');
      let reg = null;
      let regErr = null;
      try {
        reg = await registerWarpAccount({
          onLog: (e) => { if (e && e.text) say(String(e.text)); },
        });
      } catch (e) { regErr = e; reg = null; }
      if (!reg || !reg.id) {
        const why = `注册账号失败：${(regErr && regErr.message) || '网络不通'}`;
        say('改用 WireGuard…');
        await startChannelFlow({ inner: true, preError: why });
        return;
      }
    }
    say('停掉上一轮…');
    await startChannelFlow({ inner: true });
  } catch (e) {
    lastWarpRun = { at: Date.now(), ok: false, error: String((e && e.message) || e).slice(0, 200) };
  }
}

async function setupRunWarp() {
  const before = warpStatus().running.length;
  if (before > 0) return { ok: true, text: '已有 ' + before + ' 条通道在跑' };
  const wasRunning = warpRunning;
  if (!wasRunning) { warpRunning = true; warpAction = '一键配置（全部）'; warpProgress = '准备组件…'; }
  try {
    await runWarpChannelSetup((t) => { setupAllProgress = 'WARP：' + t; if (!wasRunning) warpProgress = t; });
  } finally {
    if (!wasRunning) { warpRunning = false; warpAction = ''; warpProgress = ''; }
  }
  const after = warpStatus().running.length;
  const ok = after > 0 || !!(lastWarpRun && lastWarpRun.ok);
  return { ok, text: ok ? after + ' 条通道在跑' : String((lastWarpRun && lastWarpRun.error) || '通道未起来').slice(0, 60) };
}

async function setupRunExitPool() {
  ensureExitPoolOpenAiServer();
  try { ensureBridge(); } catch { /* ignore */ }
  const a = await setupWaitPort(8790, 12000);
  const b = await setupWaitPort(8788, 8000);
  return { ok: a, text: '8790' + (a ? '✓' : '✗') + ' · 8788' + (b ? '✓' : '✗') };
}

async function runAllSetup() {
  const results = [];
  const step = async (label, fn) => {
    setupAllProgress = '准备：' + label;
    setupAllNote('开始 ' + label);
    let r = null;
    try { r = await fn(); } catch (e) { r = { ok: false, text: String((e && e.message) || e).slice(0, 100) }; }
    if (!r || typeof r !== 'object') r = { ok: !!r, text: '' };
    const item = { label, ok: !!r.ok, text: String(r.text || '') };
    results.push(item);
    setupAllNote((item.ok ? 'OK ' : 'FAIL ') + label + '：' + item.text);
  };
  await step('OpenCode 终端', setupRunOpencode);
  await step('opencode2api（8080/8082）', setupRunOc2api);
  await step('CLIProxyAPI（8317）', setupRunCpa);
  await step('gembridge（8320）', setupRunGembridge);
  await step('aether 美国出口（17951）', setupRunAether);
  await step('EAgent provider / 凭据', setupRunProfile);
  await step('中转站模型同步', setupRunRelaySync);
  await step('WARP 通道（usque）', setupRunWarp);
  await step('出口池端点 8790 / 桥接 8788', setupRunExitPool);
  const failed = results.filter((r) => !r.ok);
  setupAllLast = {
    at: Date.now(),
    ok: failed.length === 0,
    failed: failed.map((r) => r.label),
    lines: results,
    short: failed.length ? '缺 ' + failed.length + ' 项' : '全部就绪',
  };
  setupAllNote('完成：' + setupAllLast.short + (failed.length ? '（' + failed.map((r) => r.label).join('、') + '）' : ''));
  return setupAllLast;
}


/** 逐项检查「adb → 无线调试 → CDP 转发 → 桥接服务」，返回面板要显示的配置状态。 */
async function runEagentSetupCheck() {
  const out = {
    adb: { ok: false, text: '' },
    wifi: { ok: false, text: '' },
    cdp: { ok: false, text: '' },
    bridge: { ok: false, text: '' },
    summary: '',
    summaryTone: 'muted',
  };
  // 1) adb 工具
  // text = 完整提示（放副标题，能换行全显）；short = 右侧短标签（宽度有限，只放结论）。
  // 之前把长提示塞在 trailing 里，App 会按列宽截断，用户看到的是一半的话（m08668）。
  if (adbAvailable()) {
    out.adb = { ok: true, short: '已安装', text: '已安装' };
  } else {
    const canAuto = aptAvailable() && isRootUser();
    out.adb = {
      ok: false,
      short: '未安装',
      text: canAuto ? '未安装 · 点此行自动装' : '未安装 · 需手动装',
    };
  }
  // 2) 设备连接：adb 是否已连上设备（无线调试或热点固定端口 5555 任一都算）
  let adbDevice = '';
  try {
    const r = await runChild('adb', ['devices'], 8000);
    for (const ln of String(r.out || '').split('\n').slice(1)) {
      const m = ln.trim().match(/^(\S+)\s+device\b/);
      if (m) { adbDevice = m[1]; break; }
    }
  } catch (e) { swallow(e, 'index.js:3224'); }
  if (adbDevice) {
    out.wifi = { ok: true, short: '已连接', text: `已连接 ${adbDevice}` };
  } else {
    out.wifi = {
      ok: false,
      short: '未连接',
      text: '未连接 · 开无线调试后点此行',
    };
  }
  // 3) CDP 转发（9228 通不通）
  const port = readCdpPort();
  const cdpUp = await probeHostPort('127.0.0.1', port);
  out.cdp = cdpUp
    ? { ok: true, short: '通', text: `127.0.0.1:${port}` }
    : { ok: false, short: '不通', text: `127.0.0.1:${port} 连不上 · 点此行转发` };
  // 4) 桥接服务（8788）
  let bridgeStatus = null;
  try {
    const res = await loopbackFetch(`${BRIDGE_URL}/status`, {}, { fetcher: globalThis.fetch, attempts: 1 });
    bridgeStatus = await res.json();
  } catch (_) { /* 桥接没在跑 */ }
  if (bridgeStatus && bridgeStatus.ok) {
    out.bridge = {
      ok: true,
      short: bridgeStatus.cdp ? '在跑' : '半通',
      text: bridgeStatus.cdp
        ? `在跑${bridgeStatus.site && (bridgeStatus.site.name || bridgeStatus.site.id) ? ' · ' + (bridgeStatus.site.name || bridgeStatus.site.id) : ''}`
        : '在跑，浏览器没连上 · 点此行',
    };
  } else {
    out.bridge = { ok: false, short: '未启动', text: '未启动 · 点此行启动' };
  }
  // 5) OpenCode 终端（可选）：装了就能在本机跑 CLI 模型
  const ocBin = opencodeBinary();
  if (ocBin) {
    const ocVer = opencodeVersion(ocBin);
    out.opencode = { ok: true, short: '已安装', text: '已安装' + (ocVer ? ' v' + ocVer : '') };
  } else if (opencodeInstall.running) {
    out.opencode = { ok: false, short: '安装中', text: '正在安装…' };
  } else {
    out.opencode = {
      ok: false,
      short: '未安装',
      text: npmAvailable() ? '未安装 · 点此行自动装' : '未安装 · 缺 npm',
    };
  }
  // 汇总
  const allOk = out.adb.ok && out.wifi.ok && out.cdp.ok && out.bridge.ok && !!bridgeStatus && bridgeStatus.cdp;
  out.summary = allOk ? '全部就绪，可以开始使用' : '有项目未配置，点对应行处理';
  out.summaryTone = allOk ? 'good' : 'warn';
  return out;
}

/**
 * EAGENT_PANEL_VIEW_V1（m16501）：面板视图体从 registerDshGo 里抽出来。
 * 它是纯函数（只读 panelModel()/caps 与模块级常量，不碰 dshGo/HOST/lf 这些闭包），
 * 所以可以直接搬到顶层 —— registerDshGo 因此短了 142 行。
 */
// RT_GROUP_TAG：参数合成一张表后，用两字简称标出这行属于哪一组（手机屏窄，省地方）。
const RT_GROUP_TAG = { '出口 IP 池': '出口池', '通道与账号': '通道', '测试': '测试', '发送': '发送', '面板': '面板' };

/**
 * BACKUP_EXITS_V2：面板「备用出口 ip」——把**所有**接入通道都摆出来。
 *
 * 用户问：「怎么就只有一个本机直连？VPN Gate 呢？两条服务器呢？」
 * 原因是 V1 只列 warpStatus().running（本机 WARP 隧道）+ 直连，
 * 而「服务器」和「VPN Gate」走的是另外两种形态，从来没进过这个列表：
 *
 *   ① 上游网关（服务器）：ssh -L 把远端 opencode2api 映射到本机端口，
 *      出口 IP 是那台服务器的公网 IP —— 独立额度桶，是本插件最实用的备胎。
 * 直连 + 服务器网关统一在下面拼成一份列表；VPN Gate / 静态 socks 不再列出。
 * 探测结果落在
 * .warp/backup-state.json（WARP 仍用 exit-state.json）。
 */
const BACKUP_STATE_PATH = path.join(PLUGIN_DIR, '.warp', 'backup-state.json');

function readBackupState() {
  try {
    const d = JSON.parse(fs.readFileSync(BACKUP_STATE_PATH, 'utf8'));
    return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
  } catch { return {}; }
}

function markBackupState(id, patch) {
  try {
    const all = readBackupState();
    all[String(id)] = { ...(all[String(id)] || {}), ...patch, at: Date.now() };
    fs.mkdirSync(path.dirname(BACKUP_STATE_PATH), { recursive: true });
    fs.writeFileSync(BACKUP_STATE_PATH, JSON.stringify(all, null, 1));
  } catch { /* ignore */ }
}

// BACKUP_PROBE_MODEL_V1：备用出口 ip 只管「这条路通不通」，不借用通道当前的模型。
// 通道的模型属于通道（用户自己选的那个），出口探测固定用免费模型，
// 否则面板上「备用出口」和「通道模型」会互相牵连 —— 改通道模型就改了探测结果。
const BACKUP_PROBE_MODEL = (() => {
  const list = Array.isArray(DEFAULT_BRIDGE_MODELS) ? DEFAULT_BRIDGE_MODELS : [];
  const free = list.find((m) => /free$/i.test(String(m)));
  return String(free || list[0] || 'deepseek-v4.1-flash-free');
})();

/** 把所有接入形态拉平成行；纯描述，不发请求。 */
function backupExitDescriptors() {
  const rows = [];
  // ① 直连
  rows.push({ id: 'direct', kindType: 'direct', label: '直连（本机公网 IP）', sub: '直连 · 不经任何出口' });
  // ② 上游网关：任何 bridge 站点，只要 baseUrl 不是本机 8080（那就是另一个 IP）
  for (const site of readSites()) {
    if (String(site.kind || '').toLowerCase() !== 'bridge') continue;
    const baseUrl = String(site.baseUrl || '').trim();
    if (!baseUrl) continue;
    if (new RegExp('^https?://(?:127\\.0\\.0\\.1|localhost):' + OC2API_PORT + '\\b', 'i').test(baseUrl)) continue;
    // EXIT_IP_COL_V1：这一行要显示「这台服务器的公网出口 IP」，不是隧道地址
    // （127.0.0.1:18081 只是 ssh -L 的本地端口，对用户毫无意义）。
    // 站点配置里带 exitIp 就直接用，否则退回 baseUrl。
    const exitIp = String(site.exitIp || '').trim();
    rows.push({
      id: 'site:' + site.id,
      kindType: 'site',
      site,
      label: exitIp ? ((site.name || site.id) + ' · ' + exitIp) : ((site.name || site.id) + '（服务器）'),
      sub: exitIp || baseUrl.replace(/^https?:\/\//, ''),
    });
  }
  // ③ 本机 WARP 隧道：用户明确说「warp 隧道就不用了，出口 IP 池本来就是它」，
  //    所以这一栏不再显示（隧道仍可被出口 IP 池使用，只是不占备用通道的位置）。
  return rows;
}

const BACKUP_KIND_TEXT = { usable: '可用', quota: '额度', network: '不通', blocked: '受限', unavailable: '下线' };


/**
 * LIVE_PORTS_V1：/proc 里真正在 LISTEN 的端口（判断出口隧道死没死，别信缓存）。
 * 背景：exit-state.json 是缓存（30 分钟内都算新鲜），隧道进程走了它不会立刻变，
 * 面板就会一片绿 —— 实测 20 条全绿、0 个监听、每个请求 17ms 直接被拒。
 */
function listeningPortsSet() {
  const out = new Set();
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 4 || cols[3] !== '0A') continue;
      const portHex = (cols[1] || '').split(':')[1];
      if (!portHex) continue;
      const port = parseInt(portHex, 16);
      if (Number.isFinite(port)) out.add(port);
    }
  }
  return out;
}


/**
 * PUBLIC_IP_V1：本机当前公网出口 IP（写进 .warp/public-ip.json 缓存）。
 * 面板要显示「直连 · x.x.x.x」，但 data 回调是 5 秒一次、不能每次都去拉 trace，
 * 所以：先读缓存，超过 10 分钟才在后台刷新，绝不阻塞面板。
 */
const PUBLIC_IP_PATH = path.join(PLUGIN_DIR, '.warp', 'public-ip.json');
let publicIpFetching = false;

function readPublicIpCached() {
  try {
    const d = JSON.parse(fs.readFileSync(PUBLIC_IP_PATH, 'utf8'));
    return { ip: String(d.ip || ''), at: Number(d.at) || 0 };
  } catch { return { ip: '', at: 0 }; }
}

function refreshPublicIpInBackground() {
  if (publicIpFetching) return;
  publicIpFetching = true;
  Promise.resolve()
    .then(async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 6000);
      try {
        const res = await fetch('https://www.cloudflare.com/cdn-cgi/trace', { signal: ctrl.signal });
        const text = await res.text();
        const ip = (text.match(/^ip=(.+)$/m) || [])[1] || '';
        if (ip) {
          fs.mkdirSync(path.dirname(PUBLIC_IP_PATH), { recursive: true });
          fs.writeFileSync(PUBLIC_IP_PATH, JSON.stringify({ ip, at: Date.now() }));
        }
      } catch { /* ignore */ } finally { clearTimeout(timer); }
    })
    .finally(() => { publicIpFetching = false; });
}


/* ------------------------------------------------------------------
 * OC_POOL_V1 —— OpenCode 账号池（照 cmdc-pak 的思路：额度挂在账号上）
 *
 * cmdc-pak 的做法（我们拆出来的）：每个账号存登录态，读上游的
 * five_hour / weekly / monthly 三档窗口，命中 usage_limit 就切下一个账号。
 * 这里用 eagent 已有的东西复刻，不引入新的二进制：
 *   · 账号 = 一个 opencode.ai 的 API Key（zen 池）
 *   · 切换 = 把池子里的 key 全写进 opencode2api，再让管理端热载（不重启、不断流）
 *   · 状态 = 探测结果 + resetInMs 记在 .warp/opencode-pool.json
 * ------------------------------------------------------------------ */
const OC_POOL_PATH = path.join(PLUGIN_DIR, '.warp', 'opencode-pool.json');
const OC2API_CFG = path.join(PLUGIN_DIR, 'bin', 'opencode2api-config.json');

function readOcPool() {
  try {
    const d = JSON.parse(fs.readFileSync(OC_POOL_PATH, 'utf8'));
    // OC_POOL_FIELDS_V1：**读回来必须保留所有字段**，不能只挑 4 个。
    // 原来这里只返回 accounts/activeId/state/autoRotate，于是 probeOcAccountsAll
    // 写进去的 probeCursor / ipQuotaAt / ipQuotaResetInMs / lastProbe 下一次读就丢了 ——
    // 面板永远看到「上次测到 16 个可用」，限流提示和行尾「限流」都显示不出来。
    // 用 ...d 打底，保证以后加的新字段也不会在读写之间被吞掉。
    return {
      ...d,
      accounts: Array.isArray(d.accounts) ? d.accounts : [],
      activeId: String(d.activeId || ''),
      state: d.state && typeof d.state === 'object' ? d.state : {},
      // OC_ROTATE_SWITCH_V1：默认开；只有显式关掉才只用一个账号。
      autoRotate: d.autoRotate !== false,
      probeCursor: Number(d.probeCursor) || 0,
      ipQuotaAt: Number(d.ipQuotaAt) || 0,
      ipQuotaResetInMs: Number(d.ipQuotaResetInMs) || 0,
      activeLockAt: Number(d.activeLockAt) || 0,
      lastProbe: d.lastProbe && typeof d.lastProbe === 'object' ? d.lastProbe : null,
    };
  } catch { return { accounts: [], activeId: '', state: {}, autoRotate: true, probeCursor: 0, ipQuotaAt: 0, ipQuotaResetInMs: 0, activeLockAt: 0, lastProbe: null }; }
}

function writeOcPool(pool) {
  try {
    fs.mkdirSync(path.dirname(OC_POOL_PATH), { recursive: true });
    fs.writeFileSync(OC_POOL_PATH, JSON.stringify(pool, null, 1));
  } catch { /* ignore */ }
}

function maskKey(k) {
  const v = String(k || '');
  if (!v) return '（无 key）';
  if (v.length <= 10) return v.slice(0, 3) + '***';
  return v.slice(0, 6) + '…' + v.slice(-4);
}

/* OC_MANAGE_V1：账号池「点一行 → 使用 / 修改 / 删除 / 复制邮箱 / 复制 API Key」。
 * 为什么是点按不是长按：dsh-go 原生 list 的行只允许 title/subtitle/trailing/icon/tone/action，
 * 没有 longPress / swipeActions（view.schema.json 的 listNode，additionalProperties:false）。
 * 点行即切为在用；修改 / 删除 / 复制邮箱 / 复制 Key 放下面，选中态放模块级变量，
 * 面板心跳每次带出去，5 秒后不会丢。 */
let ocSelId = '';
let ocEditId = '';
let ocDelArmed = '';
let ocDelArmedAt = 0;
// EXIT_MANAGE_V1：出口 IP 池选中项的删除二次确认。
let exitDelArmed = '';
let exitDelArmedAt = 0;
let ocForm = { email: '', key: '', label: '' };
function ocResetForm() { ocForm = { email: '', key: '', label: '' }; }
function ocAccName(acc) {
  return String((acc && acc.email) || '').trim() || String((acc && acc.label) || '').trim() || maskKey(acc && acc.key);
}
function ocManageData() {
  const pool = readOcPool();
  const acc = pool.accounts.find((a) => a.id === ocSelId);
  return {
    ocSel: acc ? acc.id : '',
    ocSelTitle: acc
      ? ('已选中：' + ocAccName(acc) + (acc.id === pool.activeId ? '（正在用）' : '') + (ocEditId === acc.id ? '（修改中：去「添加」页改表，点「保存修改」；Key 留空 = 不改）' : ''))
      : '点上面某个账号即切换为在用，下面出现 修改 / 删除 / 复制邮箱 / 复制 API Key',
    ocSelTone: acc ? 'info' : 'muted',
    ocSubmitLabel: ocEditId ? '保存修改' : '保存邮箱账号',
  };
}

/** EXIT_MANAGE_V1：出口 IP 池面板的「已选中」状态，对齐账号池面板的管理区。 */
function exitManageData() {
  const proxy = readPinnedProxy();
  const list = readBridgeProxies();
  if (!proxy || !list.includes(proxy)) {
    return { exitSelTitle: '点上面某条出口，下面出现 换 IP / 删除 / 复制出口 / 复制 /64', exitSelTone: 'muted' };
  }
  const m = /^socks5:\/\/127\.0\.0\.1:(\d+)$/i.exec(proxy);
  let title;
  if (m) {
    const port = Number(m[1]);
    let seg = '';
    try { seg = segOfPort(port) || ''; } catch { /* ignore */ }
    title = '已选中：' + (seg ? `${seg}:${port}` : `本机 WARP 出口 :${port}`) + '（正在用）';
  } else {
    title = '已选中：' + (redactProxyText(proxy) || proxy) + '（正在用）';
  }
  return { exitSelTitle: title, exitSelTone: 'info' };
}

/* ACC_FILE_V1：账号文件导入 / 导出。
 * 出口 IP 池导的是 WARP 设备凭证（.warp/accounts/<id>.json）；
 * 账号池导的是 opencode 邮箱账号（.warp/opencode-pool.json 的 accounts）。
 * 导出文件写到 /sdcard/Download/DSH-Go/，手机文件管理器里直接能拿到。
 * 文件里含私钥 / API Key，只用于自己设备间迁移。 */
const EAGENT_EXPORT_DIR = process.platform === 'win32'
  ? path.join(os.homedir(), 'Downloads', 'DSH-Go')
  : '/sdcard/Download/DSH-Go';

function exportStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 解析 WARP 账号文件：支持导出的包裹、账号数组、单个 config、id→config 映射。 */
function parseWarpAccountBundle(text) {
  let j;
  try { j = JSON.parse(text); } catch { return { accounts: [], skipped: 1, error: '不是 JSON' }; }
  const out = [];
  let skipped = 0;
  const pushCfg = (cfg) => {
    if (cfg && typeof cfg === 'object' && cfg.config && typeof cfg.config === 'object') cfg = cfg.config;
    if (!cfg || typeof cfg !== 'object' || !cfg.private_key
      || !(cfg.endpoint_v4 || cfg.endpoint_h2_v4 || cfg.endpoint_v6 || cfg.endpoint_h2_v6)) {
      skipped += 1;
      return;
    }
    out.push(cfg);
  };
  if (Array.isArray(j)) j.forEach(pushCfg);
  else if (j && Array.isArray(j.accounts)) j.accounts.forEach(pushCfg);
  else if (j && typeof j === 'object') {
    if (j.private_key) pushCfg(j);
    else Object.values(j).forEach(pushCfg);
  }
  return { accounts: out, skipped };
}

/** 把 WARP 账号写进 .warp/accounts/，同名文件视为已有账号，跳过。 */
function importWarpAccountConfigs(configs) {
  const dir = path.join(PLUGIN_DIR, '.warp', 'accounts');
  fs.mkdirSync(dir, { recursive: true });
  let added = 0;
  let skipped = 0;
  let invalid = 0;
  for (const cfg of configs) {
    try {
      const rawId = String(cfg.id || '').trim();
      const id = /^[A-Za-z0-9._-]{1,100}$/.test(rawId)
        ? rawId
        : ('imp-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8));
      const dest = path.join(dir, id + '.json');
      if (fs.existsSync(dest)) { skipped += 1; continue; }
      fs.writeFileSync(dest, JSON.stringify({ ...cfg, id }));
      added += 1;
    } catch { invalid += 1; }
  }
  return { added, skipped, invalid };
}

function exportWarpAccountsToFile() {
  const dir = path.join(PLUGIN_DIR, '.warp', 'accounts');
  const names = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  const accounts = [];
  for (const f of names) {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (!cfg || !cfg.private_key) continue;
      accounts.push(cfg);
    } catch { /* 跳过坏文件 */ }
  }
  fs.mkdirSync(EAGENT_EXPORT_DIR, { recursive: true });
  const file = path.join(EAGENT_EXPORT_DIR, 'eagent-warp-accounts-' + exportStamp() + '.json');
  fs.writeFileSync(file, JSON.stringify({ v: 1, kind: 'eagent-warp-accounts', exportedAt: Date.now(), count: accounts.length, accounts }));
  return { file, count: accounts.length };
}

function exportOcAccountsToFile() {
  const pool = readOcPool();
  const accounts = (pool.accounts || [])
    .filter((a) => a && String(a.key || '').trim())
    .map((a) => ({ email: String(a.email || ''), label: String(a.label || ''), key: String(a.key || ''), addedAt: Number(a.addedAt) || 0 }));
  fs.mkdirSync(EAGENT_EXPORT_DIR, { recursive: true });
  const file = path.join(EAGENT_EXPORT_DIR, 'eagent-opencode-accounts-' + exportStamp() + '.json');
  fs.writeFileSync(file, JSON.stringify({ v: 1, kind: 'eagent-opencode-accounts', exportedAt: Date.now(), count: accounts.length, accounts }));
  return { file, count: accounts.length };
}

/** 合并邮箱账号：按 Key 去重，保留原池里的状态 / 在用账号。 */
function mergeOcAccounts(pool, list, now = Date.now()) {
  const have = new Set(pool.accounts.map((a) => String(a.key || '').trim()));
  let added = 0;
  let skipped = 0;
  let invalid = 0;
  let n = 0;
  for (const it of list) {
    const key = String((it && it.key) || '').trim();
    const email = String((it && it.email) || '').trim();
    const label = String((it && it.label) || '').trim();
    if (!key || /\s/.test(key) || key.length < 8) { invalid += 1; continue; }
    if (have.has(key)) { skipped += 1; continue; }
    have.add(key);
    let id;
    do { id = 'k' + now.toString(36) + (n++).toString(36); } while (pool.accounts.some((a) => a.id === id));
    pool.accounts.push({ id, label: label || email || ('账号 ' + (pool.accounts.length + 1)), email, key, addedAt: now });
    added += 1;
  }
  return { added, skipped, invalid };
}

function importOcAccountsFromText(text) {
  let j;
  try { j = JSON.parse(text); } catch { return { error: '不是 JSON' }; }
  let list;
  if (Array.isArray(j)) list = j;
  else if (j && Array.isArray(j.accounts)) list = j.accounts;
  else if (j && typeof j === 'object') list = [j];
  else list = [];
  const pool = readOcPool();
  const r = mergeOcAccounts(pool, list);
  if (r.added) {
    if (!pool.activeId) {
      pool.activeId = pool.accounts[0].id;
      pool.activeLockAt = Date.now();
    }
    writeOcPool(pool);
    applyOcPoolActive();
  }
  return r;
}

/** 杀掉本机 opencode2api；看护进程 4 秒内会用新配置拉起来。
 *  OC2API_KILL_BY_CMDLINE_V1：proot 下 /proc/<pid>/exe 指向 proot 垫片
 *  （libtawcroot.so），按 exe 结尾认不出真正的 opencode2api —— 结果「切账号」
 *  只改了配置、网关没重启，继续用旧 key 计费，看起来切了其实没切。
 *  改成按 cmdline 里的 opencode2api + --config 识别。 */
function restartOc2api() {
  let killed = 0;
  if (process.platform === 'win32') {
    try {
      const ps = "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'opencode2api.exe' -and $_.CommandLine -match 'opencode2api-config\\.json' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
      const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 8000, windowsHide: true });
      return r && r.status === 0 ? 1 : 0;
    } catch { return 0; }
  }
  try {
    for (const d of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue;
      const pid = Number(d);
      if (pid === process.pid) continue;
      try {
        const cmd = fs.readFileSync('/proc/' + d + '/cmdline', 'utf8');
        if (cmd.includes('opencode2api') && cmd.includes('opencode2api-config.json')) {
          process.kill(pid, 'SIGKILL');
          killed += 1;
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return killed;
}

/* OC_HOT_RELOAD_V1：不重启网关也能换 key。
 * opencode2api 的管理端（127.0.0.1:8081）支持 POST /api/config/reload：
 * 从磁盘重读配置，Key 等设置对**新请求**立即生效，正在进行的回复不受影响。
 * 管理端密码在开启时随机生成，存在 .warp/oc2api-admin.key。 */
const OC_ADMIN_URL = `http://127.0.0.1:${OC2API_ADMIN_PORT}`;
const OC_ADMIN_KEY = path.join(PLUGIN_DIR, '.warp', 'oc2api-admin.key');
let ocAdminSession = { cookie: '', csrf: '', at: 0 };

async function ocAdminLogin() {
  let pw = '';
  try { pw = fs.readFileSync(OC_ADMIN_KEY, 'utf8').trim(); } catch { return false; }
  if (!pw) return false;
  try {
    const r = await fetch(OC_ADMIN_URL + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: OC_ADMIN_URL },
      body: JSON.stringify({ username: 'admin', password: pw }),
      signal: AbortSignal.timeout(4000),
    });
    if (!r.ok) return false;
    const many = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
    const cookies = (many.length ? many : [r.headers.get('set-cookie') || ''])
      .map((c) => String(c).split(';')[0])
      .filter(Boolean)
      .join('; ');
    const j = await r.json().catch(() => ({}));
    if (!j || !j.csrf_token) return false;
    ocAdminSession = { cookie: cookies, csrf: String(j.csrf_token), at: Date.now() };
    return true;
  } catch { return false; }
}

// OC_OAUTH_V1：Go OAuth 设备码登录（复刻 cmdc-pak 的 opencode 登录态机制）。
// 流程：POST /api/go/auth/start 拿 verification_url + user_code + pending.id，
// 用户浏览器打开 verification_url 登录授权，后台每 5 秒 POST /api/go/auth/poll。
// 授权成功 connected=true，网关会把 go 订阅登录态（refresh_token 等）存服务端。
let ocGoAuth = { pendingId: '', polling: false, timer: null, last: null };

async function ocAdminFetch(path, opts = {}) {
  if (!ocAdminSession.csrf || Date.now() - ocAdminSession.at > 10 * 60 * 1000) {
    if (!(await ocAdminLogin())) return null;
  }
  const method = String(opts.method || 'GET').toUpperCase();
  const headers = {
    'x-csrf-token': ocAdminSession.csrf,
    cookie: ocAdminSession.cookie,
    origin: OC_ADMIN_URL,
    ...(opts.body ? { 'content-type': 'application/json' } : {}),
  };
  const res = await fetch(OC_ADMIN_URL + path, {
    method,
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(Number(opts.timeoutMs) || 6000),
  });
  if (res.status === 401 || res.status === 403) {
    ocAdminSession = { cookie: '', csrf: '', at: 0 };
    return null;
  }
  return res.json().catch(() => ({}));
}

function ocGoAuthStopPolling() {
  if (ocGoAuth.timer) { clearInterval(ocGoAuth.timer); ocGoAuth.timer = null; }
  ocGoAuth.polling = false;
}

function ocGoAuthStartPolling() {
  if (ocGoAuth.polling) return;
  ocGoAuth.polling = true;
  ocGoAuth.timer = setInterval(async () => {
    if (!ocGoAuth.pendingId) { ocGoAuthStopPolling(); return; }
    try {
      const j = await ocAdminFetch('/api/go/auth/poll', { method: 'POST', body: { id: ocGoAuth.pendingId }, timeoutMs: 8000 });
      if (!j) { ocGoAuthStopPolling(); return; }
      ocGoAuth.last = j;
      if (j.connected) {
        ocGoAuthStopPolling();
        // 连接成功：把网关切到 go 通道，并记录账号信息。
        try {
          const cfg = JSON.parse(fs.readFileSync(OC2API_CFG, 'utf8'));
          if (cfg.prefer !== 'go') { cfg.prefer = 'go'; fs.writeFileSync(OC2API_CFG, JSON.stringify(cfg, null, 1)); hotReloadOc2api().catch(() => restartOc2api()); }
        } catch { /* ignore */ }
      } else if (j.pending && (j.pending.status === 'failed' || j.pending.status === 'choosing_org')) {
        // failed 停轮询；choosing_org 继续等用户选组织。
        if (j.pending.status === 'failed') ocGoAuthStopPolling();
      }
    } catch { /* 忽略单次轮询失败 */ }
  }, 5000);
}

async function hotReloadOc2api() {
  try {
    if (!ocAdminSession.csrf || Date.now() - ocAdminSession.at > 10 * 60 * 1000) {
      if (!(await ocAdminLogin())) return false;
    }
    const post = () => fetch(OC_ADMIN_URL + '/api/config/reload', {
      method: 'POST',
      headers: {
        'x-csrf-token': ocAdminSession.csrf,
        cookie: ocAdminSession.cookie,
        origin: OC_ADMIN_URL,
      },
      signal: AbortSignal.timeout(5000),
    });
    let r = await post();
    if (r.status === 401 || r.status === 403) {
      ocAdminSession = { cookie: '', csrf: '', at: 0 };
      if (!(await ocAdminLogin())) return false;
      r = await post();
    }
    return r.ok;
  } catch { return false; }
}

/**
 * OC_AUTO_ROTATE_V1：把池子里所有账号的 key 写进网关 zen_keys。
 * 手动点选的当前账号永远排第一，失败后按健康度依次回退；
 * key 为空 = 回到匿名模式。
 */
/** OC_WORKBUDDY_FAILOVER_V1：健康账号排前面，额度/网络/模型不可用的排后面。
 *  workbuddy 每次请求按账号健康排行选号；这里没有请求级钩子，就把同样的
 *  排序结果写进 zen_keys，让网关从最可能出字的账号开始试。 */
function ocKeyHealthRank(pool, a) {
  const kind = String(((pool.state || {})[a.id] || {}).kind || '');
  if (kind === 'usable' || kind === 'ok') return 0;
  if (!kind) return 1;
  if (kind === 'quota') return 2;
  return 3;
}

function ocKeyOrder(pool, active) {
  const list = (pool.accounts || []).filter((a) => a && String(a.key || '').trim());
  if (!list.length) return [];
  const ranked = list
    .map((a, i) => ({ a, i, rank: ocKeyHealthRank(pool, a) }))
    .sort((x, y) => x.rank - y.rank || x.i - y.i);
  const activeEntry = active ? ranked.find((x) => x.a.id === active.id) : null;
  const rest = activeEntry ? ranked.filter((x) => x !== activeEntry) : ranked;
  return (activeEntry ? [activeEntry, ...rest] : rest).map((x) => String(x.a.key).trim());
}

function applyOcPoolActive() {
  const pool = readOcPool();
  const acc = pool.accounts.find((a) => a.id === pool.activeId) || pool.accounts[0] || null;
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(OC2API_CFG, 'utf8')); } catch { return { ok: false, error: '读不到网关配置' }; }
  // OC_ROTATE_SWITCH_V1：自动轮换关着就只写当前这一把 key。
  const keys = pool.autoRotate === false ? (acc && acc.key ? [String(acc.key)] : []) : ocKeyOrder(pool, acc);
  if (keys.length) {
    cfg.anonymous = false;
    cfg.zen_keys = keys;
    // OC_AUTO_ROTATE_V1：key 多了以后单次请求要能挨个试完，别试到第 3 把就放弃。
    cfg.retry = {
      ...(cfg.retry || {}),
      // OC_WORKBUDDY_FAILOVER_V1：workbuddy 会把池里账号挨个试完；原来卡在 8 把，
      // 账号多了后面的永远轮不到。总预算仍由 retry.timeout_seconds 兜底。
      max_attempts: Math.max(3, Math.min(32, keys.length)),
      // 注意：网关的 stream_resume 只覆盖匿名 Chat 流，不覆盖这里的 Zen Key 通道；
      // Key 通道真正靠的是上面「首段输出提交前重试」，已提交的流断了就结束这一轮。
      stream_resume_enabled: true,
      stream_resume_max_attempts: 2,
    };
    cfg.prefer = 'zen';
  } else {
    cfg.anonymous = true;
    cfg.zen_keys = [];
  }
  try { fs.writeFileSync(OC2API_CFG, JSON.stringify(cfg, null, 1)); } catch { return { ok: false, error: '写网关配置失败' }; }
  if (acc && pool.activeId !== acc.id) { pool.activeId = acc.id; writeOcPool(pool); }
  // OC_HOT_RELOAD_V1：优先热载（在途回复不断）。热载偶发失败先重试，
  // 不要一次失败就重启网关——重启才是真正会把在途回复掐断的动作。
  (async () => {
    for (let i = 0; i < 3; i += 1) {
      const ok = await hotReloadOc2api().catch(() => false);
      if (ok) return;
      await new Promise((r) => setTimeout(r, 400));
    }
    restartOc2api();
  })();
  return { ok: true, activeId: acc ? acc.id : '', mode: acc ? 'key' : 'anonymous', keys: keys.length };
}

/**
 * OC_AUTO_ROTATE_SYNC_V1：网关内部换到下一把 key 时，面板「在用」跟着走。
 * 手动点选后先锁住，只认点击之后才开始的请求，避免旧日志把选择改回去。
 */
function ocGatewayAttemptCooled(outcome) {
  const v = String(outcome || '').trim();
  if (v === 'timeout' || v === 'transport' || v.startsWith('timeout_') || v.startsWith('transport_')) return true;
  const status = Number(v);
  return status === 401 || status === 403 || status === 429 || status >= 500;
}

function ocGatewayRotatedTo(d, hitKid) {
  if (Number(d && d.attempts) <= 1) return false;
  const legs = String((d && d.legs) || '').trim().split(/\s+/).filter(Boolean).map((leg) => {
    const parts = leg.split(':');
    return { kid: parts[0] || '', outcome: parts[1] || '' };
  });
  if (legs.length < 2) return false;
  const last = legs[legs.length - 1];
  if (last.kid !== hitKid || last.outcome !== '200') return false;
  return legs.slice(0, -1).some((leg) => leg.kid && leg.kid !== hitKid && ocGatewayAttemptCooled(leg.outcome));
}

function ocSyncTarget(pool, d, now = Date.now()) {
  if (!pool || pool.autoRotate === false) return null;
  if (Number(d && d.status) !== 200) return null;
  const kid = String((d && d.key_id) || '').trim();
  if (!kid) return null;
  const at = Date.parse((d && d.time) || '');
  if (!at || now - at > 24 * 60 * 60 * 1000) return null;
  const startedAt = at - Math.max(0, Number(d.duration_ms) || 0);
  const lockAt = Number(pool.activeLockAt) || 0;
  if (lockAt > 0 && startedAt < lockAt) return null;
  return (pool.accounts || []).find((a) => String(a.key || '').trim().endsWith(kid)) || null;
}

function syncOcActiveFromGateway() {
  try {
    const p = process.platform === 'win32'
      ? path.join(PLUGIN_DIR, '.warp', 'oc2api.out')
      : '/tmp/oc2api.out';
    const st = fs.statSync(p);
    const size = Math.min(st.size, 64 * 1024);
    if (size <= 0) return;
    const fd = fs.openSync(p, 'r');
    const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, st.size - size);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const ln = lines[i];
      if (!ln || ln.indexOf('request_routed') < 0) continue;
      let d;
      try { d = JSON.parse(ln); } catch { continue; }
      if (Number(d.status) !== 200) continue;
      const pool = readOcPool();
      if (pool.autoRotate === false) return;
      const hit = ocSyncTarget(pool, d);
      if (hit && hit.id !== pool.activeId) {
        pool.activeId = hit.id;
        writeOcPool(pool);
        // 真实额满/冷却换号后，把新账号排到网关首位，后续会话优先用它。
        applyOcPoolActive();
      }
      return;
    }
  } catch { /* ignore */ }
}

/** 面板用：把账号池拉平成行。 */
function ocPoolItems() {
  const pool = readOcPool();
  const now = Date.now();
  // IP_LIMIT_ROW_V1：免费模型按出口 IP 限流。账号本身上次测是「可用」，
  // 但本机出口 IP 正在限流窗口里时，行尾必须写「限流」，不能还挂绿色「可用」——
  // 否则用户点了测试看到账号还是「可用」，会以为测试坏了或账号真能用。
  const ipResetAt = pool.ipQuotaAt
    ? Number(pool.ipQuotaAt) + (Number(pool.ipQuotaResetInMs) > 0 ? Number(pool.ipQuotaResetInMs) : 60 * 60 * 1000)
    : 0;
  const ipLimited = ipResetAt > 0 && now < ipResetAt;
  const rows = [];
  if (!pool.accounts.length) return rows;
  for (const acc of pool.accounts) {
    const st = pool.state[acc.id] || {};
    const leftMs = Number(st.resetInMs) > 0 ? (Number(st.at || 0) + Number(st.resetInMs) - now) : 0;
    const active = acc.id === pool.activeId;
    const kind = String(st.kind || '');
    const okKind = kind === 'usable' || kind === 'ok';
    let badge;
    let tone;
    if (ipLimited && okKind) {
      // 账号是好的、但现在本机 IP 被限流：明确标出来，别让用户以为能出字。
      // 行尾只写「限流」两个字：App 的 trailing 徽标很窄，写「可用·IP限流」容易被截成「可用」，
      // 反而又看不出限流。正在用的账号在 subtitle 里已经有「正在用」。
      badge = '限流';
      tone = 'warn';
    } else {
      badge = active ? '在用' : (okKind ? '可用' : kind === 'quota' ? '额度' : kind === 'network' ? '不通' : kind === 'unavailable' ? '模型不可用' : '未测');
      tone = active ? 'good' : (okKind ? 'good' : (kind === 'quota' || kind === 'unavailable') ? 'warn' : kind === 'network' ? 'bad' : 'muted');
    }
    const leftText = leftMs > 0 ? (' · ' + Math.max(1, Math.round(leftMs / 60000)) + ' 分钟重置') : '';
    // OC_EMAIL_LABEL_V1：有邮箱就优先显示邮箱（用户要的是「账号池里看到邮箱账号」）。
    const title = String(acc.email || '').trim() || String(acc.label || '').trim() || maskKey(acc.key);
    rows.push({
      id: acc.id,
      email: String(acc.email || ''),
      label: String(acc.label || ''),
      maskedKey: maskKey(acc.key),
      title,
      subtitle: (acc.label && acc.email ? acc.label + ' · ' : '') + maskKey(acc.key) + (st.ms ? ' · ' + st.ms + 'ms' : '') + leftText + (ipLimited && okKind ? ' · IP限流中' : '') + (active ? ' · 正在用' : '') + (acc.id === ocSelId ? ' · 已选中' : ''),
      trailing: badge,
      tone,
      icon: 'wallet',
      action: { id: 'ocOpenAccount', args: { id: acc.id } },
    });
  }
  return rows;
}


/**
 * OC_AUTOPROBE_V1：账号探活。
 *
 * 铁律（插件自己的 QUOTA_PER_EXIT_V1 结论）：opencode.ai 的免费额度是**按出口 IP** 计的。
 * 所以「不带代理、从本机 IP 打 16 次」= 自己把本机 IP 的额度打空，然后把 16 个本来好好的
 * 账号全标成「额度用完」——11:37 那次就是这么翻车的（16 个账号同一秒 429，retry-after 1 小时）。
 *
 * 因此：
 *   · 直连探到 429 只记「本机 IP 限流」（pool.ipQuotaAt），**绝不写进账号状态**；
 *   · 只有 usable / unavailable（模型下线）才是账号自己的结论；
 *   · 开机只探 limit 个（默认 1，按 probeCursor 轮换），不烧 IP 额度。
 */
let ocAutoProbeRunning = false;
// OC_TEST_BG_V1：App 的 pending 硬上限只有 60 秒（kit/lib/bridge/limits.js 的 pendingMaxMs），
// 16 个账号串行直连探测（每个 1~4 秒 + 700ms 间距）经常超过 60 秒，界面上就报「没完成」，
// 可活其实还在后台跑。所以「测试全部账号」改成后台任务 + 进度显示：进度放内存
// （每 5 秒面板刷新能看到），最终结果写进 pool.lastProbe，汇总行直接显示。
/* OC_AUTO_ROTATE_IP_V1：测试全部账号碰到「本机出口 IP 限流」时，自动把手机移动数据关一次再开，
 * 让运营商重新分配出口 IP；确认 IP 变了以后自动把这批账号再测一遍。
 * 换 IP 走本机 adb（cmd phone data disable/enable），不需要 4G 模组。 */
let ocMobileRotating = false;

/* WSL_WLAN_FOCUS_V1：WSL 里 os.networkInterfaces() 只有虚拟 eth0，看不到 Windows
 * 的 WLAN（手机热点）。这里去问 Windows 要真实 WLAN 网卡 IPv4，再用 Windows
 * curl.exe --interface <WLAN IP> 取公网出口 IP —— 有以太网同时在线时也聚焦 WLAN。 */
const WSL_WLAN_PS = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
const WSL_CURL = '/mnt/c/Windows/System32/curl.exe';
let wslWlanCache = { at: 0, val: { applicable: false, hasWlan: false, ip: '', gw: '', index: 0, alias: '' } };

function isWslHost() {
  if (process.platform !== 'linux') return false;
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true;
  try { return /microsoft|wsl/i.test(fs.readFileSync('/proc/version', 'utf8')); } catch { return false; }
}

async function getWindowsWlanInfo() {
  const now = Date.now();
  if (now - wslWlanCache.at < 2000) return wslWlanCache.val;
  if (!isWslHost()) return { applicable: false, hasWlan: false, ip: '', gw: '', index: 0, alias: '' };
  const ps = fs.existsSync(WSL_WLAN_PS) ? WSL_WLAN_PS : 'powershell.exe';
  const script = [
    "$out = @()",
    "$has = $false",
    "foreach ($ni in [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {",
    "  if ($ni.NetworkInterfaceType -ne [System.Net.NetworkInformation.NetworkInterfaceType]::Wireless80211) { continue }",
    "  if ($ni.Description -match 'Virtual|Direct') { continue }",
    "  $has = $true",
    "  if ($ni.OperationalStatus -ne [System.Net.NetworkInformation.OperationalStatus]::Up) { continue }",
    "  $props = $ni.GetIPProperties()",
    "  $ip = $null",
    "  foreach ($ua in $props.UnicastAddresses) { if ($ua.Address.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork -and -not $ua.Address.IPAddressToString.StartsWith('169.254.')) { $ip = $ua.Address.IPAddressToString; break } }",
    "  $gw = $null",
    "  foreach ($g in $props.GatewayAddresses) { if ($g.Address.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork) { $gw = $g.Address.IPAddressToString; break } }",
    "  if ($ip -and $gw) { $idx = 0; try { $idx = $props.GetIPv4Properties().Index } catch {}; $out += [pscustomobject]@{ Alias=$ni.Name; IP=$ip; GW=$gw; Index=$idx } }",
    "}",
    "[pscustomobject]@{ hasWlan = $has; wlans = $out } | ConvertTo-Json -Depth 4 -Compress",
  ].join('; ');
  const r = await runChild(ps, ['-NoProfile', '-NonInteractive', '-Command', script], 9000);
  if (!r || !r.ok) {
    const prev = wslWlanCache.val;
    const val = prev.applicable ? { ...prev, ip: '', gw: '', index: 0 } : { applicable: false, hasWlan: false, ip: '', gw: '', index: 0, alias: '' };
    wslWlanCache = { at: now, val };
    return val;
  }
  let parsed = null;
  try { parsed = JSON.parse(String(r.out || '').trim()); } catch { parsed = null; }
  if (!parsed || typeof parsed !== 'object') {
    const val = { applicable: false, hasWlan: false, ip: '', gw: '', index: 0, alias: '' };
    wslWlanCache = { at: now, val };
    return val;
  }
  const list = Array.isArray(parsed.wlans) ? parsed.wlans : (parsed.wlans ? [parsed.wlans] : []);
  const up = list.find((w) => w && w.IP && w.GW) || null;
  const val = {
    applicable: true,
    hasWlan: parsed.hasWlan !== false,
    ip: up ? String(up.IP) : '',
    gw: up ? String(up.GW) : '',
    index: up ? Number(up.Index) || 0 : 0,
    alias: up ? String(up.Alias || '') : '',
  };
  wslWlanCache = { at: now, val };
  return val;
}

async function fetchWlanPublicIpNow(timeoutMs = 6000) {
  if (!isWslHost()) return { applicable: false, ip: '', wlanIp: '' };
  const w = await getWindowsWlanInfo();
  if (!w.applicable || !w.hasWlan) return { applicable: false, ip: '', wlanIp: '' };
  // WLAN 适配器还在但热点关了/断开了：明确返回空，不能回退到以太网 IP 冒充新 IP。
  if (!w.ip) return { applicable: true, ip: '', wlanIp: '' };
  const curl = fs.existsSync(WSL_CURL) ? WSL_CURL : '';
  if (!curl) return { applicable: false, ip: '', wlanIp: w.ip };
  const sec = Math.max(2, Math.ceil(Number(timeoutMs || 6000) / 1000));
  const r = await runChild(
    curl,
    ['--interface', w.ip, '-s', '--max-time', String(sec), 'https://www.cloudflare.com/cdn-cgi/trace'],
    timeoutMs + 2500,
  );
  if (!r || !r.ok) return { applicable: true, ip: '', wlanIp: w.ip };
  const ip = ((String(r.out || '').match(/^ip=(.+)$/m) || [])[1] || '').trim();
  return { applicable: true, ip, wlanIp: w.ip };
}

async function fetchPublicIpNow(timeoutMs = 6000) {
  // 聚焦 WLAN：WSL 主机能识别到 WLAN 时，只认 WLAN 接口出去的公网 IP。
  try {
    const w = await fetchWlanPublicIpNow(timeoutMs);
    if (w.applicable) return w.ip;
  } catch { /* 回退普通 fetch */ }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch('https://www.cloudflare.com/cdn-cgi/trace', { signal: ctrl.signal });
    const text = await res.text();
    return ((text.match(/^ip=(.+)$/m) || [])[1] || '').trim();
  } catch { return ''; } finally { clearTimeout(timer); }
}

async function pickMobileAdbTarget() {
  const r = await runChild('adb', ['devices'], 8000);
  const online = [];
  for (const ln of String(r.out || '').split('\n').slice(1)) {
    const m = ln.trim().match(/^(\S+)\s+device\b/);
    if (m) online.push(m[1]);
  }
  if (!online.length) return '';
  let wanted = '';
  try { wanted = String((readBridgeConfigFile() || {})[ADB_TARGET_KEY] || '').trim(); } catch { /* ignore */ }
  if (wanted && online.includes(wanted)) return wanted;
  return online.find((t) => /^emulator-/.test(t)) || online[0];
}

async function rotateMobileDataIp(timeoutMs = 80000) {
  if (ocMobileRotating) return { ok: false, reason: '正在换 IP' };
  ocMobileRotating = true;
  const before = await fetchPublicIpNow();
  let target = '';
  try {
    target = await pickMobileAdbTarget();
    if (!target) return { ok: false, before, reason: '没有已连接的 adb 设备' };
    const sh = (cmd, ms = 12000) => runChild('adb', ['-s', target, 'shell', cmd], ms);
    const off = await sh('cmd phone data disable');
    let usedAirplane = false;
    if (!off.ok) {
      usedAirplane = true;
      await sh('cmd connectivity airplane-mode enable');
      await new Promise((r) => setTimeout(r, 3000));
      await sh('cmd connectivity airplane-mode disable');
    } else {
      await new Promise((r) => setTimeout(r, 2500));
      const on = await sh('cmd phone data enable');
      if (!on.ok) await sh('cmd phone data enable');
    }
    const deadline = Date.now() + Math.max(15000, Number(timeoutMs) || 80000);
    let after = '';
    let tries = 0;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2000));
      tries += 1;
      after = await fetchPublicIpNow(4000);
      if (after && after !== before) break;
      if (!after && tries === 8) {
        if (usedAirplane) await sh('cmd connectivity airplane-mode disable');
        await sh('cmd phone data enable');
      }
    }
    const ok = !!after && after !== before;
    let reason = '';
    if (!ok) {
      reason = after ? `IP 没变（还是 ${after}）` : '网络没有恢复';
      await sh('cmd phone data enable');
      await sh('cmd connectivity airplane-mode disable');
    }
    return { ok, before, after, target, reason };
  } finally { ocMobileRotating = false; }
}

/* OC_HOTSPOT_ROTATE_V1：Linux / WSL 的换 IP 不再折腾出口池 / WARP。
 * 电脑连手机热点时，手机关闭再打开热点会重新分配运营商出口 IP；
 * 这里只等 WLAN 公网 IP 真的变了，再自动重测。本机有 adb 时仍走移动数据切换。 */
let ocHotspotRotating = false;
async function waitHotspotIpChange(opts = {}) {
  if (ocHotspotRotating) return { ok: false, before: '', after: '', reason: '正在等换 IP' };
  ocHotspotRotating = true;
  try {
    const before = String(opts.before || await fetchPublicIpNow(6000) || '');
    const totalMs = Math.max(15000, Math.min(300000, Number(opts.timeoutMs) || 180000));
    const deadline = Date.now() + totalMs;
    let after = '';
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2000));
      const ip = await fetchPublicIpNow(4000);
      if (!ip) continue;
      after = ip;
      if (!before || ip !== before) return { ok: true, before, after: ip, target: 'wlan-hotspot' };
    }
    return {
      ok: false, before, after,
      reason: before ? `WLAN 出口 IP 没变（还是 ${before}）；请确认电脑已连手机热点并关闭再打开热点` : '没检测到 WLAN 出口 IP 恢复（请确认手机热点已打开）',
    };
  } finally {
    ocHotspotRotating = false;
  }
}

const ocProbeProgress = { running: false, done: 0, total: 0, startedAt: 0, phase: '', rotateNote: '' };
async function probeOcAccountsAll(limit = 0) {
  if (ocAutoProbeRunning) return null;
  if (!(readOcPool().accounts || []).length) return null;
  const site = readSites().find((x) => String(x.kind || '').toLowerCase() === 'bridge') || {};
  const model = String(site.model || '').trim() || DEFAULT_BRIDGE_MODELS[0];
  const limit0 = Number(limit) || 0;
  const started = Date.now();
  ocAutoProbeRunning = true;
  ocProbeProgress.running = true;
  ocProbeProgress.phase = 'testing';
  ocProbeProgress.rotateNote = '';
  ocProbeProgress.startedAt = started;
  let stat = null;
  try {
    for (let pass = 0; pass < 2; pass += 1) {
      const pool = readOcPool();
      const accounts = pool.accounts || [];
      if (!accounts.length) break;
      const n = limit0 > 0 ? Math.min(limit0, accounts.length) : accounts.length;
      const cur = Math.max(0, Number(pool.probeCursor) || 0) % accounts.length;
      const picked = [];
      for (let i = 0; i < n; i += 1) picked.push(accounts[(cur + i) % accounts.length]);
      ocProbeProgress.phase = pass === 0 ? 'testing' : 'retesting';
      ocProbeProgress.done = 0;
      ocProbeProgress.total = picked.length;
      const results = [];
      for (let i = 0; i < picked.length; i += 1) {
        if (i) await new Promise((r) => setTimeout(r, 700));
        const acc = picked[i];
        const t0 = Date.now();
        const r = await probeProxy(null, { model, apiKey: acc.key, timeoutMs: 12000 })
          .catch(() => ({ ok: false, kind: 'network', ms: Date.now() - t0 }));
        results.push({ id: acc.id, kind: r.ok ? 'usable' : (r.kind === 'model' ? 'unavailable' : r.kind), ms: r.ms || Date.now() - t0, resetInMs: r.resetInMs || 0 });
        ocProbeProgress.done = results.length;
      }
      const fresh = readOcPool();
      const quotaN = results.filter((r) => r.kind === 'quota').length;
      const usableN = results.filter((r) => r.kind === 'usable').length;
      const ipQuota = quotaN > 0 && usableN === 0;
      const quotaResets = results.filter((r) => r.kind === 'quota' && r.resetInMs > 0).map((r) => r.resetInMs);
      // 账号状态写入口径（保留 OC_AUTOPROBE_V1）：免费模型的 429 可能不是账号自己的额度，
      // 而是「本机出口 IP 的免费额度打满」——这时候不能把 16 个账号全标成额度用完。
      // usable / unavailable / network 是账号自己的结论；quota 只有在「至少有一个账号
      // 能出字」时才写（能证明 429 是账号级别的）。全 429 时只记 pool.ipQuotaAt。
      for (const r of results) {
        const accountLevel = r.kind === 'usable' || r.kind === 'unavailable' || r.kind === 'network'
          || (r.kind === 'quota' && !ipQuota);
        if (accountLevel) {
          fresh.state[r.id] = { kind: r.kind, ms: r.ms, resetInMs: r.kind === 'quota' ? (r.resetInMs || 0) : 0, at: Date.now() };
        }
      }
      fresh.probeCursor = (cur + n) % accounts.length;
      if (ipQuota) {
        fresh.ipQuotaAt = Date.now();
        if (quotaResets.length) fresh.ipQuotaResetInMs = Math.min(...quotaResets);
      } else if (usableN > 0) {
        delete fresh.ipQuotaAt;
        delete fresh.ipQuotaResetInMs;
      }
      stat = {
        total: results.length, usable: usableN, quota: quotaN,
        network: results.filter((r) => r.kind === 'network').length,
        unavailable: results.filter((r) => r.kind === 'unavailable').length,
        ipQuota, ms: Date.now() - started,
      };
      // 只把「测试全部账号」（limit<=0）的汇总写进 pool，面板汇总行直接显示；
      // 开机那一次单账号轮换探测（limit=1）不覆盖它。
      if (!(limit0 > 0)) fresh.lastProbe = { at: Date.now(), ...stat };
      writeOcPool(fresh);
      // 测试全部账号全 429：出口 IP 被限流，换一次 IP 后循环进入第二遍重测。
      // 手机版：有 adb 设备时关开移动数据；Linux/WSL：电脑连手机热点，关闭再打开手机热点。
      if (!ipQuota || limit0 > 0 || pass > 0) break;
      ocProbeProgress.phase = 'rotating';
      ocProbeProgress.rotateNote = '';
      let rot;
      let adbTarget = '';
      try { adbTarget = await pickMobileAdbTarget(); } catch { adbTarget = ''; }
      if (adbTarget) {
        rot = await rotateMobileDataIp();
      } else {
        rot = await waitHotspotIpChange();
      }
      const fresh2 = readOcPool();
      fresh2.lastIpRotate = {
        at: Date.now(), ok: !!rot.ok, before: rot.before || '', after: rot.after || '',
        reason: rot.reason || '', target: rot.target || '',
        via: adbTarget ? 'mobile-data' : 'wlan-hotspot',
      };
      writeOcPool(fresh2);
      if (!rot.ok) {
        stat.ipRotate = { ok: false, before: rot.before || '', after: rot.after || '', reason: rot.reason || '' };
        break;
      }
      ocProbeProgress.rotateNote = `${rot.before || '?'} → ${rot.after || '新出口'}`;
    }
  } finally {
    ocAutoProbeRunning = false;
    ocProbeProgress.running = false;
    ocProbeProgress.phase = '';
  }
  return stat;
}

/**
 * OC_MODELS_V1：账号池页面下方那张「可调用模型」列表。
 *
 * 面板 data 每 5 秒跑一次，绝对不能在这里 await 一个网络请求，
 * 所以：先返回缓存，过期了才在后台刷新（60 秒一次）。
 */
let ocModelsCache = { at: 0, items: [] };
let ocModelsRefreshing = false;
function ocModelItems() {
  const now = Date.now();
  if (now - ocModelsCache.at > 60_000 && !ocModelsRefreshing) {
    ocModelsRefreshing = true;
    Promise.resolve()
      .then(async () => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 8000);
        try {
          const res = await fetch(`http://127.0.0.1:${OC2API_PORT}/v1/models`, {
            headers: { Authorization: 'Bearer local-test-key-2026' },
            signal: ctrl.signal,
          });
          const json = await res.json().catch(() => ({}));
          const list = Array.isArray(json && json.data) ? json.data : [];
          const cur = (() => {
            try {
              const cfg = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'config.json'), 'utf8'));
              const site = (cfg.sites || []).find((x) => x && x.id === 'eagent-pool');
              return String((site && site.model) || '');
            } catch { return ''; }
          })();
          const items = list.slice(0, 24).map((m) => {
            const id = String(m.id || '');
            return {
              title: id,
              subtitle: id === cur ? '当前在用' : '点一下切到这个模型',
              trailing: id === cur ? '在用' : '',
              tone: id === cur ? 'good' : 'muted',
              icon: 'robot',
              action: { id: 'ocUseModel', args: { model: id } },
            };
          });
          ocModelsCache = { at: Date.now(), items };
        } catch { /* 网关没起来就保持旧列表 */ } finally { clearTimeout(timer); }
      })
      .finally(() => { ocModelsRefreshing = false; });
  }
  return ocModelsCache.items;
}

/** EXIT_MODELS_1TO1_V1：出口池版「可调用模型」，和账号池 ocModelItems 同形。 */
let exitModelsCache = { at: 0, items: [] };
let exitModelsRefreshing = false;
function exitPoolToken() {
  const fromEnv = String(process.env.EAGENT_EXIT_POOL_API_KEY || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
    const raw = fs.readFileSync(path.join(home, '.credentials.yaml'), 'utf8');
    const hit = raw.match(/^\s*EAGENT_EXIT_POOL_API_KEY:\s*(.+?)\s*$/m);
    if (hit) return hit[1].replace(/^['"]|['"]$/g, '').trim();
  } catch { /* ignore */ }
  return '';
}
function exitModelItems() {
  const now = Date.now();
  if (now - exitModelsCache.at > 60_000 && !exitModelsRefreshing) {
    exitModelsRefreshing = true;
    Promise.resolve()
      .then(async () => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 8000);
        try {
          const token = exitPoolToken();
          const res = await fetch('http://127.0.0.1:8790/v1/models', {
            headers: token ? { Authorization: 'Bearer ' + token } : {},
            signal: ctrl.signal,
          });
          const json = await res.json().catch(() => ({}));
          const list = Array.isArray(json && json.data) ? json.data : [];
          const cur = String((readBridgeSite() || {}).model || '');
          const items = list.slice(0, 24).map((m) => {
            const id = String(m.id || '');
            return {
              title: id,
              subtitle: id === cur ? '当前在用' : '点一下切到这个模型',
              trailing: id === cur ? '在用' : '',
              tone: id === cur ? 'good' : 'muted',
              icon: 'robot',
              action: { id: 'exitUseModel', args: { model: id } },
            };
          });
          exitModelsCache = { at: Date.now(), items };
        } catch { /* 出口池端点没起来就保持旧列表 */ } finally { clearTimeout(timer); }
      })
      .finally(() => { exitModelsRefreshing = false; });
  }
  return exitModelsCache.items;
}


function backupExitItems() {
  const st = readBackupState();
  const exitSt = readExitState() || {};
  const now = Date.now();
  const FRESH = 30 * 60 * 1000;
  const items = [];
  const descs = backupExitDescriptors();
  for (const d of descs) {
    let kind = '';
    let ms = 0;
    let at = 0;
    if (d.kindType === 'direct') {
      const c = lastDirectCheck;
      at = (c && c.at) || 0;
      kind = c ? (c.ok ? 'usable' : (c.kind || 'network')) : '';
      ms = (c && c.ms) || 0;
    } else if (d.kindType === 'warp') {
      const rec = exitSt[String(d.port)];
      if (rec && (now - (rec.at || 0)) < FRESH) { kind = String(rec.kind || ''); ms = rec.ms || 0; at = rec.at || 0; }
    } else {
      const rec = st[d.id];
      if (rec && (now - (rec.at || 0)) < FRESH) { kind = String(rec.kind || ''); ms = rec.ms || 0; at = rec.at || 0; }
    }
    const usable = kind === 'usable';
    const short = kind ? (BACKUP_KIND_TEXT[kind] || kind) : '未测';
    items.push({
      id: d.id,
      kindType: d.kindType,
      port: d.port || 0,
      title: d.label,
      subtitle: short + (ms ? ' · ' + ms + 'ms' : '') + (d.sub ? ' · ' + d.sub : ''),
      trailing: usable ? '可用' : short,
      tone: usable ? 'good' : (!kind ? 'muted' : (kind === 'quota' ? 'warn' : 'bad')),
      icon: d.kindType === 'direct' ? 'globe' : d.kindType === 'site' ? 'server' : 'bolt',
      action: { id: d.kindType === 'warp' ? 'exitRedraw' : 'probeOne', args: d.kindType === 'warp' ? { port: d.port } : { id: d.id } },
    });
  }
  const usableCount = items.filter((x) => x.tone === 'good').length;
  const siteCount = descs.filter((d) => d.kindType === 'site').length;
  const summary = '共 ' + items.length + ' 条出口（' + siteCount + ' 台服务器 + 直连），'
    + usableCount + ' 条能出字';
  return { items, summary, tone: usableCount ? 'good' : 'warn', usableCount };
}

/** 探测一条通道（按类型分派），返回 { kind, ms }。 */
async function probeOneExit(id) {
  const desc = backupExitDescriptors().find((d) => d.id === id);
  if (!desc) return { kind: 'network', ms: 0 };
  if (desc.kindType === 'direct') {
    const r = await checkDirectEgress();
    return { kind: r && r.ok ? 'usable' : ((r && r.kind) || 'network'), ms: (r && r.ms) || 0 };
  }
  if (desc.kindType === 'site') {
    const site = desc.site || {};
    const r = await probeProxyModel(site, null, BACKUP_PROBE_MODEL, { timeoutMs: 20000 });
    const out = { kind: r && r.ok ? 'usable' : ((r && r.kind) || 'network'), ms: (r && r.ms) || 0 };
    markBackupState(id, out);
    return out;
  }
  // warp
  let r = null;
  try { r = await probeProxy('socks5://127.0.0.1:' + desc.port, { timeoutMs: 15000 }); } catch { r = null; }
  const out = { kind: r && r.ok ? 'usable' : ((r && r.kind) || 'network'), ms: (r && r.ms) || 0 };
  try { markExitState(desc.port, out); } catch { /* ignore */ }
  return out;
}

function eagentPanelView(scope, caps) {
        // 所有行都在 panelModel() 里算好并按版本号缓存：
        // 视图结构用一次，绑定到 data 的那几份每 5 秒刷新一次，两边不会各算一套。
        const M = panelModel();
        const ps = M.ps;
        const models = DEFAULT_BRIDGE_MODELS;
        const modelTarget = M.modelTarget;
        const proxyItems = M.items;
        // AUTO_REG_FORM_V1：表单要显示当前设置，所以视图里读一次。
        const autoCfg = readAutoReg();
        // RUNTIME_PARAMS_V1（m13846）：运行参数分组（含当前值）。
        const rtGroups = runtimeGroups();

        return {
          v: 2,
          type: 'stack',
          children: [
            { type: 'callout', text: { $: 'data.status' }, tone: { $: 'data.statusTone' } },
            { type: 'tabs', items: [
              // —— 标签一：EAgent 网页部分（手机上的浏览器 + EAgent 服务）——
              { label: 'EAgent 网页', children: [
                { type: 'list', items: [
                  // 副标题放完整提示（能换行）；右侧只放两三个字的结论。
                  // 之前整句塞在最右边，被列宽截成半句（m08668）。
                  { title: 'ADB 工具', subtitle: { $: 'data.adbText' }, trailing: { $: 'data.adbShort' }, tone: { $: 'data.adbTone' }, icon: 'terminal', action: { id: 'rowTap', args: { item: 'adb' } } },
                  { title: '设备连接', subtitle: { $: 'data.wifiText' }, trailing: { $: 'data.wifiShort' }, tone: { $: 'data.wifiTone' }, icon: 'phone', action: { id: 'rowTap', args: { item: 'wifi' } } },
                  { title: 'CDP 转发', subtitle: { $: 'data.cdpText' }, trailing: { $: 'data.cdpShort' }, tone: { $: 'data.cdpTone' }, icon: 'link', action: { id: 'rowTap', args: { item: 'cdp' } } },
                  { title: '桥接服务', subtitle: { $: 'data.bridgeText' }, trailing: { $: 'data.bridgeShort' }, tone: { $: 'data.bridgeTone' }, icon: 'server', action: { id: 'rowTap', args: { item: 'bridge' } } },
                  { title: 'OpenCode 终端', subtitle: { $: 'data.opencodeText' }, trailing: { $: 'data.opencodeShort' }, tone: { $: 'data.opencodeTone' }, icon: 'terminal', action: { id: 'rowTap', args: { item: 'opencode' } } },
                ] },
                { type: 'actions', items: [
                  { label: '连接', action: 'connect', style: 'primary' },
                  { label: '断开', action: 'disconnect' },
                  { label: '诊断', action: 'diagnose' },
                ] },
              ] },

              // —— 标签二：OpenCode（多个子页并列，左右滑动切换）——
              { label: 'OpenCode', children: [
                { type: 'tabs', items: [
                  // 子页一：出口 IP 池（原「代理池」改名，m14723）
                  // EXIT_MANAGE_V1：功能对齐账号池面板 —— 列表 + 选中态 + 换 IP/删除/
                  // 复制出口/复制 /64 + 测试全部出口 + 导入导出 + 模型列表。
                  { label: '出口 IP 池', children: [
                    { type: 'callout', tone: { $: 'data.poolTone' }, text: { $: 'data.poolSummary' } },
                    { type: 'text', tone: 'muted', text: '点某一行即设为「在用」并选为当前管理对象（再点取消）；下面出现 换 IP / 删除 / 复制出口 / 复制 /64。' },
                    { type: 'list', items: { $: 'data.proxyItems' } },
                    { type: 'text', tone: { $: 'data.exitSelTone' }, text: { $: 'data.exitSelTitle' } },
                    { type: 'actions', items: [
                      { label: '换 IP / 重抽', action: 'exitEditSel', icon: 'refresh' },
                      { label: '删除', action: 'exitDelAsk', icon: 'delete' },
                    ] },
                    { type: 'actions', items: [
                      { label: '复制出口', action: 'exitCopySelProxy', icon: 'copy' },
                      { label: '复制 /64', action: 'exitCopySelSeg', icon: 'copy' },
                    ] },
                    { type: 'actions', items: [
                      { label: '测试全部出口', action: 'matrixProbe', icon: 'refresh' },
                      { label: '复制提示', action: 'copyPoolSummary', icon: 'copy' },
                    ] },
                    { type: 'actions', items: [
                      ...((!caps || !caps.features || caps.features.includes('files')) ? [{ label: '导入 WARP 账号', action: 'warpAccImport', icon: 'file' }] : []),
                      { label: '导出 WARP 账号', action: 'warpAccExport', icon: 'download' },
                    ] },
                    { type: 'text', tone: 'muted', text: 'WARP 账号 = 本机注册的出口设备凭证。导出文件在手机 Download/DSH-Go/，含私钥，别外传。' },
                    { type: 'text', tone: 'muted', text: '当前出口可调用的模型（点一行即切到该模型）' },
                    { type: 'list', items: { $: 'data.exitModels' } },
                  ] },

                  // —— 子页六：备用出口 ip（BACKUP_EXITS_V1）——
                  // 用户原话：「添加 eagent 的第六个部分面板：备用出口 ip，
                  // 并且把能连上且能用放在这个地方」。所以这一页只负责
                  // 「现在真正能用的出口」，抽不到 / 额度的都收在出口 IP 池那页。
                  { label: '备用出口 ip', children: [
                    { type: 'callout', tone: { $: 'data.backupTone' }, text: { $: 'data.backupSummary' } },
                    { type: 'actions', items: [
                      { label: '探测全部', action: 'probeBackup', icon: 'refresh' },
                      { label: '复制清单', action: 'copyBackup', icon: 'copy' },
                    ] },
                    // 无条件渲染（POOL_ALWAYS_RENDER_V1 同样的坑：条件展开是构建时求值）
                    { type: 'list', items: { $: 'data.backupItems' } },
                    { type: 'text', tone: 'muted', text: '绿色=能连上且能出字。行尾标来源：直连 / 服务器网关。这页只看网络出口，与通道用哪个模型无关；探测统一用免费模型，不会动通道的模型设置。' },
                  ] },

                  // —— 子页：账号池（OC_POOL_V1）——
                  // 照 cmdc-pak 的做法：额度挂在**账号**上，多账号就是多桶；
                  // 换 IP / 换代理 / 换机房全在同一个账号名下，没用（已实测）。
                  { label: '账号池', children: [
                    { type: 'callout', tone: { $: 'data.ocPoolTone' }, text: { $: 'data.ocPoolSummary' } },
                    { type: 'text', tone: 'muted', text: '额度是 5 小时 / 每周 / 每月三档窗口，挂在账号上；点某一行即切为「在用」，下面出现 修改 / 删除 / 复制邮箱 / 复制 API Key。' },
                    { type: 'list', items: { $: 'data.ocPoolItems' } },
                    // OC_MANAGE_V1：点行即切为在用并选中；下面 4 个按键（两行，手机屏不挤）。
                    { type: 'text', tone: { $: 'data.ocSelTone' }, text: { $: 'data.ocSelTitle' } },
                    { type: 'actions', items: [
                      { label: '修改', action: 'ocEditSel', icon: 'edit' },
                      { label: '删除', action: 'ocDelAsk', icon: 'delete' },
                    ] },
                    { type: 'actions', items: [
                      { label: '复制邮箱', action: 'ocCopySelEmail', icon: 'copy' },
                      { label: '复制 API Key', action: 'ocCopySelKey', icon: 'copy' },
                    ] },
                    { type: 'actions', items: [
                      { label: '测试全部账号', action: 'ocTestAll', icon: 'refresh' },
                      // OC_GO_OAUTH_V1：发起 Go OAuth 设备码登录（复刻 cmdc-pak 登录态）。
                      { label: 'Go OAuth 登录', action: 'ocGoLogin', icon: 'globe' },
                      { label: '读额度窗口', action: 'ocGoQuota', icon: 'wallet' },
                    ] },
                    // ACC_FILE_V1：邮箱账号（opencode API Key）导入 / 导出。
                    { type: 'actions', items: [
                      // 用户要「能看到 key」：一键复制当前账号的完整 key（列表里只显示掩码）。
                      { label: '复制在用 Key', action: 'ocCopyKey', icon: 'copy' },
                      { label: { $: 'data.ocRotateLabel' }, action: 'ocToggleRotate', icon: 'refresh' },
                      ...((!caps || !caps.features || caps.features.includes('files')) ? [{ label: '导入邮箱账号', action: 'ocPoolImport', icon: 'file' }] : []),
                      { label: '导出邮箱账号', action: 'ocPoolExport', icon: 'download' },
                    ] },
                    { type: 'text', tone: 'muted', text: '导出文件在手机 Download/DSH-Go/，含 API Key，注意保管。' },
                    // OC_MODELS_V1：点上面任一账号后，这一块显示它现在能调用的模型；
                    // 点某一行 = 把「EAgent 账号池」这个站点的模型切成它。
                    { type: 'text', tone: 'muted', text: '当前账号可调用的模型（点一行即切到该模型）' },
                    { type: 'list', items: { $: 'data.ocModels' } },
                  ] },


                  // 子页三：日志（BRIDGE_LOG_V1，m17628）
                  // 用户原话「你可以再加个日志模块儿，在opencode的部分。跟eagent网页端的一样。
                  // 有问题了就看日志」—— 网页端那份是 $DSH_HOME/eagent-bridge.log，
                  // 这里这份只记「发请求 → 挑出口 → 429 → 换批」这条链路。
                  { label: '日志', children: [
                    // LOG_ACTIONS_TOP_V1（m19060）：「刷新 / 清空」放到日志页最上面。
                    // 原来压在 40 行日志底下，手机屏上得先滑到底才够得着 —— 排查时
                    // 最需要点的两个键反而最难找。
                    { type: 'actions', items: [
                      { label: '刷新日志', action: 'refreshLog', icon: 'refresh' },
                      { label: '清空日志', action: 'clearBridgeLog', icon: 'clear' },
                      { label: '复制日志', action: 'copyLog', icon: 'copy' },
                    ] },
                    // 检查器要求 codeBlock 的 code 是字面字符串，不能绑定（实测报
                    // 「应该是字符串」4 次）。日志是动态的，所以用 text 绑定 ——
                    // 它支持 { $: 'data.x' }，跟面板里别的行一致。
                    { type: 'text', text: { $: 'data.logText' } },
                  ] },

                  // 子页四：添加与导入
                  // RUNTIME_PARAMS_V1（m13846）：第四个子页 —— 所有能调的旋钮都在这。
                  // POOL_CLEAN_V1（m13909）：原来散在「代理池」页的按钮/表单也搬到这里，
                  // 代理池只负责展示出口，这里负责所有动作和参数。
                  // RUNTIME_LAYOUT_V1（m14723）：运行参数页重排版 ——
                  // ① 顶部一行总状态（通道数 / 额度桶 / 账号池）
                  // ② 动作区：一键配置 + 三个操作（一行一条，带说明）
                  // ③ 自动注册：开关 + 间隔 + 每次注册几个账号
                  // ④ 参数区：按 GROUP_ORDER 分组（出口 IP 池 → 通道与账号 → 测试 → 发送 → 面板）
                  // ⑤ 底部：恢复默认
                  { label: '运行参数', children: [
                    { type: 'callout', tone: { $: 'data.warpTone' }, text: { $: 'data.warpText' } },
                    // COPY_TEXT_V1：复制运行参数顶部状态（方便汇报）。
                    { type: 'actions', items: [
                      { label: '复制状态', action: 'copyWarpText', icon: 'copy' },
                    ] },

                    { type: 'list', items: [
                      { title: { $: 'data.setupAllTitle' }, subtitle: '装齐 OpenCode 终端、opencode2api、CLIProxyAPI、gembridge、aether、WARP 并启动各端口，自动补 provider/凭据', trailing: { $: 'data.setupAllTrailing' }, tone: { $: 'data.setupAllTone' }, icon: 'play', action: { id: 'setupAll' } },
                      { title: { $: 'data.warpSetupTitle' }, subtitle: '只配 WARP 通道：下 usque、注册账号、起两批、验证出字', trailing: { $: 'data.warpSetupTrailing' }, tone: { $: 'data.warpSetupTone' }, icon: 'play', action: { id: 'warpSetup' } },
                      { title: { $: 'data.warpStartTitle' }, subtitle: '先试 MASQUE（443），不通自动改用 WireGuard（UDP）', trailing: { $: 'data.warpStartTrailing' }, tone: { $: 'data.warpStartTone' }, icon: 'bolt', action: { id: 'warpStart' } },
                      { title: { $: 'data.warpAutoTitle' }, subtitle: '不等间隔，立刻注册一批并接出通道', trailing: { $: 'data.warpAutoTrailing' }, tone: { $: 'data.warpAutoTone' }, icon: 'refresh', action: { id: 'warpAutoNow' } },
                      { title: '关掉所有通道', subtitle: 'MASQUE 和 WireGuard 一起停，流量回到本机直连', trailing: { $: 'data.warpStopTrailing' }, tone: { $: 'data.warpStopTone' }, icon: 'remove', action: { id: 'warpStop' } },
                      { title: '本机直连自检', subtitle: { $: 'data.directText' }, trailing: { $: 'data.directShort' }, tone: { $: 'data.directTone' }, icon: 'globe', action: { id: 'checkDirect' } },
                      // DEDUPE_ROW_V1（m19000）：「自动分配出口 IP」这一行删掉了 ——
                      // 它和下面表单里那个开关是同一个设置（readAutoAlloc），
                      // 两处都能改，状态还容易看着不一样。现在只留开关那一处。
                    ] },

                    // TOGGLE_FIELD_V1（m18760）：两个「开/关」性质的设置都放进这一张表单，
                    // 都是真正的开关控件（跟用户要的「自动注册那种类型」一致）。
                    // 合并成一张还有个硬约束：运行参数页顶层最多 32 项（检查器卡的），
                    // 之前拆成两张表单时正好 33 项，直接报错。
                    { type: 'form', submit: 'warpAutoSet', submitLabel: '保存自动设置', children: [
                      // AUTO_ALLOC_ALWAYS_V1：原来这里有个「额度用光时自动换一批出口」开关，
                      // 用户说「这个本来就是自动的，按钮去掉」。去掉按钮后又留了一行
                      // 灰字说明，用户又要求「去掉多余的额度用完自动换批那个提示文字」——
                      // 一行常驻说明讲一件恒定的行为，只是占地方，现在整行删掉。
                      // 行为不变：额度耗尽一律换批（bridgeSend 里那条降级分支早已删除）。
                      { type: 'toggle', label: `自动注册账号（${autoCfg.enabled !== false ? '开' : '关'}）`, bind: 'data.auto.enabled', value: autoCfg.enabled !== false },
                      { type: 'select', label: '隔多久注册一次', bind: 'data.auto.every', value: String(autoCfg.everyMinutes || 0), options: [
                        { label: '关闭', value: '0' },
                        { label: '15 分钟', value: '15' },
                        { label: '30 分钟', value: '30' },
                        { label: '1 小时', value: '60' },
                        { label: '3 小时', value: '180' },
                      ] },
                      { type: 'select', label: '每次注册几个账号', bind: 'data.auto.count', value: String(autoCfg.count || 2), options: AUTO_COUNT_OPTIONS.map((n) => ({ label: `${n} 个账号`, value: String(n) })) },
                    ] },

                    // ONE_SAVE_V1（m19020）：原来每个分组一张表单，各带一个
                    // 「保存出口 IP 池 / 保存通道与账号 / 保存测试 / 保存发送 / 保存面板」。
                    // 可 rtSave 处理的是整个 data.rt —— 点哪一个都是保存全部，
                    // 五个按钮干同一件事，还容易让人以为只存了那一组。
                    // 现在合成一张表，最下面只留一个「保存参数」。
                    { type: 'divider' },
                    { type: 'text', tone: 'muted', text: '—— 运行参数（改完点最下面的「保存参数」）——' },
                    { type: 'form', submit: 'rtSave', submitLabel: '保存参数', children: rtGroups.flatMap(({ group, fields }) => fields.map(f => (
                      // TOGGLE_FIELD_V1（m18760）：0/1 语义的字段渲染成开关，
                      // 跟「自动注册账号」是同一个控件 —— 打开/关上一眼看得见。
                      // value 直接绑当前值，用户不用再猜 1 还是 0。
                      f.type === 'toggle'
                        ? {
                          type: 'toggle',
                          label: `${RT_GROUP_TAG[group] || group} · ${f.label}（${f.value ? (f.onLabel || '开') : (f.offLabel || '关')}）`,
                          bind: `data.rt.${f.key}`,
                          value: Number(f.value) !== 0,
                        }
                        : {
                          type: 'number',
                          label: `${RT_GROUP_TAG[group] || group} · ${f.label}（${f.unit}）`,
                          bind: `data.rt.${f.key}`,
                          min: f.min,
                          max: f.max,
                        }
                    ))) },
                    { type: 'divider' },
                    { type: 'actions', items: [
                      { label: '恢复默认', action: 'rtReset', icon: 'refresh' },
                    ] },
                  ] },
                  // ADD_EXIT_IP_V1（m18448）：用户原话「Open code 的添加代理部分应该改为
                  // 添加出口 IP，并且导入文件的识别脚本应该识别的是出口 IP 的格式」。
                  // 这一页加的是「出口 IP」（本机 WARP 通道 / 公共 socks 出口），
                  // 名字沿用用户的话，别再说「代理」。
                  { label: '添加', children: [
                    { type: 'text', text: '添加出口 IP', style: { size: 'subtitle', weight: 'bold' } },
                    { type: 'text', tone: 'muted', text: 'txt / json / csv / yaml 都能导，自动去重；也能直接贴 IPv6 /64 段' },
                    // FIELD_BUDGET_V1（m18760）：运行参数页的「输入控件」有硬上限 32
                    // （检查器 INPUT_LIMITS.fields，是整张视图累计的）。25 个运行参数
                    // + 这里的表单 + 自动设置那张，正好会顶到 33 报错。
                    // 所以协议不再单独占一格下拉：要写协议就写在地址里
                    // （`socks5://1.2.3.4:1080`），不写按 socks5h 处理 —— 这也是
                    // 导入格式本来就支持的写法，等于两条路合一。
                    { type: 'form', submit: 'saveProxy', submitLabel: '添加一个', children: [
                      { type: 'textField', label: '出口地址', bind: 'data.proxy.host', placeholder: 'IP:端口，或 socks5://1.2.3.4:1080' },
                      { type: 'number', label: '端口', bind: 'data.proxy.port', min: 1, max: 65535 },
                    ] },
                    { type: 'divider' },
                    { type: 'actions', items: [
                      ...((!caps || !caps.features || caps.features.includes('files')) ? [{ label: '从文件导入', action: 'importProxy', icon: 'file' }] : []),
                    ] },
                    { type: 'form', submit: 'importProxyPaste', submitLabel: '从文本导入', children: [
                      { type: 'textField', label: '粘贴出口 IP 列表', bind: 'data.proxyPaste', multiline: true, maxLines: 5, placeholder: '每行一个：socks5://1.2.3.4:1080 或 2a09:bac5:1f0a:1173' },
                    ] },
                    { type: 'divider' },
                    { type: 'actions', items: [
                      { label: '清空全部出口 IP', action: 'clearProxy', icon: 'clear' },
                    ] },
                    { type: 'divider' },
                    { type: 'text', text: '添加 / 修改邮箱账号', style: { size: 'subtitle', weight: 'bold' } },
                    { type: 'text', tone: 'muted', text: '点「添加邮箱账号」在 Edge 打开 opencode.ai/auth；登录后创建 API Key，填下面保存。改账号：在「账号池」点某行使它「在用」→ 点「修改」→ 回这里改表再保存（Key 留空 = 不改）。' },
                    { type: 'actions', items: [
                      { label: '添加邮箱账号', action: 'ocOpenAuth', icon: 'globe' },
                    ] },
                    { type: 'form', submit: 'ocAdd', submitLabel: { $: 'data.ocSubmitLabel' }, children: [
                      { type: 'textField', label: '账号邮箱（登录用的那个）', bind: 'data.oc.email', placeholder: 'you@example.com' },
                      { type: 'textField', label: '账号 API Key（登录后创建）', bind: 'data.oc.key', placeholder: 'sk-... 或 zen key（修改时留空=不改）' },
                      { type: 'textField', label: '账号备注（可空）', bind: 'data.oc.label', placeholder: '比如「主号」' },
                    ] },
                  ] },
                ] },
              ] },

              // —— 标签三：中转站（RELAY_STATION_V1）——
              // 这里不是另一个站点列表，而是 CLIProxyAPI config.yaml 里 api-keys 的直接映射：
              // 用户填的四栏，就是 YAML 里的 provider / base-url / models / keys。
              { label: '中转站', children: [
                { type: 'callout', tone: { $: 'data.relayTone' }, text: { $: 'data.relaySummary' } },
                { type: 'actions', items: [
                  { label: '刷新配置', action: 'relayRefresh', icon: 'refresh' },
                  { label: '测网关', action: 'relayPing', icon: 'globe' },
                  { label: '同步选择器', action: 'relaySync', icon: 'model' },
                  { label: '建 Gemini Key', action: { id: 'relayOpenKeyPage', args: { provider: 'gemini' } }, icon: 'globe' },
                ] },
                { type: 'list', items: { $: 'data.relayItems' } },
                { type: 'confirm', id: 'relayDelConfirm', confirmLabel: { $: 'data.relayDelLabel' }, cancelLabel: '取消' },
                { type: 'divider' },
                { type: 'text', tone: 'muted', text: '这里写的就是 CLIProxyAPI 的 config.yaml：类型是 provider 键（gemini / openai / claude / vertex 等），Base URL、模型（一行一个，可写 原名:别名）、API Key 一一对应。同一个 Base URL 再存一次会覆盖它的模型和 Key；Key 一行一个，行尾空格加数字就是权重（如 sk-xxx 5），CPA 按权重轮询同一站点的多把 Key。proxy-url、headers 这些面板不认识的字段会原样保留。CPA 有文件监听，保存后自己热重载。' },
                { type: 'form', submit: 'relaySave', submitLabel: '保存到配置', children: [
                  { type: 'textField', label: '类型', bind: 'data.relay.type', placeholder: 'gemini / openai / claude / vertex' },
                  { type: 'textField', label: 'Base URL', bind: 'data.relay.baseUrl', placeholder: 'https://generativelanguage.googleapis.com' },
                  { type: 'textField', label: '模型（每行一个，可 原名:别名）', bind: 'data.relay.models', multiline: true, maxLines: 6, placeholder: 'gemini-3.6-flash:gemini-flash' },
                  { type: 'textField', label: 'API Key（每行一个；末尾空格加数字=权重）', bind: 'data.relay.keys', multiline: true, maxLines: 3, placeholder: 'AIza... 或 sk-...；想多扛流量写 sk-xxx 5' },
                ] },
                { type: 'text', tone: 'muted', text: { $: 'data.relayModelHead' } },
                { type: 'list', items: { $: 'data.relayModels' } },
                { type: 'text', tone: 'muted', text: '模型选择器里的「EAgent 中转站」由这里同步：保存或删除站点后自动写进 profile 的 llm-pi-ai，点「同步选择器」可手动再对一次。引擎启动时只读一次这类配置，所以要重启引擎后选择器里才会出现新模型。' },
              ] },
            ] },
          ],
        };
}

/**
 * EAGENT_PANEL_DATA_V1（m16501）：面板 5 秒心跳体（原来直接写在 registerDshGo 的 panel 配置里）。
 * 体内只用到模块级函数与 import（panelModel/warpStatus/probeProxy/readRuntime/...），
 * 唯一来自闭包的是 HOST 与 lf，改成参数传入 —— registerDshGo 因此再短 171 行。
 */
// RELAY_STATION_V1：中转站标签的数据。读配置和网关缓存都是同步的，
// 网络刷新在后台跑（relayPingAsync），下一次心跳自然就新了。
function relayStationRows(st) {
  const rows = [];
  const byType = new Map();
  for (const p of st.providers || []) {
    if (!byType.has(p.provider)) byType.set(p.provider, []);
    byType.get(p.provider).push(p);
  }
  for (const [type, list] of byType) {
    list.forEach((p, i) => {
      const names = p.models.map((m) => m.alias || m.name).filter(Boolean);
      const head = names.slice(0, 3).join(' / ');
      const more = names.length > 3 ? ` 等 ${names.length} 个` : '';
      const weights = p.keys.map((k) => Number(k.weight) || 1);
      const keyText = p.keys.length
        ? `${p.keys.length} 个 Key（${maskRelayKey(p.keys[0].apiKey)}${weights.some((w) => w > 1) ? `，权重 ${weights.join('/')}` : ''}）`
        : '没有 Key';
      rows.push({
        id: entryId(type, i),
        title: `${type} · ${p.name || '未命名'}`,
        subtitle: `${p.baseUrl || '—'} · ${keyText}${head ? ` · ${head}${more}` : ''}`,
        trailing: '删除',
        tone: p.keys.length && p.models.length ? 'good' : 'warn',
        action: { id: 'relayDelAsk', args: { id: entryId(type, i) } },
      });
    });
  }
  return rows;
}

function relayPingAsync() {
  if (relayPingRunning) return;
  relayPingRunning = true;
  const gw = readGateway();
  gatewayModels(gw, { timeoutMs: 8000 })
    .then((ids) => { relayModelsCache = { at: Date.now(), ok: true, models: ids, error: '' }; })
    .catch((e) => { relayModelsCache = { at: Date.now(), ok: false, models: [], error: String((e && e.message) || e).slice(0, 80) }; })
    .finally(() => { relayPingRunning = false; });
}

function relayViewData() {
  const st = readRelay();
  if (Date.now() - relayModelsCache.at > 60000) relayPingAsync();
  const models = new Set();
  let keyCount = 0;
  for (const p of st.providers || []) {
    keyCount += p.keys.length;
    for (const m of p.models) models.add(m.alias || m.name);
  }
  const gwOk = relayModelsCache.ok;
  const gwText = gwOk ? `网关在线（${relayModelsCache.models.length} 个模型）` : (relayModelsCache.error ? '网关没测通' : '网关未测');
  const summary = st.ok
    ? `CLIProxyAPI 中转站：${st.providers.length} 个站点 · ${models.size} 个模型 · ${keyCount} 个 Key；${gwText}`
    : `中转站读不到配置：${st.error}`;
  const rows = (relayModelsCache.models || []).slice(0, 40).map((id) => {
    const r = relayTestResults[id] || '';
    return {
      title: id,
      subtitle: r === 'ok' ? '上次：能出字' : (r === 'fail' ? '上次：失败' : '点一下测这句能不能出字'),
      trailing: '测试',
      tone: r === 'ok' ? 'good' : (r === 'fail' ? 'bad' : 'muted'),
      icon: 'model',
      action: { id: 'relayTestModel', args: { model: id } },
    };
  });
  return {
    relaySummary: summary,
    relayTone: !st.ok ? 'bad' : (st.providers.length ? (gwOk ? 'good' : 'info') : 'warn'),
    relayItems: st.ok ? relayStationRows(st) : [],
    relayDelLabel: relayPendingDel ? '确认删除' : '先点一个站点',
    relay: { type: '', baseUrl: '', models: '', keys: '' },
    relayModelHead: gwOk
      ? '网关已暴露的模型（点一行就发一句话测）'
      : (relayModelsCache.error ? `网关没测通：${relayModelsCache.error}` : '网关模型还没拉取，点上面的「测网关」'),
    relayModels: rows,
  };
}
function eagentPanelData(HOST, lf, scope, emit, caps) {
      let alive = true;
      let busy = false;
      let timer = null;
      let autoTimer = null;
      let standbyTimer = null;
      const toneOf = (ok) => (ok ? 'good' : 'warn');
      const run = async () => {
        if (busy || !alive) return;
        busy = true;
        // LOCK_SAFE_V1（m16847）：整个主体必须包在 try/finally 里。
        // 以前 busy = false 只写在最后一次 emit() 之后，只要中途任何一步抛错
        // （最典型的是 emit 本身：App 面板切走/关闭时宿主会抛），
        // busy 就永久停在 true —— 之后 run() 每 1 秒进来自查一次、立刻 return，
        // 出口 IP 探测、模型测试、自动筛选三条自动链路一起停摆，
        // 表现就是「什么都要我手动点」。实测第 3 次 emit 抛错后 18 秒一次都没再跑。
        try {
          let st = null;
          try { st = await (await lf(`${BRIDGE_URL}/status`, {})).json(); } catch (_) {}
          if (!alive) return; // finally 里会复位 busy
          // FAST_TICK_V1（m15338）：runEagentSetupCheck 要探 ADB/无线调试/CDP/桥接/终端，
          // 一次 6~12 秒。一键配置在跑的时候用户正盯着那一行看进度，
          // 却因为这个慢检查，界面十几秒都不动一下（实测点了之后 4 秒、8 秒仍显示旧文案）。
          // 所以一键配置期间跳过这项检查，沿用上一次的结果 —— 反正那会儿用户看的是通道进度。
          let check = null;
          // 平时也不必每 5 秒重探一遍：这几项（ADB/无线调试/CDP/桥接/终端）变化很慢，
          // 15 秒内的结果直接复用，让 5 秒的心跳真的跑满 5 秒。
          //
          // SETUP_OFF_THREAD_V1：这一项**不能 await**。
          // runEagentSetupCheck 要探 ADB / 无线调试 / CDP / 桥接 / 终端，一次 6~12 秒；
          // 它卡在 data 回调里时 busy 一直是 true，后面的 emit 全被 `if (busy) return`
          // 跳过 —— 表现出来就是「日志隔几分钟才刷一次」「面板状态不动」。
          // 现在改成后台跑：有旧结果就先用旧的，检查结果回来后再触发下一轮。
          const checkFresh = lastSetupCheck && (Date.now() - lastSetupCheckAt < 15000);
          if (warpRunning || setupAllRunning || checkFresh) {
            check = lastSetupCheck;
          } else {
            check = lastSetupCheck;                    // 先用上一次的，绝不等
            if (!setupCheckRunning) {
              setupCheckRunning = true;
              void runEagentSetupCheck()
                .then((r) => { if (r) { lastSetupCheck = r; lastSetupCheckAt = Date.now(); } })
                .catch(() => {})
                .finally(() => { setupCheckRunning = false; });
            }
          }
          if (!alive) return; // finally 里会复位 busy
          const connected = !!(st && st.ok && st.cdp);
          // /status 的 site 是对象（{id,name,url,...}），直接拼进字符串会变成
          // 「站点 [object Object]」——用户看到的就是这行（m08870）。
          const siteName = (st && st.site && (st.site.name || st.site.id)) || '';
          const c = check || { adb: { ok: false, short: '—', text: '—' }, wifi: { ok: false, short: '—', text: '—' }, cdp: { ok: false, short: '—', text: '—' }, bridge: { ok: false, short: '—', text: '—' }, opencode: { ok: false, short: '—', text: '—' } };
          // AUTO_TICK_ONE_SOURCE_V1（m16847）：三条自动探测（筛选 / 模型测试 / 出口 IP）
          // 原来只写在这个 data 回调里 —— 面板不打开就一次都不跑，用户看到的就是
          // 「什么都要我自己点」。现在抽成模块级 autoProbeTick()，由 apply() 里的
          // 常驻定时器驱动，面板打开时再额外触发一次（保证进面板立刻有新鲜数据）。
          autoProbeTick();
          const dc = directCheckText();
          const wp = warpPanelText();
          const autoCfg = readAutoReg();
          const ar = autoRegText();
          const relayUi = relayViewData();
          emit({
            ...relayUi,
            status: connected ? `EAgent 已连接${siteName ? '（站点 ' + siteName + '）' : ''}` : 'EAgent 未连接',
            autoRegText: ar.text,
            autoRegShort: ar.short,
            autoRegTone: ar.tone,
            // AUTO_REG_BIND_V1（m13493）：表单 bind 到 data.auto.*，但这三个键以前从来
            // 没 emit 过 → 控件渲染成空、提交也是空，于是"保存"被当成"退出自动注册"。
            // 必须把当前值推进 data，控件才拿得到真实值。
            auto: {
              enabled: autoCfg.enabled !== false,
              every: String(autoCfg.everyMinutes || 0),
              count: String(autoCfg.count || 2),
            },
            // RUNTIME_PARAMS_V1（m13846）：表单要显示当前值，缺了就会像之前
            // auto 那样「保存变成清空」——bind 的键必须在 data 里真存在。
            rt: (() => {
              const cur = readRuntime();
              const out = {};
              for (const k of Object.keys(cur)) out[k] = String(cur[k]);
              return out;
            })(),
            warpTitle: 'WARP 出口',
            statusTone: connected ? 'good' : 'muted',
            adbText: c.adb.text, adbShort: c.adb.short || '', adbTone: toneOf(c.adb.ok),
            wifiText: c.wifi.text, wifiShort: c.wifi.short || '', wifiTone: toneOf(c.wifi.ok),
            cdpText: c.cdp.text, cdpShort: c.cdp.short || '', cdpTone: toneOf(c.cdp.ok),
            bridgeText: c.bridge.text, bridgeShort: c.bridge.short || '', bridgeTone: toneOf(c.bridge.ok),
            opencodeText: c.opencode.text, opencodeShort: c.opencode.short || '', opencodeTone: toneOf(c.opencode.ok),
            directText: dc.text, directShort: dc.short, directTone: dc.tone,
            warpText: wp.text, warpShort: wp.short, warpTone: wp.tone,
            // WARP_BUTTON_LIVE_V1：起通道按钮本身要反映状态，不用再看顶部那行字。
            // 三个字段：标题（起通道/正在起/已起来）、尾标（几批几条）、色调。
            warpStartTitle: (() => {
              if (warpRunning) return warpAction === '攒能用出口' ? '起通道中…' : (warpAction || '处理中…');
              const st2 = warpStatus();
              if (st2.running.length) return '起通道';
              return '起通道';
            })(),
            warpStartTrailing: (() => {
              if (warpRunning) {
                // 起通道过程中，隧道逐条起来，用当前在跑数当进度；
                // 更细的「第 N 个能用」看 top callout 的 warpText。
                const live = warpStatus().running.length;
                return live ? `${live} 条在跑` : '…';
              }
              const b = readBatches();
              const aN = b.active ? b.active.ports.length : 0;
              const bN = b.standby ? b.standby.ports.length : 0;
              return (aN || bN) ? `A${aN}·B${bN}` : '';
            })(),
            warpStartTone: warpRunning ? 'info' : ((readBatches().active && readBatches().active.ports.length) ? 'good' : 'muted'),
            // SETUP_ALL_V1：全部组件一键配置 + 只配 WARP 通道的按钮
            setupAllTitle: setupAllRunning ? '一键配置（全部组件）中…' : '一键配置（全部组件）',
            setupAllTrailing: setupAllRunning ? (setupAllProgress || '…') : (setupAllLast ? setupAllLast.short : '装齐依赖并启动'),
            setupAllTone: setupAllRunning ? 'info' : (setupAllLast ? (setupAllLast.ok ? 'good' : 'warn') : 'info'),
            // 一键配置按钮（WARP 通道）
            warpSetupTitle: warpRunning && warpAction === '一键配置' ? 'WARP 配置中…' : 'WARP 通道一键配置',
            warpSetupTrailing: warpRunning && warpAction === '一键配置' ? (warpProgress || '…') : '',
            warpSetupTone: (warpRunning && warpAction === '一键配置') ? 'info' : 'info',
            // 补账号按钮
            warpAutoTitle: autoRegRunning() ? '补账号中…' : '现在补一次账号',
            warpAutoTrailing: autoRegRunning() ? '…' : '',
            warpAutoTone: autoRegRunning() ? 'info' : 'muted',
            // 关通道按钮
            warpStopTrailing: (() => { const n = warpStatus().running.length; return n ? `${n} 条` : ''; })(),
            warpStopTone: warpStatus().running.length ? 'warn' : 'muted',
            // 代理池 / 模型状态两页的内容也走绑定：探活和模型测试都在后台跑，
            // 这里每 5 秒把算好的行推一次，界面自己就变色了（m08787「点了没反应」）。
            // panelModel() 内部按版本号缓存，没变化时是同一个对象，不做重复计算。
            ...(() => {
              const M = panelModel();
              return {
                poolSummary: M.summary,
                exitModels: exitModelItems(),
                poolTone: M.summaryTone,
                pageText: M.pageText,
                usedText: M.usedText,
                sweepText: M.sweepText,
                proxyItems: M.items,
                ...exitManageData(),
                // BACKUP_EXITS_V1：备用出口 ip 那一页的数据（每次心跳重算，很轻）。
                ...(() => { const bx = backupExitItems(); return { backupItems: bx.items, backupSummary: bx.summary, backupTone: bx.tone }; })(),
                // OC_POOL_V1：账号池（额度挂在账号上，不是 IP 上）
                ...(() => {
                  syncOcActiveFromGateway();
                  const pool = readOcPool();
                  const rows = ocPoolItems();
                  const active = pool.accounts.find((a) => a.id === pool.activeId) || null;
                  const usable = pool.accounts.filter((a) => (pool.state[a.id] || {}).kind === 'usable').length;
                  return {
                    ocPoolItems: rows,
                    ocModels: ocModelItems(),
                    // 表单一进来就得有这三个键，否则 bind 拿不到值、提交会被当成空
                    // 表单初始值来自模块级 ocForm：修改时预填，保存/返回后清空。
                    ...ocManageData(),
                    oc: { ...ocForm },
                    ocPoolSummary: (() => {
                      if (!pool.accounts.length) return '还没有账号。加一个 opencode.ai 的 API Key，就会以「每个账号一份额度」的方式轮换使用——额度挂在账号上，换 IP 没用。';
                      const ipAge = pool.ipQuotaAt ? Date.now() - Number(pool.ipQuotaAt) : -1;
                      const ipResetAt = pool.ipQuotaAt
                        ? Number(pool.ipQuotaAt) + (Number(pool.ipQuotaResetInMs) > 0 ? Number(pool.ipQuotaResetInMs) : 60 * 60 * 1000)
                        : 0;
                      const ipFresh = ipAge >= 0 && Date.now() < ipResetAt;
                      const prog = ocProbeProgress.running
                        ? (ocProbeProgress.phase === 'rotating'
                          ? '本机出口 IP 被限流 → 正在自动更换移动数据 IP…（约 10~60 秒） · '
                          : ocProbeProgress.phase === 'retesting'
                            ? `出口 IP 已换好（${ocProbeProgress.rotateNote || '已更换'}），正在自动重测账号 ${ocProbeProgress.done}/${ocProbeProgress.total}… · `
                            : `正在测试账号 ${ocProbeProgress.done}/${ocProbeProgress.total}…（后台跑，不占界面等待） · `)
                        : '';
                      const lp = pool.lastProbe;
                      let lastNote = '';
                      if (lp && !ocProbeProgress.running && !ipFresh) {
                        const parts = [`${lp.usable || 0} 个能用`];
                        if (lp.quota) parts.push(`${lp.quota} 个额度用完`);
                        if (lp.network) parts.push(`${lp.network} 个不通`);
                        if (lp.unavailable) parts.push(`${lp.unavailable} 个模型不可用`);
                        const mins = Math.max(0, Math.round((Date.now() - Number(lp.at || 0)) / 60000));
                        lastNote = `；上次测试 ${lp.total} 个账号：${parts.join('，')}（${mins ? mins + ' 分钟前' : '刚刚'}）`;
                      }
                      const lr = pool.lastIpRotate;
                      if (lr && lr.at && !ocProbeProgress.running && Date.now() - Number(lr.at) < 15 * 60 * 1000) {
                        lastNote += lr.ok
                          ? `；已自动换 IP（${lr.before || '?'} → ${lr.after || '?'}）并重测`
                          : `；自动换 IP 失败：${lr.reason || '未知'}`;
                      }
                      let head;
                      if (ipFresh) {
                        const leftMin = Math.max(1, Math.round((ipResetAt - Date.now()) / 60000));
                        head = `共 ${pool.accounts.length} 个账号；本机出口 IP 的 opencode.ai 免费额度被限流（约 ${leftMin} 分钟后恢复）—— 免费模型全都 429，换账号没用，要换出口 IP；账号自身状态没改（不是账号额度用完）`;
                      } else {
                        head = `共 ${pool.accounts.length} 个账号，上次测到 ${usable} 个可用`;
                      }
                      return `${prog}${head}${lastNote}`
                        + (active ? `；在用：${String(active.label || maskKey(active.key))}` : '')
                        + (pool.accounts.length > 1 ? (pool.autoRotate === false ? '；自动轮换已关（只用当前账号）' : '；自动轮换开（额度用完换下一个，循环）') : '');
                    })(),
                    ocPoolTone: (() => {
                      if (!pool.accounts.length) return 'info';
                      if (ocProbeProgress.running) return 'info';
                      const ipResetAtT = pool.ipQuotaAt
                        ? Number(pool.ipQuotaAt) + (Number(pool.ipQuotaResetInMs) > 0 ? Number(pool.ipQuotaResetInMs) : 60 * 60 * 1000)
                        : 0;
                      if (pool.ipQuotaAt && Date.now() < ipResetAtT) return 'warn';
                      return usable ? 'good' : 'warn';
                    })(),
                    ocRotateLabel: '自动轮换：' + (pool.autoRotate === false ? '关' : '开'),
                  };
                })(),
              };
            })(),
            // BRIDGE_LOG_V1（m17628）：日志页的内容。只取最后 40 行 —— 面板是给人扫的，
            // 塞 600 行进去既刷不动也看不清；要看久远的直接翻 .bridge-log.txt。
            // LOG_NO_PATH_V1（m19050）：提示文字里不再摆文件路径 —— 面板是手机屏，
            // 一行路径就占掉小半行，用户也不打算去翻文件。只说行数和排序。
            logHeadText: (() => {
              try {
                const n = readBridgeLog(600).length;
                return n ? `共 ${n} 行 · 最新 40 行在最上面` : '还没有日志';
              } catch { return '还读不到日志'; }
            })(),
            // LOG_NEWEST_FIRST_V1（m18980）：面板那块文本高度有限，正序排时一眼看到的是
            // 最早几行，最新的沉在底下 —— 这就是「看不了最新的日志」。改成最新在上。
            logText: (() => {
              try { return readBridgeLog(40).slice().reverse().join('\n') || '（空）'; } catch { return '（读不到）'; }
            })(),
          });
        } catch (e) {
          swallow(e, 'index.js:3566');
        } finally {
          busy = false;
        }
      };
      // AUTO_REG_TICK_V1（m13260）：面板开着的时候，每 5 秒看一眼
      // 「该不该补账号」，到点就自己注册 + 验证 + 接进出口。
      // 放在面板轮询里跑，是因为插件没有常驻定时器权限；
      // 面板关掉就停，用户下次打开会立刻补上（lastRunAt 是落盘的）。
      // DUAL_ONLY_V1（m18990）：原来这里有个「后台常备下一批」的定时器（warmStandby）。
      // 双缓冲结构下 B 批就是备好的那批，起通道时一并抽好；这层旧循环只会抢账号、
      // 抢 /64，把正在起的批次挤掉，已经整个删掉了。
      const autoTick = () => {
        if (!alive) return;
        autoRegTick({
          probeExit: (proxy) => probeTunnelLive(proxy, { timeoutMs: 12000 }),
        }).then((r) => {
          // REG_ONLY_V1（m19040）：自动补号只加账号，不再自己接通道 ——
          // 以前这里每 30 分钟会顺手起一批散通道，用户没点「起通道」也看见通道在跑。
          if (r && r.ran && r.registered) {
            try { console.log(`[eagent] 自动补号：新注册 ${r.registered} 个账号`); } catch { /* ignore */ }
          }
        }).catch(() => {});
      };
      run();
      // 面板数据推送间隔内部固定读取（旧配置可能写了很小值，钳到 >=1 秒）。
      timer = setInterval(run, Math.max(1000, Number(readRuntime().panelIntervalMs) || 5000));
      autoTimer = setInterval(autoTick, 5000);
      setTimeout(autoTick, 3000);
      return () => {
        alive = false;
        if (timer) clearInterval(timer);
        if (autoTimer) clearInterval(autoTimer);
        if (standbyTimer) clearInterval(standbyTimer);
      };
}

/**
 * EAGENT_PANEL_ACTIONS_V1（m16501）：面板所有按钮的处理体（原来直接写在 registerDshGo 里）。
 * 只依赖 dshGo（读文件/开链接）、lf（3080 回环请求）与模块级函数，doConnect 也一并传入。
 * registerDshGo 因此从 795 行降到约 120 行。
 */
function eagentPanelActions({ doConnect, dshGo, lf, HOST }) {
  return {
      connect: (scope, event) => ({
        pending: { label: '正在启动', timeoutMs: 45000 },
        result: async (signal) => doConnect(signal),
      }),
      disconnect: (scope, event) => ({
        pending: { label: '正在断开', timeoutMs: 15000 },
        result: async (signal) => {
          try {
            await lf(`${BRIDGE_URL}/stop`, {
              method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal,
            });
            if (signal.aborted) return { toast: '已取消' };
            return { toast: '已断开 EAgent' };
          } catch (e) {
            if (signal.aborted) return { toast: '已取消' };
            return { toast: '断开失败：' + String((e && e.message) || e).slice(0, 40) };
          }
        },
      }),
      diagnose: (scope, event) => [
        { type: 'overlay', op: 'show', instance: 'diag', id: 'eagent-diag-subtitle' },
      ],
      // RUNTIME_PARAMS_V1（m13846）：保存运行参数。
      // action 签名是 (scope, event)，只写一个参数会拿到 scope，表单值全空。
      rtSave: (scope, event) => {
        const vals = (event && event.value && event.value.values) || {};
        const patch = {};
        for (const key of Object.keys(RUNTIME_FIELDS)) {
          const raw = vals[`data.rt.${key}`];
          if (raw === undefined || raw === null) continue;
          // RT_ZERO_KEEP_V1：空串不能再一刀切跳过。
          // 数字字段清空 = 用户想改（旧行为直接丢弃，于是「我改了它却回到默认」）；
          // 开关字段回传 false 时旧代码也会走到这里被 '' 判断误伤。
          if (raw === '') {
            if (RUNTIME_FIELDS[key] && RUNTIME_FIELDS[key].type === 'toggle') continue;
            const f0 = RUNTIME_FIELDS[key];
            // 数字留空按该字段的最小值处理（比「悄悄回默认」可预期）。
            patch[key] = Number(f0 && f0.min) || 0;
            continue;
          }
          // TOGGLE_FIELD_V1：开关控件回传的是布尔（有时是字符串 "true"/"on"），
          // 直接 Number() 会得到 NaN 而被丢掉 —— 表现为「点了开关保存没反应」。
          const f = RUNTIME_FIELDS[key];
          if (f && f.type === 'toggle') {
            const on = !(raw === false || raw === 0 || raw === '0' || raw === 'false' || raw === 'off');
            patch[key] = on ? 1 : 0;
            continue;
          }
          const n = Number(raw);
          if (Number.isFinite(n)) patch[key] = n;
        }
        if (!Object.keys(patch).length) return { toast: '没有改动' };
        const before = readRuntime();
        const after = writeRuntime(patch);
        const changed = Object.keys(patch).filter(k => before[k] !== after[k]);
        // 值本来就对也算「保存过了」，只是没变化，给个明确回话别让用户以为失败。
        if (!changed.length) return { toast: '保存了，和原来一样' };
        const clipped = changed.filter(k => Number(patch[k]) !== after[k]);
        const tip = clipped.length ? `（${clipped.length} 个超出范围，已夹到允许值）` : '';
        return { toast: `已保存 ${changed.length} 项${tip}，下次刷新生效`, refresh: true };
      },
      rtReset: () => {
        resetRuntime();
        return { toast: '已恢复默认参数', refresh: true };
      },
      // BACKUP_EXITS_V1：备用出口 ip 页的两个动作。
      // BACKUP_EXITS_V2：探测所有接入通道（直连 / 服务器网关 / 静态 socks / WARP）。
      // PARALLEL_PROBE_V1：原来逐条串行探测，出口一多（8 条 socks 就是 8×20s）
      // 必超 90 秒的 pending 上限，界面报「超时」，其实后台还在跑。
      // 改成 4 路并发 + 上限放宽到 150 秒：20 条最坏 100 秒也能收完。
      probeBackup: () => ({
        pending: { label: '探测通道', timeoutMs: 150000 },
        result: async (signal) => {
          const list = backupExitDescriptors();
          let ok = 0;
          const failed = [];
          let cursor = 0;
          const worker = async () => {
            for (;;) {
              if (signal && signal.aborted) return;
              const d = list[cursor++];
              if (!d) return;
              try {
                const r = await probeOneExit(d.id);
                if (r.kind === 'usable') ok += 1;
                else failed.push(d.label + '：' + (BACKUP_KIND_TEXT[r.kind] || r.kind || '未知'));
              } catch (e) {
                failed.push(d.label + '：' + String((e && e.message) || e).slice(0, 20));
              }
            }
          };
          await Promise.all([worker(), worker(), worker(), worker()]);
          if (signal && signal.aborted) return { toast: '已取消' };
          const tail = failed.length ? ' · 不行：' + failed.slice(0, 2).join('、') : '';
          return { toast: ('可用 ' + ok + '/' + list.length + tail).slice(0, 40) };
        },
      }),
      // 单条通道探测（点行）。
      probeOne: (scope, event) => {
        const id = String((event && event.value && event.value.id) || '');
        if (!id) return { toast: '没认出这条通道' };
        return {
          pending: { label: '探测中', timeoutMs: 40000 },
          result: async () => {
            try {
              const r = await probeOneExit(id);
              return { toast: (BACKUP_KIND_TEXT[r.kind] || r.kind || '未知') + (r.ms ? ' · ' + r.ms + 'ms' : '') };
            } catch (e) {
              return { toast: '探测失败：' + String((e && e.message) || e).slice(0, 30) };
            }
          },
        };
      },
      copyBackup: () => {
        const bx = backupExitItems();
        const lines = [bx.summary];
        for (const it of bx.items) lines.push('- ' + it.title + ' · ' + (it.trailing || '') + (it.subtitle ? ' · ' + it.subtitle : ''));
        return { copy: lines.join('\n').slice(0, 8000), toast: '已复制通道清单' };
      },
      // EXIT_MANAGE_V1：出口 IP 池面板管理动作（对齐账号池的 选中/修改/删除/复制/测试）。
      exitEditSel: () => {
        const proxy = readPinnedProxy();
        const list = readBridgeProxies();
        if (!proxy || !list.includes(proxy)) return { toast: '先点上面某条出口' };
        const m = /^socks5:\/\/127\.0\.0\.1:(\d+)$/i.exec(proxy);
        if (!m) return { toast: '外部导入的代理不能重抽，可以删除后重新导入' };
        const port = Number(m[1]);
        return {
          pending: { label: '换新出口', timeoutMs: 45000 },
          result: async () => {
            try {
              const r = await runtimeRedrawExit({
                port,
                probeExit: (px) => probeTunnelLive(px, { timeoutMs: 12000 }),
                swapLimit: 10,
                waitMs: 12000,
              });
              const kind = String((r && r.kind) || '');
              return { toast: r && r.ok ? ('已换新出口 · ' + (kind || '可用')) : ('重抽未成功 · ' + (kind || '未知')), refresh: true };
            } catch (e) {
              return { toast: '重抽失败：' + String((e && e.message) || e).slice(0, 30) };
            }
          },
        };
      },
      exitDelAsk: () => {
        const proxy = readPinnedProxy();
        const list = readBridgeProxies();
        if (!proxy || !list.includes(proxy)) return { toast: '先点上面某条出口' };
        const short = String(redactProxyText(proxy) || proxy).slice(0, 24);
        if (exitDelArmed !== proxy || Date.now() - exitDelArmedAt > 15000) {
          exitDelArmed = proxy;
          exitDelArmedAt = Date.now();
          return { toast: '再点一次「删除」确认删 ' + short };
        }
        writeBridgeProxies(list.filter((p) => p !== proxy));
        writePinnedProxy('');
        exitDelArmed = '';
        try {
          const cache = readProbeCache();
          delete cache[proxy];
          probeCache = cache;
          writeProbeCache();
        } catch { /* ignore */ }
        const m = /^socks5:\/\/127\.0\.0\.1:(\d+)$/i.exec(proxy);
        if (m) { void stopWarpExit(Number(m[1])).catch(() => {}); }
        return { toast: '已删除这条出口' + (m ? '并关掉隧道' : ''), refresh: true };
      },
      exitCopySelProxy: () => {
        const proxy = readPinnedProxy();
        const list = readBridgeProxies();
        if (!proxy || !list.includes(proxy)) return { toast: '先点上面某条出口' };
        return { copy: String(proxy), toast: '已复制出口地址' };
      },
      exitCopySelSeg: () => {
        const proxy = readPinnedProxy();
        const list = readBridgeProxies();
        if (!proxy || !list.includes(proxy)) return { toast: '先点上面某条出口' };
        let seg = '';
        const m = /^socks5:\/\/127\.0\.0\.1:(\d+)$/i.exec(proxy);
        if (m) {
          try { seg = segOfPort(Number(m[1])) || ''; } catch { /* ignore */ }
        }
        if (!seg) {
          try {
            const hit = (exitIps || []).find((x) => x && x.proxy === proxy);
            if (hit && hit.seg64) seg = String(hit.seg64);
          } catch { /* ignore */ }
        }
        if (!seg) return { toast: '这条还没有探到 /64' };
        return { copy: seg, toast: '已复制 /64' };
      },
      // 单条 WARP 出口重抽：换一条隧道 = 换一个 IPv6 /64 = 换一个额度桶。
      exitRedraw: (scope, event) => {
        const port = Number((event && event.value && event.value.port) || 0);
        if (!port) return { toast: '这条没有可重抽的端口' };
        return {
          pending: { label: '重抽出口', timeoutMs: 45000 },
          result: async () => {
            try {
              const r = await runtimeRedrawExit({
                port,
                probeExit: (px) => probeTunnelLive(px, { timeoutMs: 12000 }),
                swapLimit: 10,
                waitMs: 12000,
              });
              const kind = String((r && r.kind) || '');
              return { toast: r && r.ok ? ('已换新出口 · ' + (kind || '可用')) : ('重抽未成功 · ' + (kind || '未知')) };
            } catch (e) {
              return { toast: '重抽失败：' + String((e && e.message) || e).slice(0, 30) };
            }
          },
        };
      },
      // DIRECT_DIAG_V1（m10500）：「本机直连自检」这一行。
      // 用 pending 跑（最长 15 秒），让用户看到「正在测」而不是干等；
      // 结果落 lastDirectCheck，5 秒轮询的 data 会自己把它显示出来。
      checkDirect: () => ({
        pending: { label: '直连自检', timeoutMs: 20000 },
        result: async () => {
          const r = await checkDirectEgress();
          if (!r) return { toast: '正在测，稍等' };
          const kindText = r.ok ? '本机直连能用' : '本机直连不能用';
          // deferred 结果只允许 insert/copy/toast/patch，不能 refresh ——
          // 面板靠 data 的 5 秒轮询自己更新（directText 已绑定）。
          return { toast: `${kindText} · ${r.ms}ms` };
        },
      }),
      // OC_POOL_V1：账号池动作（照 cmdc-pak 的「账号 = 桶」模型）
      // OC_OPEN_AUTH_V1：跳 opencode 登录页（App 会先问一次再打开浏览器）。
      // OC_USE_MODEL_V1：把 EAgent 账号池站点的模型切成点中的那个。
      ocUseModel: (scope, event) => {
        const model = String((event && event.value && event.value.model) || '').trim();
        if (!model) return { toast: '没拿到模型名' };
        try {
          const cfgPath = path.join(PLUGIN_DIR, 'config.json');
          const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
          const site = (cfg.sites || []).find((x) => x && x.id === 'eagent-pool');
          if (!site) return { toast: '找不到 EAgent 账号池 站点' };
          site.model = model;
          fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 1));
          return { toast: '已切到 ' + model };
        } catch (e) {
          return { toast: '切换失败：' + String((e && e.message) || e).slice(0, 30) };
        }
      },
      // EXIT_USE_MODEL_1TO1_V1：出口池版 ocUseModel —— 只改出口池站点模型。
      exitUseModel: (scope, event) => {
        const model = String((event && event.value && event.value.model) || '').trim();
        if (!model) return { toast: '没拿到模型名' };
        try {
          const cfgPath = path.join(PLUGIN_DIR, 'config.json');
          const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
          const site = (cfg.sites || []).find((x) => x && x.id === 'opencode-bridge');
          if (!site) return { toast: '找不到出口池站点' };
          site.model = model;
          fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 1));
          exitModelsCache = { at: 0, items: exitModelsCache.items };
          return { toast: '已切到 ' + model };
        } catch (e) {
          return { toast: '切换失败：' + String((e && e.message) || e).slice(0, 30) };
        }
      },
      ocCopyKey: () => {
        const pool = readOcPool();
        const acc = pool.accounts.find((a) => a.id === pool.activeId) || pool.accounts[0] || null;
        if (!acc || !acc.key) return { toast: '账号池里还没有 Key' };
        return { copy: String(acc.key), toast: '已复制 ' + (acc.email || acc.label || '当前账号') + ' 的完整 Key' };
      },
      // OC_OPEN_AUTH_V4：用户要的是「一定在 Edge 里打开」——link 走的是系统默认浏览器，
      // 默认不一定是 Edge，还会先弹一次确认框。这里直接用 adb 发 VIEW intent 并 -p 指定
      // Edge 包名：不弹确认、必定落在同一个 Edge 进程里（EAgent 的 CDP 立刻能看到新标签）。
      // 只有 adb 不通时才退回 link，保证不会点了没反应。
      ocOpenAuth: () => {
        const url = 'https://opencode.ai/auth';
        try {
          const target = String(readBridgeConfigFile()[ADB_TARGET_KEY] || '').trim();
          if (/^[0-9.]+:[0-9]+$/.test(target)) {
            const r = spawnSync('adb', ['-s', target, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', url, '-p', 'com.microsoft.emmx'], { timeout: 12000, encoding: 'utf8' });
            const out = String(r.stdout || '') + String(r.stderr || '');
            if (/Starting: Intent/i.test(out)) return { toast: '已在 Edge 打开登录页' };
          }
        } catch (e) { swallow(e, 'index.js:ocOpenAuth'); }
        return { link: url, toast: 'adb 不可用，改用浏览器打开' };
      },
      // OC_GO_OAUTH_V1：Go OAuth 设备码登录（复刻 cmdc-pak 的 opencode 登录态机制）。
      // 点一下 → 拿授权链接 + 后台轮询；用户打开链接登录后，网关拿到 Go 订阅登录态。
      ocGoLogin: () => ({
        pending: { label: '发起 Go OAuth 登录', timeoutMs: 15000 },
        result: async () => {
          try {
            const j = await ocAdminFetch('/api/go/auth/start', { method: 'POST', body: {}, timeoutMs: 8000 });
            if (!j || !j.pending || !j.pending.verification_url) return { toast: '发起失败：网关未就绪' };
            ocGoAuth.pendingId = String(j.pending.id || '');
            ocGoAuth.last = j;
            ocGoAuthStartPolling();
            const url = String(j.pending.verification_url);
            const code = String(j.pending.user_code || '');
            // 用 copy 把链接复制到剪贴板，toast 里也把用户代码和链接文字显示出来，
            // 这样用户既能看到、也能直接粘贴（dsh-go 的 link 只会打开浏览器、不显示链接）。
            return { copy: url, toast: (code ? '授权代码 ' + code + '；链接已复制到剪贴板' : '链接已复制到剪贴板，打开登录 opencode') };
          } catch (e) { return { toast: '发起失败：' + String((e && e.message) || e).slice(0, 30) }; }
        },
      }),
      // OC_GO_QUOTA_V1：读 Go 订阅额度窗口（five_hour / weekly / monthly），
      // 返回给用户看当前登录账号还剩多少，而不是盲目轮换。
      ocGoQuota: () => ({
        pending: { label: '读取额度窗口', timeoutMs: 12000 },
        result: async () => {
          try {
            const q = await ocAdminFetch('/api/model-quotas', { method: 'GET', timeoutMs: 8000 });
            if (!q) return { toast: '读取失败：网关未就绪' };
            const line = (q.accounts && q.accounts.length)
              ? ('账号 ' + q.accounts.length + ' 个' + (q.scope ? ' · ' + q.scope : ''))
              : ('模型 ' + (q.catalog && q.catalog.exposed) + ' 个可见' + (q.note ? '；额度由上游共享' : ''));
            return { toast: line };
          } catch (e) { return { toast: '读取失败：' + String((e && e.message) || e).slice(0, 30) }; }
        },
      }),
      ocAdd: (scope, event) => {
        const vals = (event && event.value && event.value.values) || {};
        const key = String(vals['data.oc.key'] || '').trim();
        const label = String(vals['data.oc.label'] || '').trim();
        const email = String(vals['data.oc.email'] || '').trim();
        const pool = readOcPool();
        // OC_MANAGE_V1：ocEditId 非空 = 保存修改，否则 = 新增。共用一张表。
        if (ocEditId) {
          const acc = pool.accounts.find((a) => a.id === ocEditId);
          if (!acc) {
            ocEditId = '';
            ocResetForm();
            return { toast: '这个账号已经不在池子里了', refresh: true, patch: ocManageData() };
          }
          if (key && pool.accounts.some((a) => a.id !== acc.id && a.key === key)) {
            return { toast: '这个 key 已经在别的账号上了' };
          }
          acc.email = email;
          acc.label = label;
          if (key && key !== acc.key) {
            acc.key = key;
            // 换 key 等于换了额度：旧的状态不作数。
            if (pool.state) delete pool.state[acc.id];
          }
          acc.updatedAt = Date.now();
          writeOcPool(pool);
          const wasActive = pool.activeId === acc.id;
          if (wasActive) applyOcPoolActive();
          const name = ocAccName(acc);
          ocEditId = '';
          ocResetForm();
          return { toast: '已保存修改：' + name.slice(0, 20), refresh: true, patch: ocManageData() };
        }
        if (!key) return { toast: '请先填 API Key' };
        if (pool.accounts.some((a) => a.key === key)) return { toast: '这个 key 已经在池子里了' };
        const id = 'k' + Date.now().toString(36);
        pool.accounts.push({ id, label: label || email || ('账号 ' + (pool.accounts.length + 1)), email, key, addedAt: Date.now() });
        const first = !pool.activeId;
        if (first) { pool.activeId = id; pool.activeLockAt = Date.now(); }
        writeOcPool(pool);
        // OC_AUTO_ROTATE_V1：新账号也要进轮换池，否则当前账号额度用完也轮不到它。
        applyOcPoolActive();
        ocSelId = id;
        ocResetForm();
        return { toast: first ? '已加入并切到这个账号' : '已加入账号池（额度用完会自动换到它）', refresh: true, patch: ocManageData() };
      },
      // OC_MANAGE_V1：点列表行 = 立刻切到这个账号（在用）并选中，下面出现 修改 / 删除 / 复制。
      ocOpenAccount: (scope, event) => {
        const id = String((event && event.value && event.value.id) || '');
        const pool = readOcPool();
        const acc = pool.accounts.find((a) => a.id === id);
        if (!acc) return { toast: '账号不存在，刷新看看' };
        ocSelId = id;
        ocEditId = '';
        ocDelArmed = '';
        ocResetForm();
        pool.activeId = id;
        pool.activeLockAt = Date.now();
        writeOcPool(pool);
        const r = applyOcPoolActive();
        if (r && r.ok === false) {
          return { toast: '切换失败：' + String(r.error || '').slice(0, 24), refresh: true, patch: ocManageData() };
        }
        return { toast: '已切到 ' + ocAccName(acc).slice(0, 20) + '，状态「在用」', refresh: true, patch: ocManageData() };
      },
      ocEditSel: () => {
        const pool = readOcPool();
        const acc = pool.accounts.find((a) => a.id === ocSelId);
        if (!acc) return { toast: '先点上面的某个邮箱' };
        if (ocEditId === acc.id) {
          ocEditId = '';
          ocResetForm();
          return { toast: '已取消修改', refresh: true, patch: ocManageData() };
        }
        ocEditId = acc.id;
        ocForm = { email: acc.email || '', key: '', label: acc.label || '' };
        return { toast: '已带入「添加」页的表单，去那边改完点「保存修改」', refresh: true, patch: ocManageData() };
      },
      ocDelAsk: () => {
        const pool = readOcPool();
        const acc = pool.accounts.find((a) => a.id === ocSelId);
        if (!acc) return { toast: '先点上面的某个邮箱' };
        const name = ocAccName(acc).slice(0, 16);
        // 两步确认：15 秒内再点一次才真删。
        if (ocDelArmed !== acc.id || Date.now() - ocDelArmedAt > 15000) {
          ocDelArmed = acc.id;
          ocDelArmedAt = Date.now();
          return { toast: '再点一次「删除」确认删 ' + name };
        }
        const wasActive = pool.activeId === acc.id;
        pool.accounts = pool.accounts.filter((a) => a.id !== acc.id);
        if (pool.state) delete pool.state[acc.id];
        if (wasActive) {
          pool.activeId = pool.accounts[0] ? pool.accounts[0].id : '';
          pool.activeLockAt = Date.now();
        }
        writeOcPool(pool);
        if (wasActive) applyOcPoolActive();
        ocSelId = '';
        ocEditId = '';
        ocDelArmed = '';
        ocResetForm();
        const tail = wasActive ? (pool.accounts.length ? '，已切到下一个' : '，池子空了') : '';
        return { toast: '已删除 ' + name + tail, refresh: true, patch: ocManageData() };
      },
      ocCopySelEmail: () => {
        const pool = readOcPool();
        const acc = pool.accounts.find((a) => a.id === ocSelId);
        if (!acc) return { toast: '先点上面的某个邮箱' };
        const email = String(acc.email || '').trim();
        if (!email) return { toast: '这个账号没记邮箱' };
        return { copy: email, toast: '已复制邮箱' };
      },
      ocCopySelKey: () => {
        const pool = readOcPool();
        const acc = pool.accounts.find((a) => a.id === ocSelId);
        if (!acc) return { toast: '先点上面的某个邮箱' };
        if (!acc.key) return { toast: '这个账号没有 key' };
        return { copy: String(acc.key), toast: '已复制 API Key' };
      },
      // ACC_FILE_V1：账号文件导入 / 导出（出口 IP 池 = WARP 账号，账号池 = 邮箱账号）。
      warpAccExport: () => ({
        pending: { label: '导出 WARP 账号', timeoutMs: 45000 },
        result: async () => {
          try {
            const r = exportWarpAccountsToFile();
            return { toast: `已导出 ${r.count} 个 WARP 账号到 Download/DSH-Go/${path.basename(r.file)}` };
          } catch (e) {
            return { toast: '导出失败：' + String((e && e.message) || e).slice(0, 40) };
          }
        },
      }),
      warpAccImport: () => ({ type: 'pickFile', action: 'warpAccImportFiles', maxFiles: 4 }),
      warpAccImportFiles: async (scope, event) => {
        const value = event && event.value;
        if (!value || value.status !== 'selected' || !Array.isArray(value.files) || !value.files.length) {
          return { toast: '没有选择文件' };
        }
        if (typeof dshGo.readPickedFile !== 'function') return { toast: '当前版本不支持读取文件' };
        let configs = [];
        let bad = 0;
        for (const file of value.files.slice(0, 4)) {
          try {
            const bytes = await dshGo.readPickedFile(file.handle);
            const parsed = parseWarpAccountBundle(Buffer.from(bytes).toString('utf8'));
            configs = configs.concat(parsed.accounts);
            bad += parsed.skipped || 0;
          } catch { bad += 1; }
        }
        if (!configs.length) return { toast: `没有可导入的 WARP 账号（无效 ${bad} 个）` };
        const r = importWarpAccountConfigs(configs);
        const skip = r.skipped + r.invalid + bad;
        return { toast: `已导入 ${r.added} 个 WARP 账号${skip ? `，跳过 ${skip}` : ''}`, refresh: true };
      },
      ocPoolExport: () => ({
        pending: { label: '导出邮箱账号', timeoutMs: 20000 },
        result: async () => {
          try {
            const r = exportOcAccountsToFile();
            return { toast: `已导出 ${r.count} 个邮箱账号到 Download/DSH-Go/${path.basename(r.file)}` };
          } catch (e) {
            return { toast: '导出失败：' + String((e && e.message) || e).slice(0, 40) };
          }
        },
      }),
      ocPoolImport: () => ({ type: 'pickFile', action: 'ocPoolImportFiles', maxFiles: 4 }),
      ocPoolImportFiles: async (scope, event) => {
        const value = event && event.value;
        if (!value || value.status !== 'selected' || !Array.isArray(value.files) || !value.files.length) {
          return { toast: '没有选择文件' };
        }
        if (typeof dshGo.readPickedFile !== 'function') return { toast: '当前版本不支持读取文件' };
        let added = 0;
        let skipped = 0;
        let bad = 0;
        for (const file of value.files.slice(0, 4)) {
          try {
            const bytes = await dshGo.readPickedFile(file.handle);
            const r = importOcAccountsFromText(Buffer.from(bytes).toString('utf8'));
            if (r.error) { bad += 1; continue; }
            added += r.added;
            skipped += r.skipped + r.invalid;
          } catch { bad += 1; }
        }
        if (!added && !skipped) return { toast: `没有可导入的邮箱账号${bad ? '（文件不是 JSON）' : ''}` };
        return { toast: `已导入 ${added} 个邮箱账号${skipped + bad ? `，跳过 ${skipped + bad}` : ''}`, refresh: true };
      },
      // RELAY_STATION_V1：中转站动作。写的只是 CLIProxyAPI 的 config.yaml，
      // 其它段（oauth / access / management）原样保留；CPA 监听文件，保存后自己热重载。
      relaySave: (scope, event) => {
        const vals = (event && event.value && event.value.values) || {};
        const provider = String(vals['data.relay.type'] || '').trim().toLowerCase() || 'gemini';
        const baseUrl = String(vals['data.relay.baseUrl'] || '').trim();
        const linesOf = (v) => String(v || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        const models = linesOf(vals['data.relay.models']).map((line) => {
          const i = line.indexOf(':');
          return i > 0
            ? { name: line.slice(0, i).trim(), alias: line.slice(i + 1).trim() }
            : { name: line, alias: '' };
        });
        const keys = linesOf(vals['data.relay.keys']).map((line) => {
          const m = line.match(/^(\S+)(?:\s+(\d{1,7}))?$/);
          return { apiKey: m ? m[1] : line, weight: m && m[2] ? Number(m[2]) : undefined };
        });
        if (!baseUrl) return { toast: '先填 Base URL（比如 https://generativelanguage.googleapis.com）' };
        if (!models.length) return { toast: '至少写一个模型' };
        if (!keys.length) return { toast: '至少写一个 API Key' };
        const r = saveRelayEntry({ provider, baseUrl, models, keys });
        if (!r.ok) return { toast: r.error };
        const synced = syncRelayProvider();
        relayModelsCache.at = 0;
        relayPingAsync();
        const pick = synced.ok
          ? (synced.models ? `；选择器 +${synced.models} 模型（已登记）` : '；选择器里的中转站已移除')
          : '；选择器同步失败：' + synced.error;
        return {
          toast: (r.action === 'updated' ? '已覆盖 ' : '已加 ') + r.provider + ' · ' + r.name + '（' + r.modelCount + ' 个模型 / ' + r.keyCount + ' 个 Key），CPA 自动重载' + pick,
          refresh: true,
        };
      },
      relayRefresh: () => {
        relayPendingDel = '';
        relayModelsCache.at = 0;
        relayPingAsync();
        return { toast: '已重新读配置，网关模型刷新中' };
      },
      relayPing: () => {
        ensureRelayGateway().then(() => {
          relayModelsCache.at = 0;
          relayPingAsync();
        }).catch(() => {});
        return { toast: '正在检查本机网关（没在跑就自动拉起）…' };
      },
      // RELAY_KEY_PAGE_V1：一键用 Android 的 Edge 打开对应 provider 的建 Key 页面。
      relayOpenKeyPage: (scope, event) => {
        const v = (event && event.value) || {};
        const wanted = String((v && (v.provider || v.value || v.id)) || 'gemini').toLowerCase();
        const pages = {
          gemini: 'https://aistudio.google.com/app/apikey',
          openai: 'https://platform.openai.com/api-keys',
          claude: 'https://console.anthropic.com/settings/keys',
        };
        const url = pages[wanted] || pages.gemini;
        try {
          const target = String(readBridgeConfigFile()[ADB_TARGET_KEY] || '').trim();
          if (/^[0-9.]+:[0-9]+$/.test(target)) {
            const r = spawnSync('adb', ['-s', target, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', url, '-p', 'com.microsoft.emmx'], { timeout: 12000, encoding: 'utf8' });
            const out = String(r.stdout || '') + String(r.stderr || '');
            if (/Starting: Intent/i.test(out)) return { toast: '已在 Edge 打开建 Key 页面' };
          }
        } catch (e) { swallow(e, 'index.js:relayOpenKeyPage'); }
        return { link: url, toast: 'adb 不可用，改用浏览器打开' };
      },
      relaySync: () => {
        const r = syncRelayProvider();
        if (!r.ok) return { toast: r.error };
        return {
          toast: r.models
            ? `已登记 ${r.models} 个模型到模型选择器（EAgent 中转站），选择器刷新后即可选`
            : '中转站没有模型，已从模型选择器移除',
          refresh: true,
        };
      },
      relayDelAsk: (scope, event) => {
        const v = event && event.value;
        const id = v && typeof v.value === 'string' ? v.value : (v && v.id) || '';
        if (!id) return { toast: '没拿到这个站点' };
        relayPendingDel = id;
        return { toast: '已选中 ' + id + '，再点下面的「确认删除」' };
      },
      relayDelConfirm: (scope, event) => {
        const v = event && event.value;
        if (v && v.confirmed === false) return {};
        if (!relayPendingDel) return { toast: '先点上面某一行的站点' };
        const r = deleteRelayEntry(relayPendingDel);
        relayPendingDel = '';
        if (!r.ok) return { toast: r.error };
        relayModelsCache.at = 0;
        relayPingAsync();
        const synced = syncRelayProvider();
        const pick = synced.ok ? '；选择器已同步' : '；选择器同步失败：' + synced.error;
        return { toast: '已删除 ' + r.provider + ' · ' + (r.name || '站点') + '，CPA 会自动重载' + pick, refresh: true };
      },
      relayTestModel: (scope, event) => {
        const v = event && event.value;
        const model = v && typeof v.value === 'string' ? v.value : (v && v.model) || '';
        if (!model) return { toast: '没拿到模型名' };
        return {
          pending: { label: '测试模型', timeoutMs: 45000 },
          result: async () => {
            const gw = readGateway();
            const boot = await ensureRelayGateway();
            if (!boot.ok) return { toast: '网关起不来：' + boot.error };
            try {
              const r = await gatewayTestModel(model, gw, { timeoutMs: 30000 });
              relayTestResults[model] = r.ok ? 'ok' : 'fail';
              return r.ok
                ? { toast: model + ' 能出字：' + (r.text || '（空回复）') }
                : { toast: model + ' 失败：' + r.error };
            } catch (e) {
              relayTestResults[model] = 'fail';
              return { toast: model + ' 失败：' + String((e && e.message) || e).slice(0, 60) };
            }
          },
        };
      },
      ocSwitch: (scope, event) => {
        const id = String((event && event.value && event.value.id) || '');
        if (!id) return { toast: '缺少账号 id' };
        const pool = readOcPool();
        const acc = pool.accounts.find((a) => a.id === id);
        if (!acc) return { toast: '账号不存在' };
        ocSelId = id;
        ocEditId = '';
        ocDelArmed = '';
        ocResetForm();
        pool.activeId = id;
        pool.activeLockAt = Date.now();
        writeOcPool(pool);
        const r = applyOcPoolActive();
        return r && r.ok
          ? { toast: '已切到 ' + ocAccName(acc).slice(0, 20) + '，状态「在用」', refresh: true, patch: ocManageData() }
          : { toast: '切换失败：' + String((r && r.error) || '未知') };
      },
      ocTest: () => ({
        pending: { label: '测试账号', timeoutMs: 60000 },
        result: async () => {
          const r = applyOcPoolActive();
          if (!r || !r.ok) return { toast: '切换失败：' + String((r && r.error) || '未知') };
          // 热载一般 1 秒内生效；留 3 秒余量再直连探一次（探测的是账号额度，不是 IP）
          await new Promise((res) => setTimeout(res, 3000));
          try {
            const site = readSites().find((x) => String(x.kind || '').toLowerCase() === 'bridge') || {};
            const model = String(site.model || '').trim() || DEFAULT_BRIDGE_MODELS[0];
            const pr = await probeProxyModel(site, null, model, { timeoutMs: 20000 });
            const pool = readOcPool();
            const id = pool.activeId || (pool.accounts[0] && pool.accounts[0].id);
            if (id) { pool.state[id] = { kind: pr.kind === 'ok' ? 'usable' : pr.kind, ms: pr.ms, resetInMs: pr.resetInMs || 0, at: Date.now() }; writeOcPool(pool); }
            const text = pr.ok ? '这个账号能出字' : (pr.kind === 'quota' ? '额度用完' : '不通');
            // refresh 在延后结果里不生效（只认 insert/copy/toast/patch），
            // 下一次 data 推送（5 秒内）自然会更新这一行。
            return { toast: text + ' · ' + pr.ms + 'ms' };
          } catch (e) {
            return { toast: '测试失败：' + String((e && e.message) || e).slice(0, 30) };
          }
        },
      }),
      // OC_PROBE_ALL_V1：一次把池子里每个账号都按自己的 key 探一遍（不是只测在用那把）。
      ocTestAll: () => {
        const pool = readOcPool();
        if (!pool.accounts.length) return { toast: '账号池是空的' };
        if (ocAutoProbeRunning) {
          return { toast: `正在测试账号 ${ocProbeProgress.done}/${ocProbeProgress.total || pool.accounts.length}…，结果会自动刷新在账号池这一行`, refresh: true };
        }
        // OC_TEST_BG_V1：不再用 pending —— App 的 pending 硬上限只有 60 秒，16 个账号
        // 串行探测要 30~70 秒（碰到慢响应更长），超时后界面就弹「没完成」，其实活还在跑。
        // 改成后台任务，进度和结果靠面板每 5 秒的 data 刷新显示。
        probeOcAccountsAll(0).catch(() => {});
        return { toast: `已开始测试 ${pool.accounts.length} 个账号（后台跑，约 1 分钟）；若本机出口 IP 被限流会自动更换移动数据 IP 后再测一次`, refresh: true };
      },
      // OC_ROTATE_SWITCH_V1：关掉「额度用完自动换下一个」，网关就只用当前这一把 key。
      ocToggleRotate: () => {
        const pool = readOcPool();
        pool.autoRotate = pool.autoRotate === false;
        writeOcPool(pool);
        const r = applyOcPoolActive();
        if (!r || !r.ok) return { toast: '切换失败：' + String((r && r.error) || '未知') };
        return { toast: pool.autoRotate ? '已开启自动轮换：额度用完换下一个（循环）' : '已关闭自动轮换：只用当前账号', refresh: true };
      },
      // WARP_WG_V2：双缓冲（active 8 + standby 4），去重按 colo/出口 IP，死了自动重抽。
      warpWgUp: () => ({
        pending: { label: '起 WARP-WG 出口', timeoutMs: 180000 },
        result: async () => {
          try {
            const r = await ensureWarpWgExits({ count: 8, standby: 4, concurrency: 3, freshRound: true });
            try { startWarpWgCycle(120000, { count: 8, standby: 4 }); } catch { /* ignore */ }
            const fail = r.failed ? `，失败 ${r.failed} 条${r.lastError ? '（' + r.lastError.slice(0, 40) + '）' : ''}` : '';
            return { toast: `WARP-WG 在用 ${r.exits.length} 条（新起 ${r.started}，复用 ${r.reused}）+ 备好 ${r.standby} 条${fail}`, refresh: true };
          } catch (e) {
            return { toast: 'WARP-WG 失败：' + String((e && e.message) || e).slice(0, 80) };
          }
        },
      }),
      warpWgDown: () => {
        const n = stopWarpWgExits();
        return { toast: `已停 ${n} 条 WARP-WG 出口`, refresh: true };
      },
      // WARP_EGRESS_V2：起/停出口、并进代理池。
      // startWarpExit 要等端口起来（最长 12 秒），所以用 pending。
      warpStart: () => ({
        // 窗口覆盖 MASQUE 预算、最终验字，以及失败后自动改走 WireGuard 的建连和验字。
        pending: { label: '起通路', timeoutMs: warpBudgetMs() + 300000 },
        result: () => startChannelFlow(),
      }),
      // 换新账号：注册一个新的 WARP 设备，关掉旧出口，起新的。
      // 出口 IP 由 Cloudflare 的 colo 决定，换账号不保证换 IP，
      // 但实测能在不同额度桶之间跳（有的能用有的 quota）。
      // 批量补货：一次注册若干个账号并逐个验证，把能用的留下来。
      // ONE_CLICK_SETUP_V1（m13078）：换一台设备、只装了插件时，点这一行就齐了。
      // 组件 → 账号 → 出口 → 验证真能出字，全程一条龙，不需要用户懂 WARP。
      // SETUP_ALL_V1：一键配置全部组件（面板新按钮）
      setupAll: () => {
        if (setupAllRunning) return { toast: '一键配置还在跑，稍等' };
        if (warpRunning) return { toast: `「${warpAction}」还在跑，稍等` };
        setupAllRunning = true;
        setupAllProgress = '开始…';
        setupAllLast = null;
        void (async () => {
          try {
            await runAllSetup();
          } catch (e) {
            setupAllLast = { at: Date.now(), ok: false, failed: ['总流程'], lines: [], short: '失败：' + String((e && e.message) || e).slice(0, 40) };
            setupAllNote('异常：' + String((e && e.message) || e).slice(0, 120));
          } finally {
            setupAllRunning = false;
            setupAllProgress = '';
          }
        })();
        return { toast: '已开始全部组件一键配置，看这一行进度', refresh: true };
      },
      // ONE_CLICK_SETUP_V1（m13078）：WARP 通道一键配置（只配通道）。
      warpSetup: () => {
        if (setupAllRunning) return { toast: '全部组件一键配置在跑，稍等（WARP 也在里面）' };
        if (warpRunning) return { toast: `「${warpAction}」还在跑，稍等` };
        warpRunning = true;
        warpAction = '一键配置';
        warpProgress = '准备组件…';
        void (async () => {
          try {
            await runWarpChannelSetup((t) => { warpProgress = t; });
          } finally {
            warpRunning = false;
            warpAction = '';
            warpProgress = '';
          }
        })();
        return { toast: '已开始 WARP 通道配置，往下看这一行的进度（约 20~60 秒）', refresh: true };
      },
      warpAutoSet: (scope, event) => {
        const vals = (event && event.value && event.value.values) || {};
        const every = Number(vals['data.auto.every']) || 0;
        const count = Number(vals['data.auto.count']) || 2;
        const rawEnabled = vals['data.auto.enabled'];
        // AUTO_SET_KEEP_V1：开关没回传时**保持原值**，不能默认 true。
        // 原来写成「undefined → true」：用户在别的输入框改了数字、开关控件没被
        // 渲染或没回传时，一保存就把「自动注册」强制打开/或把关闭冲掉——
        // 正是用户反馈的「我关了它，过一会儿又自己开了」。
        const prevAuto = readAutoReg();
        const enabled = (rawEnabled === undefined || rawEnabled === null)
          ? prevAuto.enabled !== false
          : !(rawEnabled === false || rawEnabled === 'false' || rawEnabled === 0 || rawEnabled === '0' || rawEnabled === 'off');
        writeAutoReg({
          enabled,
          everyMinutes: every,
          count,
          lastRunAt: enabled && every ? Date.now() : 0,
          lastResult: '',
        });
        // TOGGLE_FIELD_V1：同一张表单里还带着「自动分配出口 IP」的开关。
        const rawAlloc = vals['data.autoAlloc.enabled'];
        let allocTouched = false;
        let allocOn = true;
        if (rawAlloc !== undefined) {
          allocOn = !(rawAlloc === false || rawAlloc === 0 || rawAlloc === '0' || rawAlloc === 'false' || rawAlloc === 'off');
          writeAutoAlloc({ enabled: allocOn });
          allocTouched = true;
          blog(`自动分配出口 IP → ${allocOn ? '开' : '关'}`);
        }
        const allocTip = allocTouched ? `；自动分配已${allocOn ? '开' : '关'}` : '';
        if (!enabled) return { toast: `已关闭自动注册${allocTip}`, refresh: true };
        if (!every) return { toast: `已保存（间隔为关闭，不会自动跑）${allocTip}`, refresh: true };
        return { toast: `已开启：每 ${every} 分钟攒 ${count} 个能用的出口${allocTip}`, refresh: true };
      },
      // 现在补一次（不等间隔）
      warpAutoNow: () => ({
        pending: { label: '补账号', timeoutMs: 60000 },
        result: async () => {
          if (warpRunning || autoRegRunning()) return { toast: '正在补，稍等' };
          writeAutoReg({ lastRunAt: 0 });
          const r = await autoRegTick({
            probeExit: (proxy) => probeTunnelLive(proxy, { timeoutMs: 12000 }),
          });
          if (!r.ran) {
            if (r.reason === 'disabled' || r.reason === 'off') return { toast: '自动注册关着，先打开开关' };
            return { toast: '这次没跑起来' };
          }
          if (r.error) return { toast: r.error };
          // REG_ONLY_V1：补号只往账号池里加人，不再顺手开通道（开通道归「起通道」）。
          return { toast: r.msg || '补完了' };
        },
      }),
      warpStop: () => ({
        pending: { label: '关出口', timeoutMs: 40000 },
        result: async () => {
        const n = await stopAllWarpExits();
        let nWg = 0;
        try { nWg = stopWarpWgExits(); } catch { /* ignore */ }
        const cur = readBridgeProxies();
        const keep = cur.filter((p) => !/^socks5:\/\/127\.0\.0\.1:(27[5-9]\d\d|28\d\d)$/.test(p));
        if (keep.length !== cur.length) writeBridgeProxies(keep);
        // refresh 在延后结果里不生效（App 只认 insert/copy/toast/patch），靠 data 5 秒推送刷新。
        return { toast: (n + nWg) ? `已关掉 ${n + nWg} 个出口` : '没有在跑的出口' };
        },
      }),
      rowTap: (scope, event) => {
        const item = (event && event.value && event.value.item) || '';
        if (item === 'adb') {
          if (adbAvailable()) return { toast: 'ADB 已安装' };
          if (!aptAvailable()) return { toast: '本机没有 apt，请手动安装 adb' };
          if (!isRootUser()) return { toast: '需要 root 才能自动装，请手动安装 adb' };
          return {
            pending: { label: '正在安装 adb', timeoutMs: 60000 },
            result: async (signal) => {
              try {
                const r = await runChild('apt-get', ['install', '-y', 'adb'], 55000);
                if (signal.aborted) return { toast: '已取消' };
                if (r.ok) return { toast: 'adb 已装好' };
                return { toast: '安装失败：' + String(r.err || r.out || '未知').slice(0, 40) };
              } catch (e) {
                return { toast: '安装失败：' + String((e && e.message) || e).slice(0, 40) };
              }
            },
          };
        }
        if (item === 'opencode') {
          const ocBin = opencodeBinary();
          if (ocBin) {
            ensureOpencodeConfig();
            patchOpencodeSite(ocBin);
            const ocVer = opencodeVersion(ocBin);
            return { toast: 'OpenCode' + (ocVer ? ' v' + ocVer : '') + ' 已就绪' };
          }
          if (!npmAvailable()) return { toast: '本机没有 npm，无法自动安装 OpenCode' };
          if (startOpencodeInstall()) return { toast: '已开始后台安装 OpenCode，装好后本行显示版本' };
          return { toast: '正在安装中，请稍候' };
        }
        if (item === 'wifi') return { toast: '先连 WiFi 开无线调试，连上后会自动切热点 5555' };
        // cdp / bridge：走连接自愈链
        return {
          pending: { label: '正在连接', timeoutMs: 45000 },
          result: async (signal) => doConnect(signal),
        };
      },
      saveProxy: (scope, event) => {
        const values = (event && event.value && event.value.values) || {};
        // FIELD_BUDGET_V1：协议不再单独一格，地址里带 scheme 就按它，
        // 不带就交给 buildProxyEntry 用默认 socks5h。
        const schemeRaw = String(values['data.proxy.scheme'] || '').trim();
        const host = String(values['data.proxy.host'] || '').trim();
        const scheme = schemeRaw || (/^[a-z][a-z0-9+.-]*:\/\//i.test(host) ? '' : '');
        const port = values['data.proxy.port'];
        if (!host) return { toast: '请填写出口地址' };
        const hostPort = (port && !/:\d+$/.test(host)) ? `${host}:${port}` : host;
        // 地址里已经写了 socks5:// 就整串交给 buildProxyEntry，别再拼一次协议。
        const entry = buildProxyEntry(scheme, hostPort);
        if (!entry) return { toast: '协议或地址无效' };
        // MANUAL_FIRST_V1（m11389）：手动加的这条必须是池子第 1 条。
        // 以前是 push 到末尾，池子里上万条时代理等于石沉大海（面板虽然按
        // 状态重排，但同档里仍按原始顺序，实测就是看不见自己刚填的那条）。
        const exist = readBridgeProxies();
        const dup = exist.includes(entry);
        const next = [entry, ...exist.filter((p) => p !== entry)];
        writeBridgeProxies(next);
        writeRecentProxies([entry]);
        return { toast: dup ? '已在列表里，已提到第 1 条' : '已添加出口 IP（排在第 1 条）', refresh: true };
      },
      clearProxy: scope => ({
        // CLEAR_ALL_V1：清空出口池**必须连隧道和钉住一起清**。
        // 原来只 writeBridgeProxies([])，隧道进程（usque）原封不动还在跑，
        // 钉住的 pinnedProxy 也还指向一个已不在池里的端口 —— 于是用户看到
        // 「出口池显示 0 条，上面的状态还写着 N 条通道」，两个数字各说各话。
        pending: { label: '清空出口', timeoutMs: 40000 },
        result: async () => {
          const n = await stopAllWarpExits().catch(() => 0);
          writeBridgeProxies([]);
          try { writePinnedProxy(''); } catch { /* ignore */ }
          // 探活缓存里那些已不存在的出口也一并清掉，否则面板还留着旧结论。
          try {
            probeCache = {};
            writeProbeCache();
          } catch { /* ignore */ }
          return {
            toast: n ? `已清空出口池，关掉 ${n} 条通道` : '已清空出口池（桥接不走本机直连，清空后无法发送）',
          };
        },
      }),
      // BRIDGE_LOG_V1（m17628）：清空日志。
      clearBridgeLog: () => {
        clearBridgeLog();
        return { toast: '日志已清空', refresh: true };
      },
      // LOG_REFRESH_V1（m19030）：日志页加个手动刷新。面板本来 5 秒推一次，
      // 但排查问题时用户就想立刻看到刚写进去的那几行，别等。
      refreshLog: () => ({ toast: '已取最新日志', refresh: true }),
      // COPY_TEXT_V1：三处「复制」按钮。
      // dsh-go 的复制用 shorthand 写法 { copy: '...' }（见 dsh-go-plugin 技能
      // 第 156 行），不是 { type:'copy', text }。之前写错成完整 type 形式，
      // 客户端不落地剪贴板。这里改成 { copy, toast } 双键，复制成功还会弹提示。
      copyWarpText: () => {
        try { return { copy: warpPanelText().text, toast: '已复制状态' }; }
        catch { return { toast: '复制失败' }; }
      },
      copyPoolSummary: () => {
        try {
          const M = panelModel();
          return { copy: M.summary || '', toast: '已复制提示' };
        } catch { return { toast: '复制失败' }; }
      },
      copyLog: () => {
        try {
          // copy 上限 8000 字（dsh-go 限制）。200 行约 1.1 万，会超。读 120 行并截断兜底。
          let text = readBridgeLog(120).slice().reverse().join('\n') || '（空）';
          if (text.length > 7800) text = text.slice(0, 7800) + '\n…（截断）';
          return { copy: text, toast: '已复制日志' };
        } catch { return { toast: '复制失败' }; }
      },
      removeProxy: (scope, event) => {
        const v = event && event.value;
        const list = readBridgeProxies();
        // 面板按「亮的优先」重排过，序号不再对应原文位置，所以传值删。
        const target = v && typeof v.value === 'string' ? v.value : '';
        if (target) {
          const at = list.indexOf(target);
          if (at < 0) return { toast: '这条出口 IP 已经不在列表里了' };
          list.splice(at, 1);
          writeBridgeProxies(list);
          const cache = readProbeCache();
          delete cache[target];
          probeCache = cache;
          writeProbeCache();
          return { toast: '已删掉这条出口 IP', refresh: true };
        }
        const idx = Number(v && v.index);
        if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) return { toast: '这条出口 IP 已经不在列表里了' };
        list.splice(idx, 1);
        writeBridgeProxies(list);
        return { toast: '已删掉这条出口 IP', refresh: true };
      },
      importProxy: () => ({ type: 'pickFile', action: 'importProxyFiles', maxFiles: 4 }),
      importProxyFiles: async (scope, event) => {
        const value = event && event.value;
        if (!value || value.status !== 'selected' || !Array.isArray(value.files) || !value.files.length) {
          return { toast: '没有选择文件' };
        }
        if (typeof dshGo.readPickedFile !== 'function') return { toast: '当前版本不支持读取文件' };
        let incoming = [];
        let segs = [];
        let bad = 0;
        for (const file of value.files.slice(0, 4)) {
          try {
            const bytes = await dshGo.readPickedFile(file.handle);
            const parsed = parseProxySource(bytes, file.name || '');
            incoming = incoming.concat(parsed.proxies);
            // SEG64_IMPORT_V1（m18448）：文件里可能整段都是「出口 IP 的格式」
            // （IPv6 /64），那些不是能连的代理，单独登记成「已知额度桶」。
            segs = segs.concat(parsed.segments || []);
            bad += parsed.skipped || 0;
          } catch { bad += 1; }
        }
        const segAdded = noteImportedSegs(segs);
        const merged = mergeBridgeProxies(incoming);
        const segText = segAdded ? `，登记了 ${segAdded} 个 /64 段` : '';
        if (!merged.added && !segAdded) return { toast: `没有新的出口 IP（重复/无效 ${merged.dupe + bad} 个）` };
        return { toast: `已导入 ${merged.added} 个出口 IP${segText}${merged.dupe + bad ? `，跳过 ${merged.dupe + bad}` : ''}${merged.overflow ? `，超出上限 ${merged.overflow}` : ''}`, refresh: true };
      },
      importProxyPaste: (scope, event) => {
        const values = (event && event.value && event.value.values) || {};
        const text = String(values['data.proxyPaste'] || '');
        if (!text.trim()) return { toast: '先粘贴出口 IP 列表' };
        const parsed = parseProxySource(text, 'paste.txt');
        const segAdded = noteImportedSegs(parsed.segments || []);
        const merged = mergeBridgeProxies(parsed.proxies);
        const segText = segAdded ? `，登记了 ${segAdded} 个 /64 段` : '';
        if (!merged.added && !segAdded) return { toast: `没有新的出口 IP（重复/无效 ${merged.dupe + parsed.skipped} 个）` };
        return { toast: `已导入 ${merged.added} 个出口 IP${segText}${merged.dupe + parsed.skipped ? `，跳过 ${merged.dupe + parsed.skipped}` : ''}${merged.overflow ? `，超出上限 ${merged.overflow}` : ''}`, refresh: true };
      },
      // 点列表里的一行 = 钉住这个出口（再点一次取消钉住，回到自动轮换）。
      // PANEL_REFRESH_V1：强制重算面板数据并刷新一次。
      pinProxy: (scope, event) => {
        const v = event && event.value;
        const proxy = v && typeof v.value === 'string' ? v.value : '';
        if (!proxy) return { toast: '没拿到这条出口 IP' };
        if (readPinnedProxy() === proxy) {
          writePinnedProxy('');
          return { toast: '已取消，之后自动换出口', refresh: true };
        }
        writePinnedProxy(proxy);
        writePinnedProxy(proxy);
        return { toast: '已切到这条出口', refresh: true };
      },
      // 代理池不再有翻页/测试/删除按钮（m09178）：列表一次摆 50 条靠上下滑动看，
      // 探活和自动筛选全在后台按轮跑，结果通过 data 绑定每 5 秒刷进界面。
      // 探矩阵：只探已经点亮（隧道通）的出口，因为连不上的没必要测模型。
      // 每个出口 × 全部默认模型，结果落盘到 .bridge-matrix.json。
      // 只测一个出口（点列表那一行）：该出口 × 全部模型。
      // 点「模型状态」里的某一行 = 只重测这一格（这条代理 × 这一个模型）。
      // 用户要的就是「每个模型单独一个状态」，不是一次性跳过全部。
      matrixProbeCell: (scope, event) => {
        const v = event && event.value;
        const raw = v && typeof v.value === 'string' ? v.value : '';
        const nl = raw.indexOf('\n');
        if (nl <= 0) return { toast: '没拿到这一格' };
        const proxy = raw.slice(0, nl);
        const model = raw.slice(nl + 1);
        if (matrixRunning) return { toast: '正在测，稍等一下' };
        matrixRunning = 'cell';
        (async () => {
          await probeOneProxyMatrix(proxy, [model], 1);
          lastMatrixRun = { at: Date.now(), done: 1, ok: 0 };
          matrixRunning = '';
        })().catch(() => { matrixRunning = ''; });
        return { toast: `开始测 ${String(model).replace(/-free$/, '')}` };
      },
      matrixProbe: () => {
        if (exitModelProbe.running) {
          return { toast: `正在测试出口 ${exitModelProbe.done}/${exitModelProbe.total}…，结果会自动刷新在出口池`, refresh: true };
        }
        const targets = allExitProbeTargets();
        if (!targets.length) return { toast: '出口 IP 池里没有出口，先起通道或添加出口' };
        probeExitPoolAll(0).catch(() => {});
        return { toast: `已开始测试 ${targets.length} 条出口（后台跑，约 1 分钟），结果自动刷新在出口池`, refresh: true };
      },
  };
}

function registerDshGo(ctx) {
  try {
    if (typeof ctx.inject !== 'function') return;
    ctx.inject(['dshGo'], (inner) => {
      // 用属性访问（inner.dshGo），和技能示例一致：cordis 会把 this.ctx 重绑到本插件 fiber，
      // strip/on/panel 才能通过 entryOf(fiber) 正确归属到 dsh-eagent 包。
      const dshGo = inner.dshGo;
      if (!dshGo || typeof dshGo.strip !== 'function') return;

      // OPENCODE_AUTO_SETUP_V1：手机上已经装过 opencode 时，启动自动补齐全局配置和站点配置。
      try {
        const ocBin = opencodeBinary();
        if (ocBin) { ensureOpencodeConfig(); patchOpencodeSite(ocBin); }
      } catch { /* 配置失败不影响其它功能 */ }

      const HOST = 'http://127.0.0.1:3080';
      const lf = (url, opts) => loopbackFetch(url, opts, { fetcher: globalThis.fetch, attempts: 1 });

      // 状态条：轮询桥接 /status，实时显示 EAgent 连接状态（清单 strip.text 会被它覆盖）。
      dshGo.strip('eagent', (scope, emit) => {
        let alive = true;
        let busy = false;
        const tick = async () => {
          if (busy || !alive) return;
          busy = true;
          // LOCK_SAFE_V1：和面板 data 同一类问题 —— emit 抛错会让 busy 永久为 true，
          // 状态条此后不再刷新（看着像「断了」）。
          try {
            let st = null;
            try { st = await (await lf(`${BRIDGE_URL}/status`, {})).json(); } catch (_) {}
            if (!alive) return;
            const connected = !!(st && st.ok && st.cdp);
            emit({ text: connected ? 'EAgent 已连接' : 'EAgent 未连接', tone: connected ? 'good' : 'muted', icon: 'bolt' });
          } catch (e) {
            swallow(e, 'index.js:4004');
          } finally {
            busy = false;
          }
        };
        tick();
        const t = setInterval(tick, 5000);
        return () => { alive = false; clearInterval(t); };
      });

      // 悬浮字幕数据源：点「诊断」后 App 显示 overlay 并订阅此 micro 频道，这里跑一次诊断，
      // 把每步结果实时推成字幕（弹幕式滚动提醒）。
      dshGo.micro('eagent-diag-feed', {
        data: (scope, emit) => {
          let alive = true;
          const queue = [];
          let playing = false;
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          // 队列逐条播放：每条至少停留 550ms，避免多步瞬间过完被限流/看不清。
          const play = async () => {
            if (playing) return;
            playing = true;
            while (alive && queue.length) {
              const item = queue.shift();
              emit(item);
              await sleep(550);
            }
            playing = false;
          };
          const enqueue = (text, progress) => { queue.push({ text, progress }); void play(); };
          const feed = (payload) => {
            if (!alive) return;
            // 终态：明确成功/失败。
            if (payload && payload.running === false) {
              const ok = payload.tone === 'good';
              enqueue((ok ? '✅ 成功：' : '❌ 失败：') + String(payload.summary || ''), 1);
              return;
            }
            const steps = (payload && payload.steps) || [];
            const last = steps[steps.length - 1];
            if (!last || last.status === 'todo') return;
            const line = last.status === 'current'
              ? '⏳ ' + last.label
              : `${last.status === 'done' ? '✅' : '❌'} ${last.label}${last.detail ? ' ' + last.detail : ''}`;
            enqueue(line, Math.min(0.9, 0.15 + steps.length / 6));
          };
          enqueue('⏳ 开始诊断…', 0.05);
          (async () => {
            try {
              await runEagentDiagnostics(feed);
            } catch (e) {
              if (alive) enqueue('❌ 诊断出错：' + String((e && e.message) || e), 1);
            }
          })();
          return () => { alive = false; };
        },
      });

      // 面板：连接 / 断开 / 诊断 三个按钮 + 实时状态。
      // 连接自愈链：宿主补 adb 转发 → 桥接启动（经 3080 同源代理，会自动拉起被杀掉的桥接）。
      const doConnect = async (signal) => {
        try {
          await lf(`${HOST}/api/eagent/adb`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal,
          });
        } catch (_) { /* 失败不致命，/start 会再走 ensureCdpReady */ }
        if (signal.aborted) return { toast: '已取消' };
        try {
          const res = await lf(`${HOST}/dsh-eagent-ui/bridge/start`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal,
          });
          const j = await res.json();
          if (signal.aborted) return { toast: '已取消' };
          if (j && j.ok !== false) return { toast: 'EAgent 已启动' };
          return { toast: '启动失败：' + String((j && j.error) || '未知').slice(0, 40) };
        } catch (e) {
          if (signal.aborted) return { toast: '已取消' };
          return { toast: '启动失败：' + String((e && e.message) || e).slice(0, 40) };
        }
      };

      dshGo.panel('eagent-panel', {
        // 面板分四段：先看能不能连上，再管代理池，最后才是配置入口。
        // 各段平级、可单独收起；代理池相关的十来个控件不再挤在一个折叠里。
        view: eagentPanelView,
        data: (scope, emit, caps) => eagentPanelData(HOST, lf, scope, emit, caps),
        actions: eagentPanelActions({ doConnect, dshGo, lf, HOST }),
      });
    });
  } catch (e) {
    try { console.error('[eagent] registerDshGo failed:', e && e.message); } catch (e) { swallow(e, 'index.js:4070'); }
  }
}

export { ocKeyOrder, ocSyncTarget, mergeOcAccounts };
