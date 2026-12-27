import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

/**
 * MCP 桥：只做 HTTP 转发。
 * 真正的抓取/驱动逻辑全在 http-bridge.js（127.0.0.1:8788），
 * 这里不再自己连 CDP，也不再启动 exe —— 旧版直接读页面 innerText，
 * 抓到的是流式中途的残稿（工具块被截断），所以统一改走 /agent/run。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(path.resolve(__dirname, '..'), 'config.json');

const server = new McpServer({ name: 'dsh-eagent-plugin', version: '0.2.0' });
const ok = (t) => ({ content: [{ type: 'text', text: t }] });
const j = (o) => ok(JSON.stringify(o, null, 2));

function loadConfig() {
  try {
    let t = fs.readFileSync(CONFIG_PATH, 'utf8');
    if (t.charCodeAt(0) === 0xFEFF) t = t.slice(1);
    return JSON.parse(t);
  } catch {
    return {};
  }
}

function bridgeBase() {
  const env = process.env.EAGENT_BRIDGE_URL;
  if (env) return env.replace(/\/+$/, '');
  const url = loadConfig().bridgeUrl;
  return (url || 'http://127.0.0.1:8788').replace(/\/+$/, '');
}

async function call(method, p, body, timeoutMs = 30000) {
  const base = bridgeBase();
  const res = await fetch(base + p, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { ok: false, error: `非 JSON 响应（${res.status}）：${text.slice(0, 200)}` };
  }
}

/** 跑一次任务，逐行读 NDJSON，收集摘要。 */
async function runTask(message, timeoutMs, signal, agentId, siteId) {
  const base = bridgeBase();
  const res = await fetch(base + '/agent/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message, agentId, ...(siteId ? { siteId } : {}) }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`/agent/run ${res.status}: ${t.slice(0, 300)}`);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let finalText = '';
  let rounds = 0;
  const toolSteps = [];
  let lastAssistant = '';
  let completed = false;

  for (;;) {
    const { value, done } = await reader.read();
    buf += done ? dec.decode() + '\n' : dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev.type === 'assistant' && typeof ev.text === 'string') {
        lastAssistant = ev.text;
        if (ev.round) rounds = Math.max(rounds, ev.round);
      } else if (ev.type === 'tool-start') {
        toolSteps.push({ round: ev.round, tool: ev.tool, extra: ev.extra || '' });
      } else if (ev.type === 'tool-result') {
        const out = String(ev.output || ev.text || '');
        toolSteps.push({ round: ev.round, output: out.slice(0, 400), outputChars: out.length });
      } else if (ev.type === 'done') {
        if (ev.final !== true) throw new Error(ev.aborted || ev.reason === 'aborted' ? '任务已停止' : '达到轮次上限，任务尚未完成');
        completed = true;
        finalText = typeof ev.text === 'string' ? ev.text : lastAssistant;
        if (ev.rounds) rounds = ev.rounds;
      } else if (ev.type === 'error') {
        throw new Error(String(ev.error || ev.message || 'EAgent 运行失败'));
      }
    }
    if (done) break;
  }
  if (!completed) throw new Error('桥接连接已中断，未收到任务完成事件');
  return { rounds, finalText: finalText || lastAssistant, steps: toolSteps, chars: (finalText || lastAssistant).length };
}

server.tool(
  'eagent_status',
  '查看 EAgent 桥接与调试页面的状态（只读）。返回桥接端口、浏览器进程、CDP 是否连通、当前任务状态。',
  {},
  async () => {
    try {
      const [st, agent] = await Promise.all([call('GET', '/status'), call('GET', '/agent/state')]);
      return j({ ok: true, bridge: st, agent: agent.state || agent });
    } catch (e) {
      return j({ ok: false, error: `桥接未运行？${String((e && e.message) || e)}` });
    }
  },
);

server.tool(
  'eagent_send',
  '把任务交给网页端模型执行（走真实 agent loop：它会调 PowerShell、产生文件、多轮自我修正），完成后返回最终回答与工具步骤。',
  {
    message: z.string().describe('任务描述，写清目标和输出路径'),
    timeoutMs: z.number().describe('总超时毫秒，默认 600000（10 分钟）').optional(),
    agentId: z.string().describe('需要绑定的 DSH 会话 ID；多个会话同时存在时必须指定').optional(),
    siteId: z.string().describe('目标站点 id（deepseek/chatgpt/claude/gemini/doubao/tbox/opencode），必填——不指定会靠全局 activeSite，多会话并发时可能串到别的站点'),
  },
  async ({ message, timeoutMs, agentId, siteId }, extra) => {
    try {
      const r = await runTask(message, Math.max(60000, Number(timeoutMs || 600000)), extra?.signal, agentId, siteId);
      return j({
        ok: true,
        rounds: r.rounds,
        reply: r.finalText,
        replyChars: r.chars,
        steps: r.steps,
      });
    } catch (e) {
      return j({ ok: false, error: String((e && e.message) || e) });
    }
  },
);

