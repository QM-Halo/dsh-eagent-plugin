import { WebSocket } from 'ws';
import { setTimeout as delay } from 'node:timers/promises';
import { loopbackFetch } from './loopback-fetch.js';

import { swallow } from './swallow.js';
export async function httpJson(url, timeoutMs = 15000, retryOptions = {}) {
  const response = await loopbackFetch(url, { signal: AbortSignal.timeout(timeoutMs) }, { attempts: 6, delayMs: 400, ...retryOptions });
  if (response.status !== 200) { await response.body?.cancel(); throw new Error(`CDP HTTP ${response.status}`); }
  try { return await response.json(); }
  catch (error) { if (error instanceof SyntaxError) throw new Error('CDP 返回了非 JSON 响应'); throw error; }
}

export async function listTargets(port) {
  const targets = await httpJson(`http://127.0.0.1:${port}/json/list`);
  return Array.isArray(targets) ? targets : [];
}

export async function pickLivePageInfo(targets, keyword = '', inputSelector = '', replySelector = '') {
  const pages = targets.filter((target) => target.type === 'page' && target.webSocketDebuggerUrl
    && (!keyword || String(target.url || '').toLowerCase().includes(keyword.toLowerCase())));
  const results = [];
  let cursor = 0;
  const probe = async () => {
    while (cursor < pages.length) {
      const page = pages[cursor++];
      const session = new CdpSession(page.webSocketDebuggerUrl, { timeoutMs: 2500 });
      try {
        await session.connect();
        const state = await session.evaluate(`(() => {
          const inputSel = ${JSON.stringify(inputSelector || 'textarea,[contenteditable="true"]')};
          const replySel = ${JSON.stringify(replySelector || '[class*="assistant"],[data-message-author-role="assistant"],[data-testid*="receive"],model-response')};
          return {
            vis: document.visibilityState,
            focus: document.hasFocus(),
            msgs: document.querySelectorAll(replySel).length,
            ta: !!document.querySelector(inputSel),
            conv: location.pathname.includes('/chat/s/') || location.pathname.includes('/chat/'),
          };
        })()`);
        const score = (state.focus ? 100 : 0) + (state.vis === 'visible' ? 30 : 0)
          + (state.msgs ? 25 : 0) + (state.ta ? 10 : 0) + (state.conv ? 15 : 0);
        results.push({ page, probe: state, score });
      } catch (e) { swallow(e, 'lib/cdp-bridge.js:43'); } finally { session.close(); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, pages.length) }, probe));
  return results.sort((left, right) => right.score - left.score)[0] || null;
}

export async function activatePage(port, targetId, { focus = false } = {}) {
  // 默认不抢占焦点（跑任务时网页留在后台）；显式 focus 时把标签页切到前台
  if (!focus || !targetId) return true;
  try {
    await httpJson(`http://127.0.0.1:${port}/json/activate/${encodeURIComponent(targetId)}`);
    return true;
  } catch {
    return false;
  }
}

export class CdpSession {
  constructor(wsUrl, { timeoutMs = 10000, connectAttempts = 6, retryDelayMs = 400, connectBudgetMs = 15000, onEvent = null, socketFactory = (address, options) => new WebSocket(address, options) } = {}) {
    this.wsUrl = wsUrl;
    this.timeoutMs = timeoutMs;
    this.ws = null;
    this.id = 0;
    this.pending = new Map();
    this.connectAttempts = connectAttempts;
    this.retryDelayMs = retryDelayMs;
    this.socketFactory = socketFactory;
    this.connectBudgetMs = connectBudgetMs;
    this.onEvent = onEvent;
  }

  failPending(error) {
    for (const call of this.pending.values()) { clearTimeout(call.timer); call.reject(error); }
    this.pending.clear();
  }

  async connect() {
    const deadline = Date.now() + this.connectBudgetMs;
    for (let attempt = 0; attempt < this.connectAttempts; attempt++) {
      try {
        await this.connectOnce(Math.min(this.timeoutMs, Math.max(1, deadline - Date.now())));
        // 竞态兜底：同一 CDP target 只允许一个调试会话，open 事件之后若立刻被 Edge 关闭
        // （旧任务还持有该页连接），connectOnce 的 promise 已在 open 时 resolve，close 的
        // reject 对已 resolve 的 promise 无效 —— connectOnce 会「假成功」返回但 ws 已 CLOSED。
        // 这里校验 readyState，把假成功变成可重试的 CDP_DISCONNECTED，而不是让后续 send
        // 撞出一个误导性的「CDP 尚未连接」。
        if (this.ws?.readyState !== WebSocket.OPEN) throw Object.assign(new Error('CDP 连接被抢占或已断开'), { code: 'CDP_DISCONNECTED' });
        return this;
      }
      catch (error) {
        this.close();
        if (attempt + 1 >= this.connectAttempts || Date.now() + this.retryDelayMs * (attempt + 1) >= deadline || !['EACCES', 'ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT', 'CDP_DISCONNECTED'].includes(error?.code)) throw error;
        await delay(this.retryDelayMs * (attempt + 1));
      }
    }
  }

