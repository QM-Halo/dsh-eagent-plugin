window.__ModuleLoader__.load({
  id: 'dsh-eagent',
  factory(require) {
    const React = require('react');
    const { createPortal } = require('react-dom');
    const h = React.createElement;
    const { useState, useEffect, useRef, useCallback } = React;

    /** 桥接服务直连地址（http-bridge.js 监听在 8788）；启动后从 config.bridgeUrl 覆盖，开源移植时用户可在设置里填远程地址。 */
    let BRIDGE_DIRECT = 'http://127.0.0.1:8788';
    /** 同源反向代理（由 index.js 的 webServer 路由转发到 8788），绕开 CSP/PNA。 */
    const BRIDGE_PROXY = '/dsh-eagent-ui/bridge';
    /** 当前实际使用的基址：探测到同源代理就切换过去，否则保持直连。 */
    let BRIDGE = BRIDGE_DIRECT;
    let bridgeProbed = false;
    async function resolveBridge() {
      if (bridgeProbed) return;
      try {
        // 先通过同源代理读 config，拿用户填的 bridgeUrl 覆盖直连地址（开源移植：桥接可能不在本机）
        const cfg = await fetch(BRIDGE_PROXY + '/config', { method: 'GET' }).then(r => r.json()).catch(() => null);
        if (cfg && typeof cfg.bridgeUrl === 'string' && cfg.bridgeUrl.trim()) {
          BRIDGE_DIRECT = cfg.bridgeUrl.trim().replace(/\/+$/, '');
        }
      } catch (_) {}
      try {
        const r = await fetch(BRIDGE_PROXY + '/status', { method: 'GET' });
        const t = await r.text();
        const j = JSON.parse(t);
        if (j && (j.ok === true || String(j.error || '').startsWith('bridge proxy failed:'))) {
          BRIDGE = BRIDGE_PROXY;
          bridgeProbed = true;
        } else {
          BRIDGE = BRIDGE_DIRECT;
          bridgeProbed = true;
        }
      } catch (_) {
        // 同源代理还没挂（DSH 未重启）→ 继续直连 BRIDGE_DIRECT（已按 config.bridgeUrl 更新）
        BRIDGE = BRIDGE_DIRECT;
      }
    }
    /** 本插件拥有的字典命名空间。 */
    const NS = 'eagent';
    let sessionContext = null;

    function selectedAgentId(ctx) {
      try {
        const snapshot = ctx?.sessions?.list?.getSnapshot?.();
        const selected = ctx?.uiWorkspace?.selection?.getSnapshot?.()?.sessionId;
        if (selected) return snapshot?.byId?.[selected] ? selected : '';
        const visible = Object.values(snapshot?.byId || {}).filter(row => row && (row.retainedBy?.mainView || 0) > 0);
        return visible.length === 1 ? visible[0].id : '';
      } catch { return ''; }
    }

    function contextView(context) {
      if (!context) return { percent: null, continuity: '∞ 接续', detail: '上下文状态暂不可用' };
      const chars = Math.max(0, Number(context.chars || 0) + Number(context.pendingChars || 0));
      if (context.conversationFlow === 'original-eagent-v1') return {
        percent: null,
        continuity: '原版连续对话',
        detail: `本页累计传输 ${chars.toLocaleString('en-US')} 字符；当前消息完整发送，上下文上限以网页为准`,
      };
      const limit = Math.max(1, Number(context.charLimit) || 90000);
      const percent = Math.min(100, Math.round(chars / limit * 100));
      return {
        percent,
        continuity: '∞ 接续',
        detail: `本页估算用量 ${chars.toLocaleString('en-US')} / ${limit.toLocaleString('en-US')} 字符；换页后重新计数`,
      };
    }

    function rotationNotice(seen, agentId, context) {
      const previous = seen.get(agentId);
      const rotation = context?.lastRotation;
      const current = rotation?.id || '';
      const initialized = seen.has(agentId);
      seen.set(agentId, current);
      if (!initialized || !current || current === previous) return null;
      return '已创建新会话，关键上下文已接续。' + (rotation.oldPageClosed ? '旧标签页已关闭。' : '旧标签页暂保留。');
    }

    const observedRotations = new Map();

    function mountContextMeter(document) {
      const dock = document.querySelector('[data-composer-dock]');
      if (!dock || dock.querySelector('[data-eagent-context-mount]')) return null;
      const element = document.createElement('span');
      element.dataset.eagentContextMount = 'true';
      let original;
      let display = '';
      const sync = () => {
        const button = Array.from(dock.querySelectorAll('button')).find(candidate => !candidate.closest('[data-eagent-context-mount]') && /上下文|context/i.test(candidate.getAttribute('aria-label') || '') && candidate.querySelector('circle'));
        const next = button?.parentElement;
        if (next === original) return;
        if (original) original.style.display = display;
        original = next;
        display = original?.style.display || '';
        if (original) {
          element.className = original.className;
          original.before(element);
          original.style.display = 'none';
        }
      };
      dock.appendChild(element);
      sync();
      return { element, sync, dispose: () => { element.remove(); if (original) original.style.display = display; } };
    }

    function EAgentContext() {
      const status = useStatus();
      const [snapshot, setSnapshot] = useState(null);
      const [notice, setNotice] = useState(null);
      const [position, setPosition] = useState(null);
      const [unavailable, setUnavailable] = useState('请选择聊天会话');
      const [webModel, setWebModel] = useState(false);
      const [mount, setMount] = useState(null);
      const selected = useRef('');
      useEffect(() => {
        let alive = true;
        let pending = false;
        const tick = async () => {
          const agentId = selectedAgentId(sessionContext);
          const model = sessionContext?.sessions?.binding?.(agentId)?.session?.projections?.faceOf?.('modelSelection')?.getSnapshot?.();
          const provider = (model?.next ?? model?.lastUsed)?.provider;
          if (provider) setWebModel(provider === 'eagent');
          if (selected.current !== agentId) {
            selected.current = agentId;
            setSnapshot(null);
            setNotice(null);
            setPosition(null);
            if (!provider) setWebModel(false);
          }
          if (!agentId) { setUnavailable('请选择聊天会话'); return; }
          if (!status.reachable) { setSnapshot(null); setUnavailable('桥接未连接'); if (!provider) setWebModel(false); return; }
          if (pending) return;
          pending = true;
          try {
            const response = await api('/agent/context?agentId=' + encodeURIComponent(agentId));
            if (!alive || selectedAgentId(sessionContext) !== agentId) return;
            if (!response.ok || response.data.agentId !== agentId) {
              setSnapshot(null);
              setUnavailable('上下文状态暂不可用');
              return;
            }
            const next = response.data.context;
            if (!provider) setWebModel(Boolean(next?.hasPage));
            setSnapshot(next);
            const message = rotationNotice(observedRotations, agentId, next);
            if (message) setNotice({ id: next.lastRotation.id, message });
          } finally { pending = false; }
        };
        tick();
        const timer = setInterval(tick, 1500);
        return () => { alive = false; clearInterval(timer); };
      }, [status.reachable]);
      useEffect(() => {
        if (!webModel) { setMount(null); setPosition(null); return undefined; }
        let mounted;
        const attach = () => {
          if (mounted?.element.isConnected) { mounted.sync(); return; }
          mounted?.dispose();
          mounted = mountContextMeter(document);
          setMount(mounted?.element || null);
        };
        attach();
        const timer = setInterval(attach, 1000);
        return () => { clearInterval(timer); mounted?.dispose(); };
      }, [webModel]);
      useEffect(() => {
        if (!notice) return undefined;
        const timer = setTimeout(() => setNotice(null), 9000);
        return () => clearTimeout(timer);
      }, [notice]);
      const view = contextView(snapshot);
      const originalFlow = snapshot?.conversationFlow === 'original-eagent-v1';
      const color = view.percent >= 90 ? '#d97706' : view.percent >= 70 ? '#b38b28' : '#4d7cba';
      const phases = { summarizing: '正在整理关键摘要…', opening: '正在创建新会话…', handoff: '正在接续上下文…', sending: '正在发送 / 等待回复', error: '上轮未完成，可查看聊天中的错误', idle: originalFlow ? '原版消息流程已就绪' : '自动接续已开启' };
      const contextExplanation = originalFlow ? '当前输入与原生工具结果完整发送；后续消息沿同一网页追加。累计字符数不是实际 token 用量，达到网站自身上限时需开始新对话。' : '接续次数不设上限；单页仍有容量限制。用量按当前网页收发字符估算，换页后重置。交接摘要有长度上限，DSH 历史另行整理为检查点；不会因此扩大官网容量，也不保证保留全部细节。';
      const title = snapshot ? view.detail + '\n' + contextExplanation : unavailable;
      if (!webModel || !mount) return null;
      return createPortal(h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 12, minWidth: 0, color: 'var(--dsw-alias-label-tertiary, #777)', fontSize: 11 } },
        h('span', { title: '本轮可见回复字符数 ÷ 从发送到当前的耗时（包含等待）。当前网页桥接未提供真实 token 速度。', style: { display: 'inline-flex', alignItems: 'center', gap: 5, whiteSpace: 'nowrap' } },
          h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.2, 'aria-hidden': true }, h('path', { d: 'M3 12a6 6 0 1 1 10 0M8 8l3-3' }), h('circle', { cx: 8, cy: 8, r: 1 })),
          snapshot?.responseCharsPerSecond == null ? '— 字/s' : snapshot.responseCharsPerSecond + ' 字/s'),
        h('span', { title: '当前网页桥接未提供缓存命中数据；— 表示未知，不是 0%。', style: { display: 'inline-flex', alignItems: 'center', gap: 5, whiteSpace: 'nowrap' } },
          h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.2, 'aria-hidden': true }, h('ellipse', { cx: 8, cy: 3, rx: 5, ry: 2 }), h('path', { d: 'M3 3v9c0 3 10 3 10 0V3M3 7c0 3 10 3 10 0' })),
          '缓存命中 —'),
        h('button', {
          type: 'button', title, 'aria-label': '网页上下文用量', 'aria-expanded': Boolean(position),
          style: { display: 'inline-flex', alignItems: 'center', gap: 5, padding: '3px 0', border: 0, background: 'transparent', color: 'var(--dsw-alias-label-tertiary, #777)', cursor: 'pointer', fontSize: 11, whiteSpace: 'nowrap' },
          onClick: event => {
            const rect = event.currentTarget.getBoundingClientRect();
            setPosition(position ? null : { left: Math.max(8, Math.min(rect.right - 300, window.innerWidth - 308)), bottom: window.innerHeight - rect.top + 8 });
          },
        },
        h('svg', { viewBox: '0 0 14 14', width: 14, height: 14, role: 'progressbar', 'aria-label': '网页上下文估算用量', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': view.percent ?? undefined },
          h('circle', { cx: 7, cy: 7, r: 5.5, fill: 'none', stroke: 'currentColor', opacity: .2, strokeWidth: 2 }),
          h('circle', { cx: 7, cy: 7, r: 5.5, fill: 'none', stroke: color, strokeWidth: 2, strokeDasharray: `${34.56 * (view.percent || 0) / 100} 34.56`, transform: 'rotate(-90 7 7)' })),
        view.continuity, ' · 本页 ', view.percent === null ? '—' : view.percent + '%'),
        position ? h('div', { role: 'region', 'aria-label': '网页上下文详情', style: { position: 'fixed', ...position, zIndex: 90, width: 300, maxWidth: 'calc(100vw - 16px)', boxSizing: 'border-box', padding: 14, borderRadius: 12, border: '1px solid var(--dsh-border, #ccc)', background: 'Canvas', color: 'CanvasText', boxShadow: '0 8px 28px #0002', fontSize: 12, lineHeight: 1.7 } },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } }, h('strong', null, '网页上下文'), h('button', { type: 'button', style: ui.btn, 'aria-label': '关闭上下文详情', onClick: () => setPosition(null) }, '×')),
          h('div', { style: { marginTop: 8 } }, snapshot ? view.detail : unavailable),
          snapshot ? h('div', { style: { color, marginTop: 6 } }, phases[snapshot.phase] || phases.idle) : null,
          h('div', { style: { opacity: .65, marginTop: 8 } }, contextExplanation),
          snapshot?.lastRotation ? h('div', { style: { marginTop: 8 } }, '最近接续：', new Date(snapshot.lastRotation.at).toLocaleTimeString(), snapshot.lastRotation.oldPageClosed ? ' · 旧标签页已关闭' : ' · 旧标签页暂保留') : null,
        ) : null,
        notice ? h('div', { role: 'status', 'aria-live': 'polite', style: { position: 'fixed', right: 20, bottom: 130, zIndex: 100, maxWidth: 'min(360px, calc(100vw - 40px))', padding: '12px 16px', borderRadius: 12, background: 'Canvas', color: 'CanvasText', border: '1px solid #4d7cba66', boxShadow: '0 8px 28px #0002', fontSize: 13 } }, notice.message, h('button', { type: 'button', style: { ...ui.btn, marginLeft: 8 }, 'aria-label': '关闭接续通知', onClick: () => setNotice(null) }, '×')) : null,
      ), mount);
    }

    // ---------------------------------------------------------------------
    // 统一请求：绝不裸调 res.json()，任何非 JSON 都降级成可读中文错误
    // ---------------------------------------------------------------------
    async function api(path, opts) {
      const o = opts || {};
      const init = { method: o.method || 'GET', headers: {} };
      if (o.body !== undefined) {
        init.headers['content-type'] = 'application/json';
        init.body = JSON.stringify(o.body);
      }
      let res;
      await resolveBridge();
      try {
        res = await fetch(BRIDGE + path, init);
      } catch (e) {
        return {
          ok: false,
          error:
            '连不上桥接服务 8788（' +
            ((e && e.message) || String(e)) +
            '）。请确认 node http-bridge.js 正在运行。',
        };
      }
      let text = '';
      try {
        text = await res.text();
      } catch (e) {
        return { ok: false, error: '读取响应失败：' + String(e) };
      }
      let data;
      try {
        data = JSON.parse(text);
      } catch (_) {
        // 同源代理没挂（DSH 未重启加载新 index.js）时会拿到 405/404 空响应，自动退回直连并重试一次
        if (BRIDGE !== BRIDGE_DIRECT) { BRIDGE = BRIDGE_DIRECT; bridgeProbed = true; return api(path, opts); }
        const head = String(text || '').replace(/\s+/g, ' ').slice(0, 140);
        return {
          ok: false,
          error: '桥接返回了非 JSON（HTTP ' + res.status + '）：' + (head || '空响应'),
        };
      }
      if (!res.ok || (data && data.ok === false)) {
        return {
          ok: false,
          error: (data && data.error) || 'HTTP ' + res.status,
          data: data,
        };
      }
      return { ok: true, data: data };
    }

    // ---------------------------------------------------------------------
    // 共享草稿：输入框（聊天区）+ 设置页输入前端共用同一份值
    // ---------------------------------------------------------------------
    const draftStore = {
      value: '',
      fromComposer: '',
      listeners: new Set(),
      get() {
        return this.value;
      },
      set(v) {
        if (v === this.value) return;
        this.value = v;
        this.listeners.forEach((f) => {
          try {
            f(v);
          } catch (_) {}
        });
      },
      sub(f) {
        this.listeners.add(f);
        return () => this.listeners.delete(f);
      },
    };

    function useDraft() {
      const [v, setV] = useState(draftStore.get());
      useEffect(() => {
        const off = draftStore.sub(setV);
        setV(draftStore.get());
        return off;
      }, []);
      return [v, (next) => draftStore.set(next)];
    }

    // ---------------------------------------------------------------------
    // 桥接状态：全局共享 + 引用计数轮询
    // ---------------------------------------------------------------------
    const statusStore = {
      value: {
        reachable: false,
        eagent: false,
        error: '',
        loading: true,
      },
      listeners: new Set(),
      set(v) {
        this.value = v;
        this.listeners.forEach((f) => {
          try {
            f(v);
          } catch (_) {}
        });
      },
      sub(f) {
        this.listeners.add(f);
        return () => this.listeners.delete(f);
      },
    };

    let statusTimer = null;
    let statusRefs = 0;

    async function refreshStatus() {
      const r = await api('/status');
      if (r.ok) {
        statusStore.set({
          reachable: true,
          eagent: !!r.data.cdp,
          error: r.data.error || '',
          loading: false,
        });
      } else {
        statusStore.set({
          reachable: false,
          eagent: false,
          error: r.error || '',
          loading: false,
        });
      }
    }

    function useStatus() {
      const [v, setV] = useState(statusStore.value);
      useEffect(() => {
        const off = statusStore.sub(setV);
        setV(statusStore.value);
        statusRefs += 1;
        if (statusTimer === null) {
          refreshStatus();
          statusTimer = setInterval(refreshStatus, 2500);
        }
        return () => {
          off();
          statusRefs -= 1;
          if (statusRefs <= 0 && statusTimer !== null) {
            clearInterval(statusTimer);
            statusTimer = null;
          }
        };
      }, []);
      return v;
    }

    /**
     * 模型选择器数据：网页站点 + opencode 终端统一列出，同时带回多对话状态。
     * 与 /models、/agent/sessions 对应，5 秒轮询一次。
     */
    function useModelPicker() {
      const [data, setData] = useState({ models: [], activeSite: '', sessions: [] });
      useEffect(() => {
        let alive = true;
        let busy = false;
        const tick = async () => {
          if (busy) return;
          busy = true;
          try {
            const [m, s] = await Promise.all([api('/models'), api('/agent/sessions')]);
            if (!alive) return;
            setData((prev) => ({
              models: m.ok && m.data
                ? (m.data.models || []).filter((x) => x && x.enabled !== false && x.visibleInSelector !== false)
                : prev.models,
              activeSite: m.ok && m.data ? (m.data.activeSite || '') : prev.activeSite,
              sessions: s.ok && s.data ? (s.data.sessions || []) : prev.sessions,
            }));
          } finally {
            busy = false;
          }
        };
        tick();
        const id = setInterval(tick, 5000);
        return () => {
          alive = false;
          clearInterval(id);
        };
      }, []);
      return data;
    }

    /** 站点/CLI 风格的短标签，用于下拉与列表。 */
    function modelLabel(m) {
      const icon = m.kind === 'cli' ? '⌨ ' : '🌐 ';
      const tail = m.kind === 'cli' && m.model ? ' · ' + String(m.model).split('/').pop() : '';
      return icon + (m.name || m.id) + tail;
    }

    // ---------------------------------------------------------------------
    // 轻量样式
    // ---------------------------------------------------------------------
    const ui = {
      btn: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        height: 30,
        padding: '0 10px',
        borderRadius: 8,
        border: '1px solid var(--dsh-border, rgba(128,128,128,.35))',
        background: 'var(--dsh-surface, transparent)',
        color: 'inherit',
        fontSize: 12,
        lineHeight: '28px',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      btnPrimary: {
        display: 'inline-flex',
        alignItems: 'center',
        height: 30,
        padding: '0 12px',
        borderRadius: 8,
        border: '1px solid transparent',
        background: '#4d6bfe',
        color: '#fff',
        fontSize: 12,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      dot: (on) => ({
        width: 7,
        height: 7,
        borderRadius: '50%',
        background: on ? '#22c55e' : '#9ca3af',
        flex: '0 0 auto',
      }),
      err: { color: '#ef4444', fontSize: 12 },
      ok: { color: '#22c55e', fontSize: 12 },
      panel: {
        marginTop: 8,
        border: '1px solid var(--dsh-border, rgba(128,128,128,.3))',
        borderRadius: 10,
        padding: 10,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      },
      input: {
        width: '100%',
        boxSizing: 'border-box',
        minHeight: 64,
        resize: 'vertical',
        padding: '8px 10px',
        borderRadius: 8,
        border: '1px solid var(--dsh-border, rgba(128,128,128,.3))',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        fontSize: 13,
        outline: 'none',
      },
      text: {
        width: '100%',
        boxSizing: 'border-box',
        height: 32,
        padding: '0 10px',
        borderRadius: 8,
        border: '1px solid var(--dsh-border, rgba(128,128,128,.3))',
        background: 'transparent',
        color: 'inherit',
        fontSize: 13,
        outline: 'none',
      },
      reply: {
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        maxHeight: 220,
        overflow: 'auto',
        fontSize: 13,
        lineHeight: 1.55,
        padding: '8px 10px',
        borderRadius: 8,
        background: 'rgba(128,128,128,.08)',
      },
      row: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      label: { fontSize: 12, opacity: 0.65, marginBottom: 4, display: 'block' },
      tab: (active) => ({
        padding: '6px 12px',
        borderRadius: 8,
        border: '1px solid ' + (active ? 'transparent' : 'var(--dsh-border, rgba(128,128,128,.3))'),
        background: active ? 'rgba(77,107,254,.14)' : 'transparent',
        color: active ? '#4d6bfe' : 'inherit',
        fontSize: 12,
        cursor: 'pointer',
      }),
    };

    // ---------------------------------------------------------------------
    // 聊天输入区右侧：连接 / 退出桥接 / 发送
    // ---------------------------------------------------------------------
    function EAgentBar() {
      const status = useStatus();
      const [draft, setDraft] = useDraft();
      const [reply, setReply] = useState('');
      const [busy, setBusy] = useState(false);
      const [msg, setMsg] = useState('');
      const [open, setOpen] = useState(false);
      // 面板贴在被挂载的输入区上方浮起来（而不是塞进输入行里把布局撑宽）
      const [pos, setPos] = useState(null);
      const connected = status.reachable && status.eagent;
      const { models, activeSite } = useModelPicker();

      // 面板宽度跟随 DSH 输入区，浮在它上方，永不撑破布局
      useEffect(() => {
        if (!open) return undefined;
        const measure = () => {
          const seat = document.querySelector('[data-composer-seat]');
          const r = seat && seat.getBoundingClientRect ? seat.getBoundingClientRect() : null;
          if (!r || !r.width) {
            setPos({ left: 16, bottom: 120, width: Math.min(520, window.innerWidth - 32) });
            return;
          }
          const width = Math.max(320, Math.min(r.width - 16, 760));
          setPos({
            left: Math.max(8, Math.round(r.left + (r.width - width) / 2)),
            bottom: Math.max(8, Math.round(window.innerHeight - r.top + 8)),
            width: Math.round(width),
          });
        };
        measure();
        window.addEventListener('resize', measure);
        return () => window.removeEventListener('resize', measure);
      }, [open]);

      // 连接后把 DSH 输入框的内容镜像到共享草稿，方便设置页看到
      useEffect(() => {
        if (!connected) return undefined;
        const tick = () => {
          const el =
            document.querySelector('[data-composer-seat] [contenteditable="true"]') ||
            document.querySelector('[data-lexical-editor="true"]') ||
            document.querySelector('[data-composer-seat] textarea');
          if (!el) return;
          const text = (el.innerText || el.value || '').trim();
          if (text && text !== draftStore.fromComposer) {
            draftStore.fromComposer = text;
            draftStore.set(text);
          }
        };
        const id = setInterval(tick, 1200);
        return () => clearInterval(id);
      }, [connected]);

      // 连接后轮询 EAgent 网页上的最新回复
      useEffect(() => {
        if (!connected) return undefined;
        let alive = true;
        const tick = async () => {
          const r = await api('/read');
          if (!alive) return;
          if (r.ok && r.data && typeof r.data.reply === 'string' && r.data.reply.trim()) {
            setReply(r.data.reply);
          }
        };
        const id = setInterval(tick, 3000);
        return () => {
          alive = false;
          clearInterval(id);
        };
      }, [connected]);

      // 点 DSH 自带的模型选择器时，自动启用 EAgent（不用先手工点「连接」）；15 秒内不重复触发。
      useEffect(() => {
        if (typeof document === 'undefined') return undefined;
        let last = 0;
        const isModelSelector = (target) => {
          try {
            const el = target && target.closest ? target.closest('button,[role="button"],[role="combobox"]') : null;
            if (!el) return false;
            const hay = [
              el.getAttribute && el.getAttribute('aria-label'),
              el.getAttribute && el.getAttribute('data-testid'),
              el.getAttribute && el.getAttribute('title'),
              el.textContent,
            ].filter(Boolean).join(' ').slice(0, 120);
            return /模型|model/i.test(hay);
          } catch (_) {
            return false;
          }
        };
        const onDown = (event) => {
          if (!isModelSelector(event.target)) return;
          const now = Date.now();
          if (now - last < 15000) return;
          last = now;
          api('/eagent/enable', { method: 'POST', body: {} }).then((r) => {
            if (r.ok) refreshStatus();
          });
        };
        document.addEventListener('pointerdown', onDown, true);
        return () => document.removeEventListener('pointerdown', onDown, true);
      }, []);

      const modelPicker = models.length
        ? h('select', {
            style: Object.assign({}, ui.input, {
              width: 'auto', minWidth: 0, maxWidth: 200, flex: '0 1 auto',
              padding: '4px 8px', fontSize: 12, textOverflow: 'ellipsis',
            }),
            value: activeSite,
            title: 'EAgent 使用的模型（网页站点 / opencode 终端）',
            disabled: busy,
            onChange: (e) => onPickModel(e.target.value),
          }, models.map((m) => h('option', { key: m.id, value: m.id }, modelLabel(m))))
        : null;

      const onPickModel = useCallback(async (id) => {
        if (!id) return;
        setBusy(true);
        setMsg('正在切换到 ' + id + '…');
        const r = await api('/eagent/enable', { method: 'POST', body: { id } });
        setBusy(false);
        if (r.ok) {
          const site = (r.data && r.data.site) || {};
          setMsg('已启用：' + (site.name || id) + (String(site.kind) === 'cli' ? '（opencode 终端）' : ''));
          refreshStatus();
        } else {
          setMsg('切换失败：' + r.error);
        }
      }, []);

      const onConnect = useCallback(async () => {
        setBusy(true);
        setMsg('正在启动 EAgent 与网页…');
        const r = await api('/start', { method: 'POST', body: {} });
        setBusy(false);
        if (!r.ok) {
          setMsg('连接失败：' + r.error);
          return;
        }
        setMsg(r.data.eagent ? '已连接' : '已启动调试浏览器，正在等页面就绪');
        setOpen(true);
        refreshStatus();
      }, []);

      const onDisconnect = useCallback(async () => {
        setBusy(true);
        const r = await api('/stop', { method: 'POST', body: {} });
        setBusy(false);
        setMsg(r.ok ? '已退出桥接' : '退出失败：' + r.error);
        refreshStatus();
      }, []);

      const onSend = useCallback(async () => {
        const text = String(draft || '').trim();
        if (!text) return;
        setBusy(true);
        setMsg('发送中…');
        const r = await api('/send', { method: 'POST', body: { message: text } });
        setBusy(false);
        if (!r.ok) {
          setMsg('发送失败：' + r.error);
          return;
        }
        setMsg('已发送');
        if (r.data && typeof r.data.reply === 'string') setReply(r.data.reply);
      }, [draft]);

      if (!open) {
        // 收起态只留一个当前模型的短标签：完整下拉放到展开面板里。
        // 原来把 <select> 直接塞进输入框那一行，站点名一长就把整行撑出容器（实测会顶到边框外）。
        const currentLabel = (() => {
          const hit = models.find((m) => m && m.id === activeSite);
          if (!hit) return '';
          return String(hit.name || hit.id || '');
        })();
        return h(
          'span',
          {
            style: {
              display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'nowrap',
              minWidth: 0, maxWidth: '100%', overflow: 'hidden', verticalAlign: 'middle',
            },
          },
          connected && currentLabel
            ? h(
                'button',
                {
                  type: 'button',
                  style: Object.assign({}, ui.btn, {
                    maxWidth: 128, minWidth: 0, overflow: 'hidden',
                    textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12,
                  }),
                  title: 'EAgent 当前模型：' + currentLabel + '（点开面板可切换）',
                  onClick: () => setOpen(true),
                  disabled: busy,
                },
                '🌐 ' + currentLabel,
              )
            : null,
          h(
            'button',
            {
              type: 'button',
              style: Object.assign({}, ui.btn, { whiteSpace: 'nowrap' }),
              title: connected
                ? '展开 EAgent 面板'
                : status.reachable
                  ? '启动 EAgent 程序与 DeepSeek 网页'
                  : '桥接服务未就绪',
              onClick: () => (connected ? setOpen(true) : onConnect()),
              disabled: busy,
            },
            h('span', { style: ui.dot(connected) }),
            busy ? '连接中…' : connected ? '已连接' : '连接 EAgent',
          ),
        );
      }

      return h(
        'div',
        {
          style: {
            position: 'fixed',
            left: pos ? pos.left : 16,
            bottom: pos ? pos.bottom : 120,
            width: pos ? pos.width : 520,
            zIndex: 70,
            boxSizing: 'border-box',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            padding: 10,
            borderRadius: 12,
            border: '1px solid var(--dsh-border, rgba(128,128,128,.35))',
            background: 'Canvas',
            color: 'CanvasText',
            boxShadow: '0 12px 40px rgba(0,0,0,.28)',
          },
        },
        h(
          'div',
          { style: ui.row },
          h('span', { style: ui.dot(connected) }),
          h(
            'span',
            { style: { fontSize: 12, opacity: 0.75 } },
            connected ? 'EAgent 已连接' : 'EAgent 未连接',
          ),
          h(
            'button',
            { type: 'button', style: ui.btn, onClick: onConnect, disabled: busy },
            connected ? '重新连接' : '连接 EAgent',
          ),
          h(
            'button',
            { type: 'button', style: ui.btn, onClick: onDisconnect, disabled: busy || !status.reachable },
            '退出桥接',
          ),
          h(
            'button',
            {
              type: 'button',
              style: ui.btn,
              onClick: () => setOpen(false),
              title: '收起面板',
            },
            '收起',
          ),
          msg
            ? h('span', { style: /失败|未就绪|没找到/.test(msg) ? ui.err : ui.ok }, msg)
            : null,
          reply
            ? h(
                'button',
                { type: 'button', style: ui.btn, onClick: () => setReply(''), title: '清除回复' },
                '清空回复',
              )
            : null,
        ),
        h(
          'div',
          { style: ui.row },
          modelPicker,
          h('span', { style: { fontSize: 11, opacity: 0.55 } }, '切换模型不会打断当前对话'),
        ),
        h('textarea', {
          style: { ...ui.input, maxHeight: 240 },
          placeholder: '发给 EAgent 的消息（与设置页输入前端同步）',
          value: draft,
          onChange: (e) => setDraft(e.target.value),
          onKeyDown: (e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              onSend();
            }
          },
        }),
        h(
          'div',
          { style: ui.row },
          h(
            'button',
            {
              type: 'button',
              style: ui.btnPrimary,
              onClick: onSend,
              disabled: busy || !draft.trim(),
            },
            busy ? '请稍候…' : '发送',
          ),
          h(
            'button',
            {
              type: 'button',
              style: ui.btn,
              onClick: async () => {
                const r = await api('/sync-input', {
                  method: 'POST',
                  body: { direction: 'write', text: draft },
                });
                setMsg(r.ok ? '已同步到 EAgent 输入框' : '同步失败：' + r.error);
              },
              disabled: !connected,
            },
            '同步到 EAgent',
          ),
          h(
            'button',
            {
              type: 'button',
              style: ui.btn,
              onClick: async () => {
                const r = await api('/sync-input');
                if (r.ok) setDraft(r.data.text || '');
                else setMsg('读取失败：' + r.error);
              },
              disabled: !connected,
            },
            '从 EAgent 取回',
          ),
          h('span', { style: { fontSize: 11, opacity: 0.55 } }, 'Ctrl+Enter 发送'),
        ),
        reply ? h('div', { style: ui.reply }, reply) : null,
      );
    }

    // ---------------------------------------------------------------------
    // 设置页：EAgent（设定 / 延迟发送 / log / 其他）
    // ---------------------------------------------------------------------
    const TABS = [
      { id: 'console', label: '控制台' },
      { id: 'ocpool', label: '账号池' },
      { id: 'relay', label: '中转站' },
      { id: 'basic', label: '设定' },
      { id: 'models', label: '模型选择器' },
      { id: 'exits', label: '备用出口 ip' },
      { id: 'agent', label: '任务台' },
      { id: 'log', label: 'log' },
      { id: 'other', label: '运行参数' },
    ];

    const FIELD_GROUPS = {
      basic: [
        { key: 'deepseekUrl', label: '网页地址（默认 DeepSeek，也可填豆包 / ChatGPT / Claude 等站点，一般无需改）', type: 'text' },
        { key: 'cdpPort', label: 'CDP 调试端口（留空自动用 9222，一般无需改；跨 WSL/Windows 或端口被占时才改）', type: 'number' },
        { key: 'pageKeyword', label: '目标页面关键字（URL 包含即匹配）', type: 'text' },
        { key: 'inputSelector', label: '输入框选择器（留空自动识别）', type: 'text' },
        { key: 'replySelector', label: '回复选择器（留空自动识别）', type: 'text' },
      ],
      other: [
        { key: 'psTimeoutMs', label: '单条命令超时（毫秒，默认 180000）', type: 'number' },
        { key: 'attachKeepFiles', label: '附件保留个数（同一对话内超过就清掉旧文件，默认 5）', type: 'number' },
        { key: 'attachLongChars', label: '超长转附件阈值（字符数，默认 8000）', type: 'number' },
        { key: 'translateSkipChars', label: '超过多少字符就不翻译（默认 2000，超过则按原文发）', type: 'number' },
        { key: 'sendButtonWaitMs', label: '等发送按钮可用的时长（毫秒，默认 35000，挂 VPN 建议再大）', type: 'number' },
        { key: 'keepBrowserBackground', label: '网页保持在后台（不抢窗口，默认开；填 false 则每次都切前台）', type: 'text' },
        { key: 'maxPages', label: '网页标签上限（超过就关旧页/报错，默认 10）', type: 'number' },
        { key: 'protocolFailuresLimit', label: '工具格式打回上限（连续格式错几次才放弃本轮，默认 3）', type: 'number' },
        { key: 'noReplyGraceMs', label: '没回复气泡判定时长（毫秒，网页收了消息但这么久还没冒回复气泡就判死，默认 60000）', type: 'number' },
        { key: 'confirmGraceMs', label: '发送后确认「网页已接收」的宽限时长（毫秒，默认 45000=45秒；网页思考慢或网络慢时调大，避免误判「没接收」换页重发）', type: 'number' },
        { key: 'distillIntervalMinutes', label: '定时蒸馏间隔（分钟，默认 10；模型会定期把前面的对话压成进度摘要，减少上下文堆积）', type: 'number' },
        { key: 'bridgeUrl', label: '桥接地址（默认 127.0.0.1:8788 自动，本机使用无需填；换机器或局域网访问才填实际 IP）', type: 'text' },
        { key: 'bridgeHost', label: '桥接监听地址（默认 127.0.0.1 仅本机自动，无需改；0.0.0.0 才允许局域网访问）', type: 'text' },
        { key: 'saveDir', label: '文件保存目录（网页模型生成的文件保存到这里；留空自动用系统下载目录）', type: 'text' },
        { key: 'autoSyncTools', label: '自动同步 DSH 宿主工具（下载插件工具增加时自动同步，默认开；填 false 关闭）', type: 'text' },
        { key: 'autoDismissDialogs', label: '自动取消网页弹窗（alert/confirm 卡住脚本时自动取消让它继续，默认开；填 false 则等用户手动关）', type: 'text' },
        { key: 'browser', label: '浏览器（edge / chrome，留空自动检测系统已装的）', type: 'text' },
        { key: 'browserPath', label: '浏览器可执行文件路径（留空自动找系统标准位置；非标准安装才填）', type: 'text' },
        { key: 'userDataDir', label: '浏览器用户数据目录（留空自动生成临时目录）', type: 'text' },
        { key: 'skillDir', label: '技能目录（桥接启动时自动创建，留空用默认）', type: 'text' },
        { key: 'workdir', label: '工作目录（网页模型运行命令的起始目录，留空用 DSH 工作区）', type: 'text' },
      ],
    };

    const SITE_PRESETS_UI = [
      { id: 'deepseek', label: 'DeepSeek', url: 'https://chat.deepseek.com' },
      { id: 'doubao', label: '豆包', url: 'https://www.doubao.com/chat/' },
      { id: 'chatgpt', label: 'ChatGPT', url: 'https://chatgpt.com' },
      { id: 'claude', label: 'Claude', url: 'https://claude.ai' },
      { id: 'gemini', label: 'Gemini', url: 'https://gemini.google.com/app' },
      { id: 'tbox', label: '百宝箱', url: 'https://b.tbox.cn/aiCoding' },
      { id: 'custom', label: '自定义网页', url: '' },
    ];
    const SITE_FIELDS = ['name','url','pageKeyword','inputSelector','sendVia','sendButtonSelector','replySelector','messageSelector','userMessageSelector','generatingSelector','generatingDoneClass'];
    const SITE_FIELD_LABELS = {
      name: '适配器名称', url: '网页地址', pageKeyword: '页面关键字', inputSelector: '输入框选择器',
      sendVia: '发送方式（enter / button）', sendButtonSelector: '发送按钮选择器', replySelector: '回复选择器',
      messageSelector: '消息容器选择器', userMessageSelector: '用户消息选择器', generatingSelector: '生成中选择器',
      generatingDoneClass: '生成结束类名',
    };

    // ---------------------------------------------------------------------
    // 设置页：模型选择器（网页站点 + opencode 终端统一管理）
    // ---------------------------------------------------------------------
    function EAgentConsole(props) {
      const onMsg = (props && props.onMsg) || (() => {});
      const [panel, setPanel] = useState(null);
      const [busy, setBusy] = useState('');
      const [proxyHost, setProxyHost] = useState('');
      const [proxyPort, setProxyPort] = useState('');
      const [proxyPaste, setProxyPaste] = useState('');
      const [auto, setAuto] = useState({ enabled: true, every: '0', count: '2' });
      const [autoTick, setAutoTick] = useState(null);
      const warpFileRef = useRef(null);

      // WEB_PANEL_API_V1：面板 API 挂在宿主 webServer（/api/eagent/panel），
      // 不走 /dsh-eagent-ui/bridge 同源代理（那是转发到 8789 桥接的）。
      // 浏览器端同源访问会自动带 host cookie，通过 401 route guard。
      async function hostApi(path, opts) {
        const o = opts || {};
        const init = { method: o.method || 'GET', headers: {} };
        if (o.body !== undefined) {
          init.headers['content-type'] = 'application/json';
          init.body = JSON.stringify(o.body);
        }
        let res;
        try {
          res = await fetch(path, init);
        } catch (e) {
          return { ok: false, error: '连不上宿主：' + ((e && e.message) || String(e)) };
        }
        let text = '';
        try { text = await res.text(); } catch (e) { return { ok: false, error: '读取响应失败：' + String(e) }; }
        let data;
        try { data = JSON.parse(text); } catch (_) { return { ok: false, error: '宿主返回非 JSON（HTTP ' + res.status + '）' }; }
        if (!res.ok || (data && data.ok === false)) {
          return { ok: false, error: (data && data.error) || 'HTTP ' + res.status, data: data };
        }
        return { ok: true, data: data };
      }

      const load = useCallback(async () => {
        const r = await hostApi('/api/eagent/panel');
        if (r.ok && r.data) {
          setPanel(r.data);
          if (r.data.auto) setAuto(r.data.auto);
        }
      }, []);

      useEffect(() => { load(); const t = setInterval(load, 5000); return () => clearInterval(t); }, [load]);
      useEffect(() => { if (panel) setAutoTick(panel); }, [panel]);

      const copyText = async (text) => {
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(String(text));
            return true;
          }
        } catch (_) { /* fallback below */ }
        try {
          const ta = document.createElement('textarea');
          ta.value = String(text);
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          const ok = document.execCommand('copy');
          document.body.removeChild(ta);
          return ok;
        } catch (_) { return false; }
      };

      const act = async (action, arg) => {
        setBusy(action);
        const r = await hostApi('/api/eagent/panel/action', { method: 'POST', body: { action: action, arg: arg || {} } });
        setBusy('');
        if (!r.ok) {
          onMsg('操作失败：' + (r.error || '未知错误'));
          return null;
        }
        const d = r.data || {};
        if (d.copy) await copyText(d.copy);
        if (d.key) await copyText(d.key);
        if (d.url) { try { window.open(d.url, '_blank', 'noopener,noreferrer'); } catch (_) { /* ignore */ } }
        if (d.text && d.filename) {
          try {
            const blob = new Blob([d.text], { type: 'application/json' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = d.filename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(() => URL.revokeObjectURL(a.href), 4000);
          } catch (_) { /* ignore */ }
        }
        onMsg(d.toast || '完成');
        load();
        return d;
      };

      const onWarpAccFiles = async (e) => {
        const files = Array.from((e && e.target && e.target.files) || []).slice(0, 8);
        if (e && e.target) e.target.value = '';
        if (!files.length) return;
        const texts = [];
        for (const f of files) {
          try { texts.push(await f.text()); } catch (_) { /* skip bad file */ }
        }
        setBusy('warpAccImportText');
        const r = await hostApi('/api/eagent/panel/action', { method: 'POST', body: { action: 'warpAccImportText', arg: { texts } } });
        setBusy('');
        if (r.ok) { onMsg((r.data && r.data.toast) || '已导入'); load(); }
        else onMsg('导入失败：' + (r.error || '未知错误'));
      };

      const toneColor = (tone) => tone === 'good' ? '#22c55e' : tone === 'bad' ? '#ef4444' : tone === 'warn' ? '#f59e0b' : '#9ca3af';

      const conn = (panel && panel.connection) || { connected: false };
      const p = (panel && panel.panel) || {};
      const sa = (panel && panel.setupAll) || { running: false, title: '一键配置（全部组件）', trailing: '装齐依赖并启动', tone: 'info' };
      const proxyItems = (p.proxyItems && p.proxyItems.slice(0, 50)) || [];
      const backup = (panel && panel.backup) || { items: [], summary: '', tone: 'muted' };
      const backupItems = (backup.items || []).slice(0, 30);
      const modelRows = (p.modelRows || []).slice(0, 12);

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10 } },

        // —— 连接状态 ——
        h('div', { style: ui.panel },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
            h('span', { style: ui.dot(!!conn.connected) }),
            h('span', { style: { fontSize: 13, fontWeight: 600 } }, p.status || '加载中…'),
          ),
          h('div', { style: ui.row },
            h('button', { type: 'button', style: ui.btnPrimary, disabled: !!busy, onClick: () => act('connect') }, busy === 'connect' ? '连接中…' : '连接'),
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('disconnect') }, busy === 'disconnect' ? '断开中…' : '断开'),
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('diagnose') }, '诊断'),
          ),
        ),

        // —— WARP 出口 IP 池 ——
        h('div', { style: ui.panel },
          h('div', { style: { fontSize: 13, fontWeight: 600 } }, '出口 IP 池'),
          h('div', { style: { fontSize: 12, color: toneColor(p.warpTone), lineHeight: 1.5 } }, p.warpText || '—'),
          h('div', { style: { fontSize: 12, opacity: 0.7, lineHeight: 1.5 } }, '本机直连：' + (p.directText || '未测')),
          h('div', { style: { fontSize: 12, opacity: 0.7, lineHeight: 1.5 } }, '自动注册：' + (p.autoRegText || '—')),
          h('div', { style: ui.row },
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('warpSetup') }, busy === 'warpSetup' ? '一键配置中…' : '一键配置'),
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('warpStart') }, '起通道'),
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('warpStop') }, '关通道'),
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('warpAutoNow') }, '现在补账号'),
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('checkDirect') }, '直连自检'),
          ),
          h('div', { style: { fontSize: 12, color: toneColor(sa.tone), lineHeight: 1.5 } }, sa.title + '：' + sa.trailing),
          h('div', { style: ui.row },
            h('button', { type: 'button', style: ui.btn, disabled: !!busy || !!sa.running, onClick: () => act('setupAll') }, sa.running ? '一键配置（全部组件）中…' : '一键配置（全部组件）'),
          ),
          h('div', { style: { fontSize: 11, opacity: 0.6 } }, '运行中出口：' + (panel && panel.exits ? panel.exits.running : 0) + ' 条'),
        ),

        // —— 自动注册设置 ——
        h('div', { style: ui.panel },
          h('div', { style: { fontSize: 13, fontWeight: 600 } }, '自动注册'),
          h('div', { style: ui.row },
            h('label', { style: { fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 6 } },
              h('input', {
                type: 'checkbox',
                checked: auto.enabled !== false,
                onChange: (e) => setAuto((prev) => Object.assign({}, prev, { enabled: e.target.checked })),
              }),
              '开启自动注册'),
            h('select', {
              style: Object.assign({}, ui.text, { width: 130 }),
              value: String(auto.every || '0'),
              onChange: (e) => setAuto((prev) => Object.assign({}, prev, { every: e.target.value })),
            },
              h('option', { value: '0' }, '间隔：关闭'),
              h('option', { value: '15' }, '每 15 分钟'),
              h('option', { value: '30' }, '每 30 分钟'),
              h('option', { value: '60' }, '每 1 小时'),
              h('option', { value: '180' }, '每 3 小时'),
            ),
            h('select', {
              style: Object.assign({}, ui.text, { width: 120 }),
              value: String(auto.count || '2'),
              onChange: (e) => setAuto((prev) => Object.assign({}, prev, { count: e.target.value })),
            },
              [1, 2, 3, 5, 8].map((n) => h('option', { key: n, value: String(n) }, `${n} 个账号`)),
            ),
            h('button', { type: 'button', style: ui.btn, onClick: () => act('warpAutoSet', { enabled: auto.enabled, every: auto.every, count: auto.count }) }, '保存'),
          ),
        ),

        // —— 出口池列表 ——
        h('div', { style: ui.panel },
          h('div', { style: { fontSize: 13, fontWeight: 600 } }, '出口池（' + (p.pageText || '') + '）'),
          h('div', { style: { fontSize: 12, color: toneColor(p.poolTone), marginBottom: 6 } }, p.poolSummary || '还没配出口'),
          proxyItems.length
            ? h('div', { style: { maxHeight: 260, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 4 } },
                proxyItems.map((item) => h(
                  'div',
                  { key: String(item.value || item.title || Math.random()), style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, padding: '4px 8px', borderRadius: 6, background: 'rgba(128,128,128,.06)' } },
                  h('span', { style: { flex: 1, wordBreak: 'break-all', color: toneColor(item.tone) } }, item.title || item.value || ''),
                  item.subtitle ? h('span', { style: { fontSize: 11, opacity: 0.6 } }, item.subtitle) : null,
                  item.value
                    ? h('button', { type: 'button', style: ui.btn, onClick: () => act('pinProxy', { proxy: item.value }) }, '选用')
                    : null,
                  item.value
                    ? h('button', { type: 'button', style: ui.btn, onClick: () => act('removeProxy', { proxy: item.value }) }, '删')
                    : null,
                )),
              )
            : h('div', { style: { fontSize: 12, opacity: 0.6 } }, '（空）'),
        ),

        // —— 添加/导入出口 ——
        h('div', { style: ui.panel },
          h('div', { style: { fontSize: 13, fontWeight: 600 } }, '添加出口 IP'),
          h('div', { style: ui.row },
            h('input', { style: Object.assign({}, ui.text, { flex: 1 }), placeholder: 'IP:端口，或 socks5://1.2.3.4:1080', value: proxyHost, onChange: (e) => setProxyHost(e.target.value) }),
            h('input', { style: Object.assign({}, ui.text, { width: 90 }), placeholder: '端口', value: proxyPort, onChange: (e) => setProxyPort(e.target.value) }),
            h('button', { type: 'button', style: ui.btn, onClick: () => act('saveProxy', { host: proxyHost, port: Number(proxyPort) || 0 }) }, '添加一个'),
          ),
          h('div', { style: Object.assign({}, ui.row, { marginTop: 6 }) },
            h('textarea', { style: Object.assign({}, ui.input, { minHeight: 64 }), placeholder: '粘贴出口 IP 列表（每行一个）', value: proxyPaste, onChange: (e) => setProxyPaste(e.target.value) }),
          ),
          h('div', { style: ui.row },
            h('button', { type: 'button', style: ui.btn, onClick: () => act('importProxyPaste', { text: proxyPaste }) }, '从文本导入'),
            h('button', { type: 'button', style: ui.btn, onClick: () => act('clearProxy') }, '清空全部出口'),
          ),
        ),

        // —— 备用出口 ip（BACKUP_EXITS_WEB_V1）——
        h('div', { style: ui.panel },
          h('div', { style: { fontSize: 13, fontWeight: 600 } }, '备用出口 ip（直连 / 服务器 / 静态 socks）'),
          h('div', { style: { fontSize: 12, color: toneColor(backup.tone), lineHeight: 1.5 } }, backup.summary || '—'),
          h('div', { style: ui.row },
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('probeBackup') }, busy === 'probeBackup' ? '探测中…' : '探测全部'),
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('copyBackup') }, '复制清单'),
          ),
          backupItems.length
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 200, overflow: 'auto' } },
                backupItems.map((it) => h(
                  'div',
                  {
                    key: it.id || it.title,
                    style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, padding: '4px 8px', borderRadius: 6, background: 'rgba(128,128,128,.06)', cursor: 'pointer' },
                    onClick: () => { if (!busy && it.id) act('probeOne', { id: it.id }); },
                  },
                  h('span', { style: { flex: 1, wordBreak: 'break-all', color: toneColor(it.tone) } }, it.title || ''),
                  h('span', { style: { fontSize: 11, opacity: 0.65, wordBreak: 'break-all' } }, it.subtitle || ''),
                  h('span', { style: { fontSize: 11, fontWeight: 600, color: toneColor(it.tone) } }, it.trailing || ''),
                )))
            : h('div', { style: { fontSize: 12, opacity: 0.6 } }, '（没有备用出口）'),
        ),

        // —— WARP-WG + WARP 账号迁移 ——
        h('div', { style: ui.panel },
          h('div', { style: { fontSize: 13, fontWeight: 600 } }, 'WARP-WG 与 WARP 账号'),
          h('div', { style: ui.row },
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('warpWgUp') }, busy === 'warpWgUp' ? '起 WARP-WG 中…' : '起 WARP-WG 出口'),
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('warpWgDown') }, '停 WARP-WG 出口'),
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('warpAccExport') }, '导出 WARP 账号'),
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => warpFileRef.current && warpFileRef.current.click() }, '导入 WARP 账号'),
            h('input', {
              ref: warpFileRef,
              type: 'file',
              accept: '.json,application/json',
              multiple: true,
              style: { display: 'none' },
              onChange: onWarpAccFiles,
            }),
          ),
          h('div', { style: { fontSize: 11, opacity: 0.6 } }, 'WARP-WG 起出口约 1~3 分钟；导出文件会同时下载并另存 .warp/exports/。'),
        ),

        // —— 模型状态矩阵 ——
        h('div', { style: ui.panel },
          h('div', { style: { fontSize: 13, fontWeight: 600 } }, '模型状态' + (p.matrixProgress ? '（' + p.matrixProgress + '）' : '')),
          h('div', { style: ui.row },
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('matrixProbe') }, '探矩阵（当前出口 × 模型）'),
          ),
          modelRows.length
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 220, overflow: 'auto' } },
                modelRows.map((m) => h(
                  'div',
                  {
                    key: m.title || Math.random(),
                    style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, padding: '4px 8px', borderRadius: 6, background: 'rgba(128,128,128,.06)', cursor: 'pointer' },
                    onClick: () => {
                      const proxy = (p.proxyItems || []).find((x) => x.value && x.tone === 'good')?.value || '';
                      if (!busy && proxy) act('matrixProbeCell', { proxy, model: m.title });
                    },
                  },
                  h('span', { style: { flex: 1, wordBreak: 'break-all', color: toneColor(m.tone) } }, m.title || ''),
                  h('span', { style: { fontSize: 11, opacity: 0.65 } }, m.subtitle || ''),
                  h('span', { style: { fontSize: 11, opacity: 0.7 } }, m.trailing || ''),
                )))
            : h('div', { style: { fontSize: 12, opacity: 0.6 } }, '（先配上可用的出口 IP，才会出现模型状态）'),
        ),

        // —— 日志 ——
        h('div', { style: ui.panel },
          h('div', { style: { fontSize: 13, fontWeight: 600 } }, '日志（最新在上）'),
          h('div', { style: ui.row },
            h('button', { type: 'button', style: ui.btn, onClick: () => act('refreshLog') }, '刷新'),
            h('button', { type: 'button', style: ui.btn, onClick: () => act('copyLog') }, '复制日志'),
            h('button', { type: 'button', style: ui.btn, onClick: () => act('clearBridgeLog') }, '清空日志'),
            h('button', { type: 'button', style: ui.btn, onClick: () => act('copyWarpText') }, '复制状态'),
          ),
          h('pre', {
            style: {
              margin: 0, maxHeight: 220, overflow: 'auto', fontSize: 11, lineHeight: 1.5,
              padding: 8, borderRadius: 6, background: 'rgba(128,128,128,.08)',
              whiteSpace: 'pre-wrap', wordBreak: 'break-word',
            },
          }, (panel && panel.log) || '（暂无日志）'),
        ),
      );
    }

    // ---------------------------------------------------------------------
    // 账号池（OC_POOL_WEB_V1）：移植移动端 dshGo 面板的 eagent 账号池功能
    // 数据与动作全部走宿主同源 /api/eagent/panel[/action]，不依赖 dshGo。
    // ---------------------------------------------------------------------
    async function eagentHostApi(path, opts) {
      const o = opts || {};
      const init = { method: o.method || 'GET', headers: {} };
      if (o.body !== undefined) {
        init.headers['content-type'] = 'application/json';
        init.body = JSON.stringify(o.body);
      }
      let res;
      try {
        res = await fetch(path, init);
      } catch (e) {
        return { ok: false, error: '连不上宿主：' + ((e && e.message) || String(e)) };
      }
      let text = '';
      try { text = await res.text(); } catch (e) { return { ok: false, error: '读取响应失败：' + String(e) }; }
      let data;
      try { data = JSON.parse(text); } catch (_) { return { ok: false, error: '宿主返回非 JSON（HTTP ' + res.status + '）' }; }
      if (!res.ok || (data && data.ok === false)) {
        return { ok: false, error: (data && data.error) || 'HTTP ' + res.status, data: data };
      }
      return { ok: true, data: data };
    }

    function EAgentAccountPool(props) {
      const onMsg = (props && props.onMsg) || (() => {});
      const [oc, setOc] = useState(null);
      const [busy, setBusy] = useState('');
      const [form, setForm] = useState({ email: '', key: '', label: '' });
      const [oauth, setOauth] = useState(null);
      const fileRef = useRef(null);

      const load = useCallback(async () => {
        const r = await eagentHostApi('/api/eagent/panel');
        if (r.ok && r.data && r.data.oc) setOc(r.data.oc);
      }, []);

      useEffect(() => {
        load();
        const t = setInterval(load, 5000);
        return () => clearInterval(t);
      }, [load]);

      const copyText = async (text) => {
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(String(text));
            return true;
          }
        } catch (_) { /* fallback below */ }
        try {
          const ta = document.createElement('textarea');
          ta.value = String(text);
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          const ok = document.execCommand('copy');
          document.body.removeChild(ta);
          return ok;
        } catch (_) { return false; }
      };

      const act = async (action, arg) => {
        setBusy(action);
        const r = await eagentHostApi('/api/eagent/panel/action', {
          method: 'POST',
          body: { action: action, arg: arg || {} },
        });
        setBusy('');
        if (!r.ok) {
          onMsg('操作失败：' + (r.error || '未知错误'));
          return null;
        }
        const d = r.data || {};
        if (d.copy) await copyText(d.copy);
        if (d.key) {
          const ok = await copyText(d.key);
          if (!ok) onMsg('复制失败：浏览器不允许写剪贴板');
        }
        if (d.url) {
          try { window.open(d.url, '_blank', 'noopener,noreferrer'); } catch (_) { /* ignore */ }
        }
        if (d.text && d.filename) {
          try {
            const blob = new Blob([d.text], { type: 'application/json' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = d.filename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(() => URL.revokeObjectURL(a.href), 4000);
          } catch (_) { /* ignore */ }
        }
        if (action === 'ocGoLogin' && d.url) setOauth({ url: d.url, code: d.code || '' });
        if (action === 'ocEditSel' && d.edit) setForm(d.edit);
        if (action === 'ocAdd' && d.toast && (d.toast.includes('已加入') || d.toast.includes('已保存修改'))) setForm({ email: '', key: '', label: '' });
        if ((action === 'ocDelAsk' || action === 'ocOpenAccount' || action === 'ocSwitch') && d.toast && d.toast.includes('已删除')) setForm({ email: '', key: '', label: '' });
        onMsg(d.toast || '完成');
        await load();
        return d;
      };

      const onPickFiles = async (e) => {
        const files = Array.from((e && e.target && e.target.files) || []).slice(0, 8);
        if (e && e.target) e.target.value = '';
        if (!files.length) return;
        setBusy('ocPoolImportText');
        const texts = [];
        for (const f of files) {
          try { texts.push(await f.text()); } catch (_) { /* skip bad file */ }
        }
        const r = await eagentHostApi('/api/eagent/panel/action', {
          method: 'POST',
          body: { action: 'ocPoolImportText', arg: { texts } },
        });
        setBusy('');
        if (r.ok) {
          onMsg((r.data && r.data.toast) || '已导入');
          await load();
        } else {
          onMsg('导入失败：' + (r.error || '未知错误'));
        }
      };

      const toneColor = (tone) => tone === 'good' ? '#22c55e' : tone === 'bad' ? '#ef4444' : tone === 'warn' ? '#f59e0b' : '#9ca3af';
      const items = (oc && oc.items) || [];
      const models = (oc && oc.models) || [];
      const goAuth = (oc && oc.goAuth) || null;
      const goLast = goAuth && goAuth.last;

      const editing = !!(oc && oc.edit);
      const listRow = (key, title, subtitle, trailing, tone, onClick, extra) => h(
        'div',
        {
          key: key,
          style: Object.assign({
            display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
            padding: '6px 10px', borderRadius: 8, cursor: onClick ? 'pointer' : 'default',
            border: '1px solid ' + (tone === 'good' ? 'rgba(34,197,94,.35)' : 'var(--dsh-border, rgba(128,128,128,.25))'),
            background: tone === 'good' ? 'rgba(34,197,94,.06)' : 'rgba(128,128,128,.04)',
          }, extra || {}),
          onClick: onClick || undefined,
        },
        h('span', { style: { flex: 1, minWidth: 160, fontSize: 12, fontWeight: 600, wordBreak: 'break-all' } }, title),
        subtitle ? h('span', { style: { fontSize: 11, opacity: 0.65, wordBreak: 'break-all' } }, subtitle) : null,
        trailing ? h('span', { style: { fontSize: 11, fontWeight: 600, color: toneColor(tone) } }, trailing) : null,
      );

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10 } },

        h('div', { style: { fontSize: 12, opacity: 0.7, lineHeight: 1.6 } },
          '账号池：额度是 5 小时 / 每周 / 每月三档窗口，挂在 opencode 账号上；点某一行=切到那个账号。网关 8080 会热载新 Key，聊天不断。'),

        // —— 总览 ——
        h('div', { style: ui.panel },
          h('div', { style: { fontSize: 13, fontWeight: 600 } }, '账号池状态'),
          h('div', { style: { fontSize: 12, color: toneColor(oc && oc.tone), lineHeight: 1.55, wordBreak: 'break-word' } }, (oc && oc.summary) || '加载中…'),
          oc && oc.probeRunning
            ? h('div', { style: { fontSize: 11, color: '#3b82f6' } },
                '后台测试进度：' + ((oc.probeProgress && oc.probeProgress.done) || 0) + '/' + ((oc.probeProgress && oc.probeProgress.total) || 0) + '（' + ((oc.probeProgress && oc.probeProgress.phase) || 'testing') + '）')
            : null,
          h('div', { style: ui.row },
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('ocTestAll') }, busy === 'ocTestAll' ? '启动中…' : '测试全部账号'),
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('ocTest') }, busy === 'ocTest' ? '测试中…' : '测试在用账号'),
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('ocGoQuota') }, busy === 'ocGoQuota' ? '读取中…' : '读额度窗口'),
          ),
        ),

        // —— 登录 / Go OAuth ——
        h('div', { style: ui.panel },
          h('div', { style: { fontSize: 13, fontWeight: 600 } }, '登录与订阅'),
          h('div', { style: { fontSize: 11, opacity: 0.65, lineHeight: 1.5 } },
            '在浏览器打开 opencode.ai/auth 登录后创建 API Key，粘到下面的「添加邮箱账号」保存。Go OAuth 会在这里显示授权链接和用户代码，登录成功后自动切到 go 通道。'),
          h('div', { style: ui.row },
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('ocOpenAuth') }, '打开 opencode 登录页'),
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('ocGoLogin') }, busy === 'ocGoLogin' ? '发起中…' : 'Go OAuth 登录'),
          ),
          oauth
            ? h('div', { style: Object.assign({}, ui.row, { fontSize: 12, alignItems: 'center' }) },
                '授权链接：',
                h('a', { href: oauth.url, target: '_blank', rel: 'noopener noreferrer', style: { color: '#4d6bfe', wordBreak: 'break-all' } }, oauth.url),
                oauth.code ? h('span', null, ' · 用户代码 ') : null,
                oauth.code ? h('code', { style: { fontWeight: 600 } }, oauth.code) : null,
              )
            : null,
          goLast
            ? h('div', { style: { fontSize: 11, opacity: 0.7 } },
                'OAuth 状态：' + (goLast.connected ? '已连接' : (goLast.status || (goAuth && goAuth.polling ? '轮询中' : '未连接')))
                + (goLast.status === 'choosing_org' ? '（请在浏览器里选择组织）' : ''))
            : null,
        ),

        // —— 账号列表 ——
        h('div', { style: ui.panel },
          h('div', { style: { fontSize: 13, fontWeight: 600 } }, '账号列表（点一行切换在用账号）'),
          h('div', { style: ui.row },
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('ocCopyKey') }, busy === 'ocCopyKey' ? '复制中…' : '复制在用 Key'),
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('ocToggleRotate') }, busy === 'ocToggleRotate' ? '切换中…' : ((oc && oc.rotateLabel) || '自动轮换：开')),
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => fileRef.current && fileRef.current.click() }, '导入邮箱账号'),
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('ocPoolExport') }, busy === 'ocPoolExport' ? '导出中…' : '导出邮箱账号'),
            h('input', {
              ref: fileRef,
              type: 'file',
              accept: '.json,application/json',
              multiple: true,
              style: { display: 'none' },
              onChange: onPickFiles,
            }),
          ),
          items.length
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 360, overflow: 'auto' } },
                items.map((it) => listRow(
                  String(it.id || it.title || Math.random()),
                  it.title || '',
                  it.subtitle || '',
                  it.trailing || '',
                  it.tone || 'muted',
                  () => { if (!busy && it.id) act('ocOpenAccount', { id: it.id }); },
                )))
            : h('div', { style: { fontSize: 12, opacity: 0.6 } }, '（账号池是空的）'),
          h('div', { style: { fontSize: 11, opacity: 0.7, lineHeight: 1.5 } }, (oc && oc.ocSelTitle) || '点某一行切换为在用，再修改 / 删除 / 复制。'),
          h('div', { style: ui.row },
            h('button', { type: 'button', style: ui.btn, disabled: !!busy || !(oc && oc.ocSel), onClick: () => act('ocEditSel') }, editing ? '取消修改' : '修改'),
            h('button', { type: 'button', style: ui.btn, disabled: !!busy || !(oc && oc.ocSel), onClick: () => act('ocDelAsk') }, '删除'),
            h('button', { type: 'button', style: ui.btn, disabled: !!busy || !(oc && oc.ocSel), onClick: () => act('ocCopySelEmail') }, '复制邮箱'),
            h('button', { type: 'button', style: ui.btn, disabled: !!busy || !(oc && oc.ocSel), onClick: () => act('ocCopySelKey') }, '复制 API Key'),
          ),
        ),

        // —— 添加账号 ——
        h('div', { style: ui.panel },
          h('div', { style: { fontSize: 13, fontWeight: 600 } }, editing ? '修改邮箱账号' : '添加邮箱账号'),
          h('div', { style: { fontSize: 11, opacity: 0.65 } }, editing ? '改完点「保存修改」；Key 留空 = 不改，邮箱/备注照填。' : '填 opencode.ai 登录后创建的 API Key（sk-... 或 zen key）；Key 只在池子与会话里显示掩码。'),
          h('input', {
            style: Object.assign({}, ui.text, { width: '100%' }),
            placeholder: '账号邮箱（登录用的那个）',
            value: form.email,
            onChange: (e) => setForm((f) => Object.assign({}, f, { email: e.target.value })),
          }),
          h('input', {
            style: Object.assign({}, ui.text, { width: '100%' }),
            placeholder: editing ? '账号 API Key（留空=不改）' : '账号 API Key（sk-... 或 zen key）',
            value: form.key,
            onChange: (e) => setForm((f) => Object.assign({}, f, { key: e.target.value })),
          }),
          h('input', {
            style: Object.assign({}, ui.text, { width: '100%' }),
            placeholder: '账号备注（可空，比如「主号」）',
            value: form.label,
            onChange: (e) => setForm((f) => Object.assign({}, f, { label: e.target.value })),
          }),
          h('div', { style: ui.row },
            h('button', {
              type: 'button',
              style: ui.btnPrimary,
              disabled: !!busy || (!editing && !form.key.trim()),
              onClick: () => act('ocAdd', form),
            }, busy === 'ocAdd' ? '保存中…' : ((oc && oc.ocSubmitLabel) || '保存邮箱账号')),
            h('span', { style: { fontSize: 11, opacity: 0.55 } }, '已有 ' + items.length + ' 个账号'),
          ),
        ),

        // —— 模型选择 ——
        h('div', { style: ui.panel },
          h('div', { style: { fontSize: 13, fontWeight: 600 } }, '当前账号可调用的模型（点一行切到该模型）'),
          h('div', { style: { fontSize: 11, opacity: 0.65 } }, '来自网关 127.0.0.1:8080/v1/models；点一行会改写 config.json 里 eagent-pool 站点的模型。'),
          models.length
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 300, overflow: 'auto' } },
                models.map((m) => listRow(
                  'model-' + (m.title || Math.random()),
                  m.title || '',
                  m.subtitle || '',
                  m.trailing || '',
                  m.tone || 'muted',
                  () => { if (!busy) act('ocUseModel', { model: m.title }); },
                )))
            : h('div', { style: { fontSize: 12, opacity: 0.6 } }, '（暂无模型列表，网关未就绪时稍候自动刷新）'),
        ),
      );
    }

    // ---------------------------------------------------------------------
    // 中转站（RELAY_STATION_WEB_V1）：CLIProxyAPI config.yaml → api-keys 的映射
    // ---------------------------------------------------------------------
    function EAgentRelayStation(props) {
      const onMsg = (props && props.onMsg) || (() => {});
      const [relay, setRelay] = useState(null);
      const [busy, setBusy] = useState('');
      const [selectedId, setSelectedId] = useState('');
      const [form, setForm] = useState({ type: '', baseUrl: '', models: '', keys: '' });

      const load = useCallback(async () => {
        const r = await eagentHostApi('/api/eagent/panel');
        if (r.ok && r.data && r.data.relay) setRelay(r.data.relay);
      }, []);

      useEffect(() => {
        load();
        const t = setInterval(load, 5000);
        return () => clearInterval(t);
      }, [load]);

      const act = async (action, arg) => {
        setBusy(action);
        const r = await eagentHostApi('/api/eagent/panel/action', {
          method: 'POST',
          body: { action: action, arg: arg || {} },
        });
        setBusy('');
        if (!r.ok) {
          onMsg('操作失败：' + (r.error || '未知错误'));
          return null;
        }
        const d = r.data || {};
        if (d.url) { try { window.open(d.url, '_blank', 'noopener,noreferrer'); } catch (_) { /* ignore */ } }
        onMsg(d.toast || '完成');
        await load();
        return d;
      };

      const toneColor = (tone) => tone === 'good' ? '#22c55e' : tone === 'bad' ? '#ef4444' : tone === 'warn' ? '#f59e0b' : '#9ca3af';
      const rows = (relay && relay.relayItems) || [];
      const models = (relay && relay.relayModels) || [];
      const delLabel = selectedId ? '确认删除选中站点' : '先点一个站点';

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10 } },

        h('div', { style: { fontSize: 12, opacity: 0.7, lineHeight: 1.6 } },
          '中转站就是 CLIProxyAPI 的 config.yaml：类型是 provider 键（gemini / openai / claude / vertex 等），Base URL、模型（一行一个，可写 原名:别名）、API Key 一一对应。保存后 CPA 监听文件自动热重载。'),

        h('div', { style: ui.panel },
          h('div', { style: { fontSize: 13, fontWeight: 600 } }, '中转站状态'),
          h('div', { style: { fontSize: 12, color: toneColor(relay && relay.relayTone), lineHeight: 1.55, wordBreak: 'break-word' } }, (relay && relay.relaySummary) || '加载中…'),
          h('div', { style: ui.row },
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('relayRefresh') }, '刷新配置'),
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('relayPing') }, busy === 'relayPing' ? '检查中…' : '测网关'),
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('relaySync') }, '同步选择器'),
            h('button', { type: 'button', style: ui.btn, disabled: !!busy, onClick: () => act('relayOpenKeyPage', { provider: 'gemini' }) }, '建 Gemini Key'),
          ),
        ),

        h('div', { style: ui.panel },
          h('div', { style: { fontSize: 13, fontWeight: 600 } }, '已配置站点（点一行选中待删除）'),
          rows.length
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 220, overflow: 'auto' } },
                rows.map((row) => h(
                  'div',
                  {
                    key: row.id || row.title,
                    style: {
                      display: 'flex', alignItems: 'center', gap: 8, padding: '5px 9px', borderRadius: 8, cursor: 'pointer',
                      border: '1px solid ' + (selectedId === row.id ? 'rgba(239,68,68,.6)' : 'var(--dsh-border, rgba(128,128,128,.25))'),
                      background: selectedId === row.id ? 'rgba(239,68,68,.08)' : 'rgba(128,128,128,.04)',
                    },
                    onClick: async () => {
                      if (busy || !row.id) return;
                      setSelectedId(row.id);
                      await act('relayDelAsk', { id: row.id });
                    },
                  },
                  h('span', { style: { flex: 1, minWidth: 140, fontSize: 12, fontWeight: 600, wordBreak: 'break-all' } }, row.title || ''),
                  h('span', { style: { fontSize: 11, opacity: 0.65, wordBreak: 'break-all' } }, row.subtitle || ''),
                  h('span', { style: { fontSize: 11, fontWeight: 600, color: toneColor(row.tone) } }, row.trailing || ''),
                )))
            : h('div', { style: { fontSize: 12, opacity: 0.6 } }, '（还没有站点）'),
          h('div', { style: ui.row },
            h('button', {
              type: 'button',
              style: ui.btn,
              disabled: !!busy || !selectedId,
              onClick: async () => {
                const d = await act('relayDelConfirm');
                if (d && d.ok) setSelectedId('');
              },
            }, busy === 'relayDelConfirm' ? '删除中…' : delLabel),
          ),
        ),

        h('div', { style: ui.panel },
          h('div', { style: { fontSize: 13, fontWeight: 600 } }, '添加 / 覆盖中转站'),
          h('input', {
            style: Object.assign({}, ui.text, { width: '100%' }),
            placeholder: '类型：gemini / openai / claude / vertex',
            value: form.type,
            onChange: (e) => setForm((f) => Object.assign({}, f, { type: e.target.value })),
          }),
          h('input', {
            style: Object.assign({}, ui.text, { width: '100%' }),
            placeholder: 'Base URL，如 https://generativelanguage.googleapis.com',
            value: form.baseUrl,
            onChange: (e) => setForm((f) => Object.assign({}, f, { baseUrl: e.target.value })),
          }),
          h('textarea', {
            style: Object.assign({}, ui.input, { minHeight: 70 }),
            placeholder: '模型（每行一个，可 原名:别名）',
            value: form.models,
            onChange: (e) => setForm((f) => Object.assign({}, f, { models: e.target.value })),
          }),
          h('textarea', {
            style: Object.assign({}, ui.input, { minHeight: 60 }),
            placeholder: 'API Key（每行一个；末尾空格加数字=权重，如 sk-xxx 5）',
            value: form.keys,
            onChange: (e) => setForm((f) => Object.assign({}, f, { keys: e.target.value })),
          }),
          h('div', { style: ui.row },
            h('button', {
              type: 'button',
              style: ui.btnPrimary,
              disabled: !!busy || !form.baseUrl.trim() || !form.models.trim() || !form.keys.trim(),
              onClick: async () => {
                const d = await act('relaySave', form);
                if (d && d.ok) setForm({ type: '', baseUrl: '', models: '', keys: '' });
              },
            }, busy === 'relaySave' ? '保存中…' : '保存到配置'),
          ),
        ),

        h('div', { style: ui.panel },
          h('div', { style: { fontSize: 13, fontWeight: 600 } }, '网关模型（点一行测试出字）'),
          h('div', { style: { fontSize: 11, opacity: 0.65 } }, (relay && relay.relayModelHead) || '—'),
          models.length
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 260, overflow: 'auto' } },
                models.map((row) => h(
                  'div',
                  {
                    key: row.title || Math.random(),
                    style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, padding: '4px 8px', borderRadius: 6, background: 'rgba(128,128,128,.06)', cursor: 'pointer' },
                    onClick: () => { if (!busy) act('relayTestModel', { model: row.title }); },
                  },
                  h('span', { style: { flex: 1, wordBreak: 'break-all', color: toneColor(row.tone) } }, row.title || ''),
                  h('span', { style: { fontSize: 11, opacity: 0.65 } }, row.subtitle || ''),
                  h('span', { style: { fontSize: 11, opacity: 0.7 } }, row.trailing || ''),
                )))
            : h('div', { style: { fontSize: 12, opacity: 0.6 } }, '（网关模型还没拉到，点上面的「测网关」）'),
        ),
      );
    }

    // ---------------------------------------------------------------------
    // 设置页：模型选择器（网页站点 + opencode 终端统一管理）
    // ---------------------------------------------------------------------

    function ModelSection(props) {
      const onMsg = (props && props.onMsg) || (() => {});
      const [data, setData] = useState({ models: [], activeSite: '', cliModels: [] });
      const [busy, setBusy] = useState('');
      const [draftModel, setDraftModel] = useState({});

      const load = useCallback(async () => {
        const r = await api('/models');
        if (r.ok && r.data) {
          setData({
            models: r.data.models || [],
            activeSite: r.data.activeSite || '',
            cliModels: r.data.cliModels || [],
          });
        } else {
          onMsg('读取模型列表失败：' + (r.error || '未知错误'));
        }
      }, []);

      useEffect(() => { load(); }, [load]);

      const enable = async (id) => {
        setBusy(id);
        const r = await api('/eagent/enable', { method: 'POST', body: { id } });
        setBusy('');
        if (r.ok) {
          const site = (r.data && r.data.site) || {};
          onMsg('已启用：' + (site.name || id));
          refreshStatus();
        } else {
          onMsg('启用失败：' + r.error);
        }
        await load();
      };

      const patch = async (id, fields) => {
        setBusy(id);
        const r = await api('/config', {
          method: 'POST',
          body: { siteOp: 'upsert', site: Object.assign({ id: id }, fields) },
        });
        setBusy('');
        if (!r.ok) onMsg('保存失败：' + r.error);
        await load();
      };

      const rows = data.models.map((m) => {
        const active = m.id === data.activeSite;
        const draft = draftModel[m.id] !== undefined ? draftModel[m.id] : (m.model || '');
        return h(
          'div',
          {
            key: m.id,
            style: {
              display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
              padding: '8px 10px', marginBottom: 6, borderRadius: 8,
              border: '1px solid ' + (active ? 'rgba(77,107,254,.55)' : 'var(--dsh-border, rgba(128,128,128,.25))'),
              background: active ? 'rgba(77,107,254,.08)' : 'transparent',
            },
          },
          h('span', { style: { fontSize: 12, fontWeight: 600, minWidth: 130 } }, modelLabel(m)),
          h('span', { style: { fontSize: 11, opacity: 0.6 } }, m.kind === 'cli' ? 'CLI · opencode' : '网页版'),
          active
            ? h('span', {
                key: 'cur',
                title: '当前正在使用这个模型',
                style: { fontSize: 11, fontWeight: 600, padding: '2px 8px', borderRadius: 10, color: '#4d6bfe', background: 'rgba(77,107,254,.14)' },
              }, '使用中')
            : null,
          h('label', { style: { fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 4 } },
            h('input', {
              type: 'checkbox',
              checked: m.visibleInSelector !== false,
              disabled: busy === m.id,
              onChange: (e) => patch(m.id, { visibleInSelector: e.target.checked }),
            }),
            '在选择器显示'),
          // SITE_ROW_TRANSLATE_V1
          h('label', {
            key: 'tr',
            title: '打开后：发给这个站点的中文先翻成英文，收到英文回答再翻回中文',
            style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, flexShrink: 0 },
          },
            h('input', {
              type: 'checkbox',
              checked: m.translateToEnglish === true,
              disabled: busy === m.id,
              onChange: (e) => patch(m.id, { translateToEnglish: e.target.checked }),
            }),
            '中转英',
          ),
          // SITE_DELAY_INLINE_V1: 这个站点自己的发送延迟（秒）
          h('span', {
            style: { display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, opacity: 0.8, flexShrink: 0 },
            title: '这个网页模型专用的发送前延迟（秒），只影响它自己',
          },
            '延迟',
            h('input', {
              // DELAY_BLUR_COMMIT_V1：受控 + onChange 会在每次按键后整页重载，
              // 打字打不进去（看起来就是「延迟框用不了」）。改成非受控 + 失焦提交。
              key: 'dmin:' + (m.extraDelayMin == null ? '' : m.extraDelayMin),
              type: 'number', min: 0, step: 1,
              style: Object.assign({}, ui.input, { width: 32, minWidth: 32, height: 18, minHeight: 0, lineHeight: '16px', padding: '0 2px', fontSize: 10, textAlign: 'center', flexShrink: 0, borderRadius: 4 }),
              defaultValue: m.extraDelayMin === '' || m.extraDelayMin == null ? '' : String(m.extraDelayMin),
              disabled: busy === m.id,
              onBlur: (e) => { const v = String(e.target.value).trim(); patch(m.id, { extraDelayMin: v === '' ? '' : Number(v) }); },
              onKeyDown: (e) => { if (e.key === 'Enter') e.target.blur(); },
            }),
            '~',
            h('input', {
              key: 'dmax:' + (m.extraDelayMax == null ? '' : m.extraDelayMax),
              type: 'number', min: 0, step: 1,
              style: Object.assign({}, ui.input, { width: 32, minWidth: 32, height: 18, minHeight: 0, lineHeight: '16px', padding: '0 2px', fontSize: 10, textAlign: 'center', flexShrink: 0, borderRadius: 4 }),
              defaultValue: m.extraDelayMax === '' || m.extraDelayMax == null ? '' : String(m.extraDelayMax),
              disabled: busy === m.id,
              onBlur: (e) => { const v = String(e.target.value).trim(); patch(m.id, { extraDelayMax: v === '' ? '' : Number(v) }); },
              onKeyDown: (e) => { if (e.key === 'Enter') e.target.blur(); },
            }),
          ),
          m.kind === 'cli'
            ? h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
                h('input', {
                  // CLI_MODEL_INPUT_COMPACT_V1：模型 id 输入框收窄，不再占满整行
                  style: Object.assign({}, ui.input, { width: 150, minWidth: 150, padding: '2px 6px', fontSize: 11, height: 20, flexShrink: 0 }),
                  list: 'eagent-cli-models',
                  placeholder: 'opencode 模型 id',
                  value: draft,
                  onChange: (e) => setDraftModel((prev) => Object.assign({}, prev, { [m.id]: e.target.value })),
                }),
                h('button', {
                  type: 'button',
                  style: ui.btn,
                  disabled: busy === m.id || draft === (m.model || ''),
                  onClick: () => patch(m.id, { model: draft }),
                }, '保存模型'))
            : null,
        );
      });

      return h(
        'div',
        null,
        h('div', { style: { fontSize: 12, opacity: 0.7, marginBottom: 10, lineHeight: 1.6 } },
          '这里是所有可被 EAgent 驱动的模型：网页站点（DeepSeek / 豆包 / ChatGPT …）和本机 opencode 终端。点「启用」立即切换；聊天输入框旁边也有同一个下拉，点 DSH 自带的模型选择器时会自动启用当前模型。'),
        h('datalist', { id: 'eagent-cli-models' },
          data.cliModels.map((id) => h('option', { key: id, value: id }))),
        rows.length
          ? h('div', null, rows)
          : h('div', { style: { fontSize: 12, opacity: 0.6 } }, '（暂无模型）'),
        h('div', { style: Object.assign({}, ui.row, { marginTop: 8 }) },
          h('button', { type: 'button', style: ui.btn, onClick: load }, '刷新列表')),
      );
    }

    // ---------------------------------------------------------------------
    // 设置页：备用出口 ip（第 6 个面板）
    // 只把「真的连得上、并且模型能出字」的出口（kind=usable）摆在最前面；
    // 其余（quota/network/stale）收在「显示全部」里，避免把死出口当备胎。
    // ---------------------------------------------------------------------
    function ExitsSection(props) {
      const onMsg = (props && props.onMsg) || (() => {});
      const empty = { exits: [], total: 0, stat: null, locked: false, lockReason: '', batches: {} };
      const [data, setData] = useState(empty);
      const [busy, setBusy] = useState('');
      const [showAll, setShowAll] = useState(false);

      const load = useCallback(async () => {
        const r = await api('/eagent/exits');
        if (r.ok && r.data) setData(r.data);
      }, []);

      useEffect(() => {
        load();
        const timer = setInterval(load, 15000);
        return () => clearInterval(timer);
      }, [load]);

      const probe = async () => {
        setBusy('probe');
        onMsg('正在探测所有出口…');
        const r = await api('/eagent/exits/probe', { method: 'POST', body: {} });
        setBusy('');
        if (r.ok && r.data) { setData(r.data); onMsg('探测完成'); } else onMsg('探测失败：' + (r.error || '未知错误'));
      };

      const redraw = async (port) => {
        setBusy('redraw:' + port);
        onMsg('正在重抽出口 ' + port + ' 的 /64…');
        const r = await api('/eagent/exits/redraw', { method: 'POST', body: { port: port } });
        setBusy('');
        if (r.ok && r.data && r.data.ok) onMsg('已重抽：' + (r.data.kind || '可用'));
        else onMsg('重抽未成功：' + ((r.data && r.data.kind) || r.error || '未知'));
        await load();
      };

      const unlock = async () => {
        setBusy('unlock');
        const r = await api('/eagent/exits/lock', { method: 'POST', body: { clear: true } });
        setBusy('');
        onMsg(r.ok ? '已解除重抽锁' : '解锁失败：' + (r.error || '未知'));
        await load();
      };

      const exits = Array.isArray(data.exits) ? data.exits : [];
      const usable = exits.filter((e) => e.kind === 'usable');
      const list = (showAll ? exits : usable).slice().sort((a, b) => (a.kind === b.kind ? (a.ms || 0) - (b.ms || 0) : (a.kind === 'usable' ? -1 : b.kind === 'usable' ? 1 : 0)));
      const stat = data.stat || {};

      const badge = (kind) => {
        const map = {
          usable: ['可用', '#1a7f37', 'rgba(26,127,55,.14)'],
          quota: ['额度', '#b26a00', 'rgba(178,106,0,.14)'],
          network: ['不通', '#b42318', 'rgba(180,35,24,.12)'],
          stale: ['未探', '#666', 'rgba(128,128,128,.14)'],
          gone: ['已断', '#b42318', 'rgba(180,35,24,.12)'],
        };
        const it = map[kind] || ['未知', '#666', 'rgba(128,128,128,.14)'];
        return h('span', { style: { fontSize: 11, fontWeight: 600, padding: '2px 8px', borderRadius: 10, color: it[1], background: it[2] } }, it[0]);
      };

      const row = (e) => h(
        'div',
        {
          key: 'exit-' + e.port,
          style: {
            display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
            padding: '8px 10px', marginBottom: 6, borderRadius: 8,
            border: '1px solid ' + (e.kind === 'usable' ? 'rgba(26,127,55,.45)' : 'var(--dsh-border, rgba(128,128,128,.25))'),
            background: e.kind === 'usable' ? 'rgba(26,127,55,.07)' : 'transparent',
          },
        },
        h('span', { style: { fontSize: 12, fontWeight: 600, minWidth: 64 } }, ':' + e.port),
        h('span', { title: '隧道拿到的 IPv6 /64，额度按它分桶', style: { fontSize: 11, fontFamily: 'monospace', opacity: 0.9, flex: '1 1 160px', minWidth: 120, wordBreak: 'break-all' } }, e.seg64 || '—'),
        badge(e.kind),
        e.ms ? h('span', { style: { fontSize: 11, opacity: 0.7 } }, e.ms + 'ms') : null,
        e.batch ? h('span', { style: { fontSize: 11, opacity: 0.6 } }, e.batch === 'active' ? '在用' : '备批') : null,
        e.locked ? h('span', { style: { fontSize: 11, opacity: 0.6 } }, '已锁') : null,
        h('button', { type: 'button', style: ui.btn, disabled: busy === 'redraw:' + e.port, onClick: () => redraw(e.port) }, '重抽'),
      );

      const out = [];
      out.push(h('div', { key: 'exit-head', style: { fontSize: 12, opacity: 0.7, marginBottom: 10, lineHeight: 1.6 } },
        '备用出口池：每条出口是一个独立 socks 端口 + 独立的 Cloudflare IPv6 /64，额度按 /64 分桶。这里只列「连得上且模型能出字」的出口；换出口就是换一份额度。'));

      out.push(h('div', { key: 'exit-stat', style: Object.assign({}, ui.row, { marginBottom: 10 }) },
        h('span', { style: { fontSize: 12 } }, '可用 ', h('b', null, String(usable.length)), ' / 共 ', String(data.total || exits.length || 0)),
        stat && stat.usable !== undefined ? h('span', { style: { fontSize: 11, opacity: 0.6 } }, '（usable ' + stat.usable + (stat.quota ? ' · quota ' + stat.quota : '') + (stat.network ? ' · network ' + stat.network : '') + '）') : null,
        h('button', { type: 'button', style: ui.btn, disabled: busy === 'probe', onClick: probe }, busy === 'probe' ? '探测中…' : '探测全部'),
        h('button', { type: 'button', style: ui.btn, onClick: load }, '刷新'),
        h('label', { style: { fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 4 } },
          h('input', { type: 'checkbox', checked: showAll, onChange: (ev) => setShowAll(ev.target.checked) }), '显示全部'),
        data.locked ? h('button', { type: 'button', style: ui.btn, disabled: busy === 'unlock', onClick: unlock }, '解除锁') : null));

      if (data.locked && data.lockReason) {
        out.push(h('div', { key: 'exit-lock', style: { fontSize: 11, opacity: 0.7, marginBottom: 8 } }, '重抽锁：' + data.lockReason));
      }

      if (!list.length) {
        out.push(h('div', { key: 'exit-empty', style: { fontSize: 12, opacity: 0.65, lineHeight: 1.7, padding: '10px 0' } },
          showAll ? '（没有出口在跑）' : '暂无可用出口。点「探测全部」检查已有出口，或在模型选择器里启用 opencode-bridge 让它自己抽一批。'));
      } else {
        out.push(h('div', { key: 'exit-list' }, list.map(row)));
      }

      return h('div', null, out);
    }

    function SiteSection(props) {
      const cfg = props.cfg || {};
      const sites = Array.isArray(cfg.sites) ? cfg.sites : [];
      const active = cfg.activeSite || (sites[0] && sites[0].id) || '';
      const cur = sites.find((s) => s.id === active) || sites[0] || {};
      const [newId, setNewId] = useState('');
      const op = async (body) => {
        props.onMsg('保存中…');
        const r = await api('/config', { method: 'POST', body: body });
        if (r.ok) {
          props.onCfg(r.data.config || {});
          props.onMsg('已保存');
        } else {
          props.onMsg('保存失败：' + r.error);
        }
      };
      const pick = (id) => { if (id && id !== active) op({ siteOp: 'activate', id: id }); };
      const add = () => {
        const id = String(newId || '').trim();
        if (!id) { props.onMsg('请先输入站点 id'); return; }
        if (sites.some((s) => s.id === id)) { props.onMsg('站点已存在：' + id); return; }
        op({ siteOp: 'upsert', activeSite: id, site: { id: id, preset: 'custom', name: id } });
        setNewId('');
      };
      const del = () => {
        if (sites.length <= 1) { props.onMsg('至少保留一个站点'); return; }
        if (!confirm('删除站点 ' + active + ' ?')) return;
        op({ siteOp: 'remove', id: active });
      };
      const rows = SITE_FIELDS.map((k) => h(Field, {
        key: k,
        label: SITE_FIELD_LABELS[k] || k,
        value: cur[k],
        onChange: (v) => op({ siteOp: 'upsert', site: Object.assign({ id: active }, { [k]: v }) }),
      }));
      // SITE_EXTRA_UI_V1: 每站点中文自动转英文（延迟已挪到模型行内）
      rows.push(h('div', { key: 'translateToEnglish', style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 } },
        h('input', { type: 'checkbox', checked: cur.translateToEnglish === true, style: { width: 16, height: 16 }, onChange: (e) => op({ siteOp: 'upsert', site: Object.assign({ id: active }, { translateToEnglish: e.target.checked }) }) }),
        h('div', { style: { fontSize: 12, lineHeight: 1.5 } }, '中文自动转英文（仅这个站点；开启后先翻成英文再写进输入框）')));
      return h('div', { style: { marginTop: 18, paddingTop: 12, borderTop: '1px solid rgba(127,127,127,0.25)' } },
        h('div', { style: { fontWeight: 600, marginBottom: 4 } }, '自定义网页'),
        h('div', { style: { fontSize: 12, opacity: 0.65, lineHeight: 1.5, marginBottom: 10 } }, 'EAgent 用下面这套选择器在你指定的网页上填写输入框、发送消息并读取回复。内置站点卡片已移除，只保留这个自定义网页。'),
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 10 } },
          h('select', { style: ui.text, value: active, onChange: (e) => pick(e.target.value) },
            sites.map((s) => h('option', { key: s.id, value: s.id }, (s.name || s.id) + ' [' + (s.preset || s.id) + ']'))),
          h('button', { type: 'button', style: ui.btn, onClick: del }, '删除当前'),
        ),
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 12 } },
          h('input', { style: ui.text, placeholder: '新站点 id，如 my-site（网页地址填在下面的「网页地址」里）', value: newId, onChange: (e) => setNewId(e.target.value) }),
          h('button', { type: 'button', style: ui.btn, onClick: add }, '新增网页'),
        ),
        rows,
      );
    }
    // ANCHOR_SITES
    function Field(props) {
      return h(
        'div',
        { style: { marginBottom: 10 } },
        h('label', { style: ui.label }, props.label),
        h('input', {
          style: ui.text,
          type: props.type === 'number' ? 'number' : 'text',
          value: props.value === undefined || props.value === null ? '' : String(props.value),
          placeholder: props.placeholder || '',
          onChange: (e) => props.onChange(e.target.value),
        }),
      );
    }

    function EAgentSettings(props) {
      const getAgentId = props && props.getAgentId;
      const status = useStatus();
      const [tab, setTab] = useState('basic');
      const [draft, setDraft] = useDraft();
      const [cfg, setCfg] = useState(null);
      const [msg, setMsg] = useState('');
      const [logLines, setLogLines] = useState([]);
      const [autoLog, setAutoLog] = useState(true);
      const [payloadNote, setPayloadNote] = useState('');

      const load = useCallback(async () => {
        const r = await api('/config');
        if (r.ok && r.data) {
          setCfg(r.data.config || {});
          setMsg('');
        } else {
          setMsg('读取配置失败：' + (r.error || '未知错误'));
        }
      }, []);

      useEffect(() => {
        load();
      }, [load]);

      const refreshPayload = useCallback(async () => {
        const r = await api('/payload/info');
        if (r.ok) {
          setPayloadNote('当前有 ' + r.data.count + ' 个临时 txt，占用 ' + (r.data.bytes / 1048576).toFixed(2) + ' MB');
        } else {
          setPayloadNote('');
        }
      }, []);

      useEffect(() => {
        if (tab !== 'other') return undefined;
        refreshPayload();
        return undefined;
      }, [tab, refreshPayload]);

      useEffect(() => {
        if (tab !== 'log') return undefined;
        let alive = true;
        const tick = async () => {
          const r = await api('/log');
          if (!alive) return;
          if (r.ok && r.data) setLogLines(r.data.lines || []);
        };
        tick();
        const id = autoLog ? setInterval(tick, 2000) : null;
        return () => {
          alive = false;
          if (id !== null) clearInterval(id);
        };
      }, [tab, autoLog]);

      const setField = (key, value) => {
        setCfg((prev) => {
          const next = Object.assign({}, prev || {});
          const spec = [].concat(FIELD_GROUPS.basic, FIELD_GROUPS.other);
          const hit = spec.find((f) => f.key === key);
          if (hit && hit.type === 'number') {
            const n = Number(value);
            next[key] = Number.isFinite(n) ? n : prev ? prev[key] : 0;
          } else {
            next[key] = value;
          }
          return next;
        });
      };

      const save = async () => {
        setMsg('保存中…');
        const r = await api('/config', { method: 'POST', body: cfg || {} });
        if (r.ok) {
          setCfg(r.data.config || {});
          setMsg('已保存');
          refreshStatus();
        } else {
          setMsg('保存失败：' + r.error);
        }
      };

      const body = [];

      body.push(
        h(
          'div',
          { style: Object.assign({}, ui.row, { marginBottom: 12 }) },
          TABS.map((t) =>
            h(
              'button',
              {
                key: t.id,
                type: 'button',
                style: ui.tab(tab === t.id),
                onClick: () => setTab(t.id),
              },
              t.label,
            ),
          ),
        ),
      );

      if (!status.reachable) {
        body.push(
          h('div', { style: Object.assign({}, ui.err, { marginBottom: 10 }) },
            '桥接服务未运行：' + (status.error || '连不上 8788'),
            '。请在命令行启动 node http-bridge.js，或重启 DSH。'),
        );
      }

      if (tab === 'basic' || tab === 'other') {
        // 共享输入前端：与聊天区输入框同一个值
        body.push(
          h(
            'div',
            { style: { marginBottom: 14 } },
            h('label', { style: ui.label }, '输入前端（与聊天输入框双向同步）'),
            h('textarea', {
              style: ui.input,
              value: draft,
              placeholder: '在这里输入的文本会同步到聊天区输入框',
              onChange: (e) => setDraft(e.target.value),
            }),
            h(
              'div',
              { style: Object.assign({}, ui.row, { marginTop: 6 }) },
              h(
                'button',
                {
                  type: 'button',
                  style: ui.btn,
                  disabled: !status.reachable || !status.eagent,
                  onClick: async () => {
                    const r = await api('/sync-input', {
                      method: 'POST',
                      body: { direction: 'write', text: draft },
                    });
                    setMsg(r.ok ? '已同步到 EAgent 网页输入框' : '同步失败：' + r.error);
                  },
                },
                '推送到 EAgent 网页',
              ),
              h(
                'button',
                {
                  type: 'button',
                  style: ui.btn,
                  disabled: !status.reachable || !status.eagent,
                  onClick: async () => {
                    const r = await api('/sync-input');
                    if (r.ok) {
                      draftStore.fromComposer = r.data.text || '';
                      setDraft(r.data.text || '');
                      setMsg('已从 EAgent 取回');
                    } else {
                      setMsg('取回失败：' + r.error);
                    }
                  },
                },
                '从 EAgent 取回',
              ),
              h('span', { style: { fontSize: 11, opacity: 0.55 } }, '共 ' + String(draft.length) + ' 字'),
            ),
          ),
        );

        const fields = FIELD_GROUPS[tab] || [];
      if (tab === 'basic') body.push(h(SiteSection, { cfg: cfg, onCfg: setCfg, onMsg: setMsg }));
        body.push(
          h(
            'div',
            null,
            fields.map((f) =>
              h(Field, {
                key: f.key,
                label: f.label,
                type: f.type,
                value: cfg ? cfg[f.key] : '',
                onChange: (v) => setField(f.key, v),
              }),
            ),
          ),
        );

        if (tab === 'other') {
          body.push(
            h(
              'div',
              { style: { fontSize: 12, opacity: 0.7, marginBottom: 10, lineHeight: 1.6 } },
              '桥接状态：' + (status.reachable ? '运行中' : '未运行') + '，调试页面：' +
                (status.eagent ? '已就绪' : '未就绪'),
            ),
          );
          // PAYLOAD_CLEAN_V1（2026-11-21）：清理发消息时落盘的临时 txt（os.tmpdir()/eagent-payload）。
          body.push(
            h(
              'div',
              { style: { marginTop: 4, marginBottom: 12, padding: 10, border: '1px solid rgba(128,128,128,0.25)', borderRadius: 8 } },
              h('div', { style: { fontSize: 13, fontWeight: 600, marginBottom: 4 } }, '临时文件清理'),
              h('div', { style: { fontSize: 12, opacity: 0.7, marginBottom: 8, lineHeight: 1.5 } },
                payloadNote || '发超长消息时会把正文写成临时 txt 当附件上传，这里能一键清掉这些残留文件。'),
              h(
                'button',
                {
                  type: 'button',
                  style: ui.btn,
                  onClick: async () => {
                    setMsg('正在清理临时文件…');
                    const r = await api('/payload/clean', { method: 'POST', body: {} });
                    if (r.ok) {
                      setMsg('已清理 ' + r.data.removed + ' 个临时文件，释放 ' + (r.data.freed / 1048576).toFixed(2) + ' MB');
                      refreshPayload();
                    } else {
                      setMsg('清理失败：' + (r.error || '未知错误'));
                    }
                  },
                },
                '清理临时文件',
              ),
            ),
          );
        }

        body.push(
          h(
            'div',
            { style: ui.row },
            h('button', { type: 'button', style: ui.btnPrimary, onClick: save }, '保存配置'),
            h('button', { type: 'button', style: ui.btn, onClick: load }, '重新读取'),
            h(
              'button',
              {
                type: 'button',
                style: ui.btn,
                onClick: async () => {
                  setMsg('正在启动…');
                  const r = await api('/start', { method: 'POST', body: {} });
                  setMsg(r.ok ? '已启动' : '启动失败：' + r.error);
                  refreshStatus();
                },
              },
              '启动 EAgent',
            ),
            h(
              'button',
              {
                type: 'button',
                style: ui.btn,
                onClick: async () => {
                  const r = await api('/stop', { method: 'POST', body: {} });
                  setMsg(r.ok ? '已退出桥接' : '退出失败：' + r.error);
                  refreshStatus();
                },
              },
              '退出桥接',
            ),
          ),
        );
      }

      if (tab === 'agent') {
        body.push(h(EAgentTask, { getAgentId: getAgentId }));
      }

      if (tab === 'console') {
        body.push(h(EAgentConsole, { onMsg: setMsg }));
      }

      if (tab === 'ocpool') {
        body.push(h(EAgentAccountPool, { onMsg: setMsg }));
      }

      if (tab === 'relay') {
        body.push(h(EAgentRelayStation, { onMsg: setMsg }));
      }

      if (tab === 'models') {
        body.push(h(ModelSection, { onMsg: setMsg }));
      }

      if (tab === 'exits') {
        body.push(h(ExitsSection, { onMsg: setMsg }));
      }

      if (tab === 'log') {
        body.push(
          h(
            'div',
            { style: Object.assign({}, ui.row, { marginBottom: 8 }) },
            h(
              'button',
              {
                type: 'button',
                style: ui.btn,
                onClick: async () => {
                  const r = await api('/log');
                  if (r.ok) setLogLines((r.data && r.data.lines) || []);
                },
              },
              '刷新',
            ),
            h(
              'button',
              {
                type: 'button',
                style: ui.btn,
                onClick: async () => {
                  await api('/log/clear', { method: 'POST', body: {} });
                  setLogLines([]);
                },
              },
              '清空',
            ),
            h(
              'label',
              { style: { fontSize: 12, display: 'flex', alignItems: 'center', gap: 6 } },
              h('input', {
                type: 'checkbox',
                checked: autoLog,
                onChange: (e) => setAutoLog(e.target.checked),
              }),
              '自动刷新',
            ),
            h('span', { style: { fontSize: 11, opacity: 0.55 } }, logLines.length + ' 行'),
          ),
        );
        body.push(
          h(
            'pre',
            {
              style: {
                margin: 0,
                maxHeight: 420,
                overflow: 'auto',
                fontSize: 12,
                lineHeight: 1.5,
                padding: 10,
                borderRadius: 8,
                background: 'rgba(128,128,128,.08)',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              },
            },
            logLines.length ? logLines.join('\n') : '（暂无日志）',
          ),
        );
      }

      if (msg) {
        body.push(
          h(
            'div',
            {
              style: Object.assign(
                {},
                /失败|未运行|未找到/.test(msg) ? ui.err : ui.ok,
                { marginTop: 8 },
              ),
            },
            msg,
          ),
        );
      }

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
        h('div', { style: { fontSize: 16, fontWeight: 600, marginBottom: 8 } }, 'EAgent'),
        h(
          'div',
          { style: { fontSize: 12, opacity: 0.65, marginBottom: 12, lineHeight: 1.6 } },
          'EAgent 通过本地桥接服务（127.0.0.1:8788）驱动 DeepSeek 网页；聊天输入框右侧的「连接 EAgent」使用同一套配置。',
        ),
        body,
      );
    }

    // ---------------------------------------------------------------------
    // 设置页：EAgent 任务台（自动执行 / 急停；动手时机由模型自己决定）
    // ---------------------------------------------------------------------
    const AGENT_FIELDS = [];

    /** /agent/run 的事件 → 一行日志。 */
    function agentEventLine(ev) {
      switch (ev.type) {
        case 'assistant':
          return '── 助手\n' + String(ev.text || '');
        case 'tool-start':
          return '▶ 执行工具 ' + ev.tool + '\n' + String(ev.body || '').slice(0, 800);
        case 'tool-result':
          return '◀ ' + ev.tool + ' 返回\n' + String(ev.output || '').slice(0, 2000);
        case 'mode':
          return '✔ 模型决定开始动手，继续执行';
        case 'approval':
          return '⏳ 等待确认…';
        case 'delay':
          return '⏳ 额外延迟 ' + ev.remaining + ' / ' + ev.total + ' 秒';
        case 'done':
          return ev.final === true ? '════ 最终答复 ════\n' + String(ev.text || '') : '任务未完成：' + (ev.aborted || ev.reason === 'aborted' ? '已停止' : '未收到最终答复');
        case 'error':
          return '✖ ' + String(ev.error || ev.message || '运行失败');
        case 'progress':
          return '网页正在回复：已收到 ' + ev.chars + ' 字';
        default:
          return '';
      }
    }

    function EAgentTask({ getAgentId } = {}) {
      const [cfg, setCfg] = useState(null);
      const [state, setState] = useState(null);
      const [msg, setMsg] = useState('');
      const [task, setTask] = useState('');
      const [busy, setBusy] = useState(false);
      const [lines, setLines] = useState([]);
      const [promptText, setPromptText] = useState('');
      const [promptOpen, setPromptOpen] = useState(false);
      const abortRef = useRef(null);

      const load = useCallback(async () => {
        const r = await api('/config');
        if (r.ok && r.data) setCfg(r.data.config || {});
        else setMsg('读取配置失败：' + (r.error || '未知错误'));
        const s = await api('/agent/state');
        if (s.ok && s.data) setState(s.data.state || null);
      }, []);

      useEffect(() => {
        load();
      }, [load]);

      useEffect(() => {
        let alive = true;
        const t = setInterval(async () => {
          const s = await api('/agent/state');
          if (alive && s.ok && s.data) setState(s.data.state || null);
        }, 2000);
        return () => {
          alive = false;
          clearInterval(t);
        };
      }, []);

      const setField = (k, v) => setCfg((c) => Object.assign({}, c || {}, { [k]: v }));

      const save = async (extra) => {
        const body = Object.assign({}, cfg || {}, extra || {});
        const r = await api('/config', { method: 'POST', body: body });
        if (!r.ok) {
          setMsg('保存失败：' + r.error);
          return false;
        }
        setMsg('设置已保存');
        return true;
      };

      const act = async (path, okText) => {
        const r = await api(path, { method: 'POST', body: {} });
        setMsg(r.ok ? okText : '操作失败：' + r.error);
      };

      const loadPrompt = async () => {
        const r = await api('/prompt');
        if (r.ok && r.data) {
          setPromptText(r.data.text || '');
          setPromptOpen(true);
        } else {
          setMsg('读取系统提示词失败：' + (r.error || '未知错误'));
        }
      };

      const savePrompt = async () => {
        if (!promptText.trim()) {
          setMsg('系统提示词不能为空');
          return;
        }
        const r = await api('/prompt', { method: 'POST', body: { text: promptText } });
        setMsg(r.ok ? '系统提示词已保存（下一轮对话生效）' : '保存失败：' + r.error);
      };

      const resetPrompt = async () => {
        const r = await api('/prompt/reset', { method: 'POST', body: {} });
        if (r.ok) {
          await loadPrompt();
          setMsg('已恢复上一次保存前的系统提示词');
        } else {
          setMsg('恢复失败：' + r.error);
        }
      };

      const push = (s) => {
        if (!s) return;
        setLines((ls) => ls.slice(-300).concat([s]));
      };

      const run = async () => {
        const text = task.trim();
        if (!text || busy) return;
        const agentId = getAgentId?.();
        if (!agentId) {
          setMsg('请先在 DSH 主窗口打开要继续的聊天，再从该聊天进入 EAgent 任务台。');
          return;
        }
        setBusy(true);
        setLines([]);
        setMsg('');
        const ctrl = new AbortController();
        abortRef.current = ctrl;
        try {
          await resolveBridge();
          const res = await fetch(BRIDGE + '/agent/run', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              message: text,
              agentId,
            }),
            signal: ctrl.signal,
          });
          if (!res.ok) {
            const t = await res.text();
            push('HTTP ' + res.status + '：' + String(t).slice(0, 300));
          } else {
            const reader = res.body.getReader();
            const dec = new TextDecoder();
            let buf = '';
            for (;;) {
              const step = await reader.read();
              buf += step.done ? dec.decode() + '\n' : dec.decode(step.value, { stream: true });
              let idx = buf.indexOf('\n');
              while (idx >= 0) {
                const line = buf.slice(0, idx).trim();
                buf = buf.slice(idx + 1);
                idx = buf.indexOf('\n');
                if (!line) continue;
                let ev;
                try {
                  ev = JSON.parse(line);
                } catch (_) {
                  continue;
                }
                push(agentEventLine(ev));
              }
              if (step.done) break;
            }
          }
        } catch (e) {
          if (!(e && e.name === 'AbortError')) push('运行失败：' + String(e));
        } finally {
          abortRef.current = null;
          setBusy(false);
          const s = await api('/agent/state');
          if (s.ok && s.data) setState(s.data.state || null);
        }
      };

      const autoExec = !!(cfg && cfg.autoExec);
      const hidePs = !!(cfg && cfg.hidePs);
      const running = !!(state && state.running);

      const body = [];

      body.push(
        h(
          'div',
          { key: 'state', style: Object.assign({}, ui.row, { marginBottom: 12, fontSize: 12 }) },
          h(
            'span',
            null,
            '状态：' + (running ? '运行中' : '空闲'),
          ),
          h('span', null, '自动执行：' + (autoExec ? '开' : '关')),
        ),
      );

      const checks = [
        {
          key: 'autoExec',
          label: '模型请求动手（ac）时自动批准，不再打断你确认',
          value: autoExec,
        },
        { key: 'hidePs', label: '隐藏命令行执行窗口', value: hidePs },
      ];
      body.push(
        h(
          'div',
          { key: 'checks', style: { marginBottom: 12 } },
          checks.map((c) =>
            h(
              'label',
              {
                key: c.key,
                style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, marginBottom: 6 },
              },
              h('input', {
                type: 'checkbox',
                checked: !!c.value,
                onChange: (e) => save({ [c.key]: e.target.checked }).then(load),
              }),
              c.label,
            ),
          ),
        ),
      );

      body.push(
        h(
          'div',
          { key: 'fields', style: { marginBottom: 4 } },
          AGENT_FIELDS.map((f) =>
            h(Field, {
              key: f.key,
              label: f.label,
              type: f.type,
              value: cfg ? cfg[f.key] : '',
              onChange: (v) => setField(f.key, v),
            }),
          ),
        ),
      );

      body.push(
        h(
          'div',
          { key: 'prompt', style: { marginBottom: 12 } },
          h(
            'div',
            { style: Object.assign({}, ui.row, { marginBottom: 6 }) },
            h(
              'button',
              { type: 'button', style: ui.btn, onClick: () => (promptOpen ? setPromptOpen(false) : loadPrompt()) },
              promptOpen ? '收起系统提示词' : '编辑系统提示词',
            ),
            promptOpen
              ? h('span', { style: { fontSize: 12, opacity: 0.6 } }, `当前 ${promptText.length} 字，占位符 {{WORKDIR}} / {{SKILLDIR}} 会自动替换`)
              : null,
          ),
          promptOpen
            ? h('textarea', {
                value: promptText,
                spellCheck: false,
                onChange: (e) => setPromptText(e.target.value),
                style: {
                  width: '100%',
                  minHeight: 240,
                  fontFamily: 'ui-monospace, Consolas, monospace',
                  fontSize: 12,
                  lineHeight: 1.5,
                  padding: 8,
                  border: '1px solid rgba(127,127,127,.35)',
                  borderRadius: 6,
                  background: 'transparent',
                  color: 'inherit',
                  resize: 'vertical',
                },
              })
            : null,
          promptOpen
            ? h(
                'div',
                { style: Object.assign({}, ui.row, { marginTop: 6 }) },
                h('button', { type: 'button', style: ui.btnPrimary, onClick: savePrompt }, '保存提示词'),
                h('button', { type: 'button', style: ui.btn, onClick: loadPrompt }, '重新读取'),
                h('button', { type: 'button', style: ui.btn, onClick: resetPrompt }, '恢复备份'),
              )
            : null,
        ),
      );

      body.push(
        h(
          'div',
          { key: 'buttons', style: Object.assign({}, ui.row, { marginBottom: 12 }) },
          h('button', { type: 'button', style: ui.btnPrimary, onClick: () => save() }, '保存设置'),
          h('button', { type: 'button', style: ui.btn, onClick: load }, '重新读取'),
          h(
            'button',
            { type: 'button', style: ui.btn, onClick: () => act('/agent/new', '已开始新对话（下轮会重新注入系统提示词）') },
            '开始新对话',
          ),
          h(
            'button',
            {
              type: 'button',
              style: Object.assign({}, ui.btn, { color: '#ef4444', borderColor: '#ef4444' }),
              onClick: async () => {
                if (abortRef.current) {
                  try {
                    abortRef.current.abort();
                  } catch (_) {}
                }
                await act('/agent/stop', '急停 - 已终止命令行与对话线程');
              },
            },
            '急停',
          ),
        ),
      );

      body.push(
        h(
          'div',
          { key: 'task', style: { marginBottom: 10 } },
          h('label', { style: ui.label }, '任务（走 EAgent 主循环：规划 → 用工具 → 回传结果 → 下一步）'),
          h('textarea', {
            style: Object.assign({}, ui.text, { minHeight: 72, resize: 'vertical' }),
            value: task,
            placeholder: '例如：统计桌面文件数量，并告诉我结果',
            onChange: (e) => setTask(e.target.value),
          }),
          h(
            'div',
            { style: Object.assign({}, ui.row, { marginTop: 8 }) },
            h(
              'button',
              {
                type: 'button',
                style: ui.btnPrimary,
                onClick: run,
                disabled: busy || !task.trim(),
              },
              busy ? '运行中…' : '运行',
            ),
            h('span', { style: { fontSize: 11, opacity: 0.55 } }, '与模型选择器里的「EAgent 网页版」共用同一把运行锁'),
          ),
        ),
      );

      if (lines.length) {
        body.push(
          h(
            'pre',
            {
              key: 'log',
              style: {
                margin: 0,
                maxHeight: 420,
                overflow: 'auto',
                fontSize: 12,
                lineHeight: 1.5,
                padding: 10,
                borderRadius: 8,
                background: 'rgba(128,128,128,.08)',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              },
            },
            lines.join('\n\n'),
          ),
        );
      }

      if (msg) {
        body.push(
          h('div', { key: 'msg', style: Object.assign({}, /失败|未运行|未找到/.test(msg) ? ui.err : ui.ok, { marginTop: 8 }) }, msg),
        );
      }

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
        body,
      );
    }

    // ---------------------------------------------------------------------
    // 字典
    // ---------------------------------------------------------------------
    const zh = {
      nav: 'EAgent',
      navAgent: 'EAgent 任务台',
      title: 'EAgent',
      description: '把 EAgent 程序与 DeepSeek 网页接入本会话。',
    };
    const en = {
      nav: 'EAgent',
      navAgent: 'EAgent Agent',
      title: 'EAgent',
      description: 'Connect the EAgent app and the DeepSeek web chat to this session.',
    };

    const inject = ['slots', 'locale'];

    function apply(ctx) {
      sessionContext = ctx;
      ctx.inject?.(['sessions', 'uiWorkspace'], scope => {
        sessionContext = scope;
      });
      ctx.effect(
        () => ctx.locale.register(NS, { zh: zh, en: en }),
        'ui-eagent: dictionaries',
      );
      ctx.slots.inject('conversation.input.right', () =>
        ctx.slots.register(
          {
            name: 'conversation.input.right',
            id: 'eagent',
            order: 50,
            locale: NS,
            inject: () => ({}),
          },
          EAgentBar,
        ),
      );
      ctx.slots.inject('conversation.composer.dock', () =>
        ctx.slots.register(
          { name: 'conversation.composer.dock', id: 'eagent-context', order: 51, inject: () => ({}) },
          EAgentContext,
        ),
      );
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: 'eagent',
            order: 60,
            label: () => ctx.locale.bind(NS)('nav'),
            locale: NS,
            inject: () => ({ getAgentId: () => selectedAgentId(sessionContext) }),
          },
          EAgentSettings,
        ),
      );
    }

    return {
      name: 'dsh-eagent',
      apply: apply,
      inject: inject,
      EAgentBar: EAgentBar,
      EAgentSettings: EAgentSettings,
      EAgentTask: EAgentTask,
      selectedAgentId: selectedAgentId,
      contextView: contextView,
      rotationNotice: rotationNotice,
      EAgentContext: EAgentContext,
      mountContextMeter: mountContextMeter,
    };
  },
});