server.tool(
  'eagent_read',
  '只读：返回网页端模型最近一次完整回复（来自桥接内存，不会截断）。',
  {},
  async () => {
    try {
      const s = await call('GET', '/agent/state');
      const text = (s.state && s.state.lastAssistant) || '';
      return j({ ok: true, running: !!(s.state && s.state.running), chars: text.length, text: text || '(空)' });
    } catch (e) {
      return j({ ok: false, error: String((e && e.message) || e) });
    }
  },
);

server.tool('eagent_stop_now', '急停当前正在跑的网页任务（不影响桥接与浏览器进程）。', {}, async () => {
  try {
    return j(await call('POST', '/agent/stop', {}));
  } catch (e) {
    return j({ ok: false, error: String((e && e.message) || e) });
  }
});

server.tool('eagent_start', '启动调试浏览器（Chrome/Edge + CDP 9222）并连上 chat.deepseek.com。', {}, async () => {
  try {
    return j(await call('POST', '/start-browser', {}, 120000));
  } catch (e) {
    return j({ ok: false, error: String((e && e.message) || e) });
  }
});

server.tool('eagent_stop', '关闭调试浏览器（桥接进程保留）。', {}, async () => {
  try {
    return j(await call('POST', '/stop', {}));
  } catch (e) {
    return j({ ok: false, error: String((e && e.message) || e) });
  }
});

server.tool('eagent_config', '读取或更新 EAgent 配置（与设置页同一份 config.json）。支持多站点：siteOp=upsert/remove/activate 管理站点集合。', {
  action: z.enum(['get', 'set']).describe('get=读取，set=更新').default('get'),
  patch: z.string().describe('set 时的 JSON 对象字符串，例如 {"maxRounds":20} 或 {"siteOp":"activate","id":"chatgpt"}').optional(),
  siteOp: z.enum(['upsert', 'remove', 'activate']).describe('站点操作：upsert=新增/更新站点，remove=删除，activate=设为当前站点').optional(),
  id: z.string().describe('siteOp=remove/activate 时的站点 id，如 chatgpt').optional(),
  site: z.string().describe('siteOp=upsert 时的站点 JSON 字符串，例如 {"id":"chatgpt","name":"ChatGPT"}').optional(),
  activeSite: z.string().describe('直接指定当前站点 id（等价 siteOp=activate）').optional(),
}, async ({ action, patch, siteOp, id, site, activeSite }) => {
  try {
    if (action === 'get') {
      const r = await call('GET', '/config');
      const cfg = r.config || {};
      const sites = Array.isArray(cfg.sites) ? cfg.sites : [];
      const act = sites.find(s => s.id === cfg.activeSite) || sites[0] || {};
      return j({
        ok: true,
        activeSite: { id: act.id || '', name: act.name || '', url: act.url || '' },
        sites: sites.map(s => ({ id: s.id || '', name: s.name || '', url: s.url || '' })),
        config: cfg,
      });
    }
    let obj = {};
    try {
      obj = patch ? JSON.parse(patch) : {};
    } catch (e) {
      return j({ ok: false, error: 'patch 不是合法 JSON：' + String((e && e.message) || e) });
    }
    if (siteOp) obj.siteOp = siteOp;
    if (id) obj.id = id;
    if (activeSite) obj.activeSite = activeSite;
    if (site) {
      try {
        obj.site = JSON.parse(site);
      } catch (e) {
        return j({ ok: false, error: 'site 不是合法 JSON：' + String((e && e.message) || e) });
      }
    }
    const r = await call('POST', '/config', obj);
    if (r && r.ok === false) return j({ ok: false, error: r.error || '更新失败', config: r.config });
    return j({ ok: true, config: r.config });
  } catch (e) {
    return j({ ok: false, error: String((e && e.message) || e) });
  }
});

server.tool('eagent_sync_input', '把文本写进网页输入框（不发送），或读回输入框当前内容。', {
  direction: z.enum(['write', 'read']).describe('write=写入，read=读取').default('read'),
  text: z.string().describe('direction=write 时的文本').optional(),
}, async ({ direction, text }) => {
  try {
    return j(await call('POST', '/sync-input', { direction, text }));
  } catch (e) {
    return j({ ok: false, error: String((e && e.message) || e) });
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