  async connectOnce(timeoutMs = this.timeoutMs) {
    await new Promise((resolve, reject) => {
      const socket = this.ws = this.socketFactory(this.wsUrl, { handshakeTimeout: timeoutMs });
      const timer = setTimeout(() => { reject(Object.assign(new Error('CDP 连接超时'), { code: 'ETIMEDOUT' })); socket.terminate(); }, timeoutMs);
      socket.once('open', () => {
        clearTimeout(timer);
        // 竞态兜底：Edge 对同一 target 的第二个调试连接「即开即断」，open 和 close 会在同一
        // 事件循环批次里先后触发。若在 open 回调里立刻 resolve，close 的 reject 落在已
        // resolve 的 promise 上失效，connect 假成功返回但 ws 已 CLOSED，后续 send 撞
        // 「CDP 尚未连接」。这里延迟一拍再 resolve，让同批的 close 有机会先 reject。
        setImmediate(() => {
          if (socket.readyState !== WebSocket.OPEN) {
            reject(Object.assign(new Error('CDP 连接已断开'), { code: 'CDP_DISCONNECTED' }));
          } else {
            resolve();
          }
        });
      });
      socket.on('error', (error) => { clearTimeout(timer); if (this.ws === socket) this.failPending(error); reject(error); });
      socket.on('close', () => {
        clearTimeout(timer);
        const error = Object.assign(new Error('CDP 连接已断开'), { code: 'CDP_DISCONNECTED' });
        if (this.ws === socket) this.failPending(error);
        reject(error);
      });
      socket.on('message', (data) => {
        let message;
        try { message = JSON.parse(data.toString()); } catch { return; }
        if (message.id === undefined) {
          // CDP 事件（无 id）：Page.javascriptDialogOpening/Closed 等，转发给上层处理
          if (typeof this.onEvent === 'function') { try { this.onEvent(message, this); } catch (e) { swallow(e, 'lib/cdp-bridge.js:131'); } }
          return;
        }
        const call = this.pending.get(message.id);
        if (!call) return;
        this.pending.delete(message.id);
        clearTimeout(call.timer);
        if (message.error) call.reject(new Error(message.error.message || 'CDP 调用失败'));
        else call.resolve(message.result);
      });
    });
    return this;
  }

  // timeoutMs 允许逐调用覆盖：读页面状态的表达式比开标签页重得多，
  // 后台标签被节流时 10 秒（默认）根本不够，统一超时会变成整轮「CDP Runtime.evaluate 超时」。
  send(method, params = {}, timeoutMs = this.timeoutMs) {
    if (this.ws?.readyState !== WebSocket.OPEN) return Promise.reject(Object.assign(new Error('CDP 尚未连接'), { code: 'CDP_DISCONNECTED' }));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(Object.assign(new Error(`CDP ${method} 超时`), { code: 'CDP_COMMAND_TIMEOUT' })); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }), (error) => {
        if (!error) return;
        clearTimeout(timer); this.pending.delete(id); reject(error);
      });
    });
  }

  async evaluate(expression, timeoutMs = this.timeoutMs) {
    const response = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }, timeoutMs);
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text || '页面脚本异常');
    return response.result?.value;
  }

  async evaluateRead(expression, { onReconnect, shouldAbort = () => false, timeoutMs } = {}) {
    // 读状态一律给足时间（默认 20 秒）：这一路表达式要遍历整棵消息树。
    const readTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : Math.max(this.timeoutMs, 20000);
    for (let attempt = 0; attempt < 2; attempt++) {
      if (shouldAbort()) throw Object.assign(new Error('已急停'), { code: 'ABORTED' });
      try { return await this.evaluate(expression, readTimeout); }
      catch (error) {
        if (attempt || !['CDP_DISCONNECTED', 'CDP_COMMAND_TIMEOUT', 'EACCES', 'ECONNRESET', 'EPIPE'].includes(error?.code || error?.cause?.code)) throw error;
        if (shouldAbort()) throw Object.assign(new Error('已急停'), { code: 'ABORTED' });
        this.close();
        await this.connect();
        if (shouldAbort()) throw Object.assign(new Error('已急停'), { code: 'ABORTED' });
        try { await onReconnect?.(); } catch (reconnectError) { /* 重连后恢复失败：交给下一轮 attempt 再 evaluate 一次，别把「CDP 尚未连接」当业务错误冒泡 */ }
      }
    }
  }

  close() {
    this.failPending(new Error('CDP 会话已关闭'));
    const socket = this.ws;
    this.ws = null;
    if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate();
  }
}
