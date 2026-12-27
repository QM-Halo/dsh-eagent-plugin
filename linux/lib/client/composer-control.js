/**
 * EAgent 控制组件（聊天输入区）：
 *  - 「模型」下拉：网页站点与 opencode 终端统一列出，选中即启用对应模型
 *  - 自动启用：点 DSH 自带的模型选择器时，自动把 EAgent 拉起来（不用先手动点连接）
 *  - 多对话：显示当前正在跑的几个会话
 */
import { useState, useEffect, useRef, createElement } from 'react';

const BRIDGE_BASE = 'http://127.0.0.1:8788';

const STYLE = `
.eagent-composer-row { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; flex-wrap: wrap; }
.eagent-composer-btn { min-height: 32px; padding: 5px 14px; border: 1px solid #d1d5db; border-radius: 6px; background: #fff; font-size: 13px; cursor: pointer; color: #374151; white-space: nowrap; }
.eagent-composer-btn:hover { background: #f3f4f6; border-color: #9ca3af; }
.eagent-composer-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.eagent-composer-btn-primary { background: #2563eb; color: #fff; border-color: #2563eb; }
.eagent-composer-btn-primary:hover { background: #1d4ed8; }
.eagent-composer-btn-danger { color: #dc2626; border-color: #fca5a5; }
.eagent-composer-btn-danger:hover { background: #fee2e2; }
.eagent-composer-select { min-height: 32px; padding: 4px 8px; border: 1px solid #d1d5db; border-radius: 6px; font-size: 13px; background: #fff; color: #374151; max-width: 210px; }
.eagent-composer-badge { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; }
.eagent-composer-badge-ok { background: #dcfce7; color: #166534; border: 1px solid #86efac; }
.eagent-composer-badge-bad { background: #fee2e2; color: #991b1b; border: 1px solid #fecaca; }
.eagent-composer-badge-run { background: #eff6ff; color: #1d4ed8; border: 1px solid #bfdbfe; }
`

let styleMounted = false
function ensureStyle() {
  if (styleMounted || typeof document === 'undefined') return
  styleMounted = true
  const node = document.createElement('style')
  node.textContent = STYLE
  document.head.appendChild(node)
}

async function fetchJson(path, opts = {}) {
  try {
    const res = await fetch(`${BRIDGE_BASE}${path}`, {
      method: opts.method || 'GET',
      headers: opts.body ? { 'content-type': 'application/json' } : {},
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    })
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` }
    return await res.json()
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) }
  }
}

/** DSH 的模型选择器长什么样不固定，按 aria-label / data-testid / 文案做一版宽松识别。 */
function isModelSelector(target) {
  try {
    const el = target && target.closest ? target.closest('button,[role="button"],[role="combobox"],[data-testid]') : null;
    if (!el) return false;
    const hay = [
      el.getAttribute && el.getAttribute('aria-label'),
      el.getAttribute && el.getAttribute('data-testid'),
      el.getAttribute && el.getAttribute('title'),
      el.textContent,
    ].filter(Boolean).join(' ').slice(0, 120);
    return /模型|model/i.test(hay);
  } catch {
    return false;
  }
}

export function EAgentComposerControl({ React }) {
  ensureStyle()
  const [status, setStatus] = useState({ connected: false, eagent: false })
  const [models, setModels] = useState([])
  const [activeSite, setActiveSite] = useState('')
  const [sessions, setSessions] = useState([])
  const [loading, setLoading] = useState(false)
  const lastAutoRef = useRef(0)

  useEffect(() => {
    loadAll()
    const t = setInterval(loadAll, 5000)
    return () => clearInterval(t)
  }, [])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const onPointerDown = (event) => {
      if (!isModelSelector(event.target)) return
      const now = Date.now()
      if (now - lastAutoRef.current < 15000) return
      lastAutoRef.current = now
      autoEnable()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [])

  async function loadAll() {
    const [st, modelData, sessionData] = await Promise.all([
      fetchJson('/status'),
      fetchJson('/models'),
      fetchJson('/agent/sessions'),
    ])
    setStatus({
      connected: st.ok === true,
      eagent: st.eagent === true,
    })
    if (modelData && modelData.ok) {
      setModels((modelData.models || []).filter((m) => m.enabled !== false && m.visibleInSelector !== false))
      setActiveSite(modelData.activeSite || '')
    }
    if (sessionData && sessionData.ok) setSessions(sessionData.sessions || [])
  }

  async function autoEnable() {
    const data = await fetchJson('/eagent/enable', { method: 'POST', body: {} })
    if (data.ok) await loadAll()
  }

  async function enableSite(id) {
    setLoading(true)
    const data = await fetchJson('/eagent/enable', { method: 'POST', body: { id } })
    if (data.ok) setActiveSite(id)
    await loadAll()
    setLoading(false)
  }

  async function startEAgent() {
    setLoading(true)
    const data = await fetchJson('/eagent/enable', { method: 'POST', body: {} })
    if (data.ok) setStatus({ connected: true, eagent: true })
    await loadAll()
    setLoading(false)
  }

  async function stopEAgent() {
    setLoading(true)
    await fetchJson('/stop', { method: 'POST' })
    setStatus({ connected: false, eagent: false })
    setLoading(false)
  }

  const running = sessions.filter((s) => s.running).length
  const activeModel = models.find((m) => m.id === activeSite)

  return createElement('div', { className: 'eagent-composer-row' },
    models.length > 0 && createElement('select', {
      className: 'eagent-composer-select',
      value: activeSite,
      title: '选择 EAgent 使用的模型（网页站点或 opencode 终端）',
      onPointerDown: () => autoEnable(),
      onChange: (e) => enableSite(e.target.value),
      disabled: loading,
    }, models.map((m) => createElement('option', { key: m.id, value: m.id },
      `${m.kind === 'cli' ? '⌨ ' : '🌐 '}${m.name}${m.kind === 'cli' && m.model ? ' · ' + String(m.model).split('/').pop() : ''}`
    ))),
    status.connected
      ? createElement('button', {
          className: 'eagent-composer-btn eagent-composer-btn-danger',
          disabled: loading,
          onClick: stopEAgent,
        }, loading ? '断开中...' : '退出连接')
      : createElement('button', {
          className: 'eagent-composer-btn eagent-composer-btn-primary',
          disabled: loading,
          onClick: startEAgent,
        }, loading ? '连接中...' : '连接 EAgent'),
    createElement('span', { className: `eagent-composer-badge ${status.connected ? 'eagent-composer-badge-ok' : 'eagent-composer-badge-bad'}` },
      status.connected ? (activeModel ? `${activeModel.name}` : '已连接') : '未连接'
    ),
    running > 0 && createElement('span', { className: 'eagent-composer-badge eagent-composer-badge-run' },
      `${running} 个会话运行中`
    ),
    sessions.length > 1 && createElement('span', { className: 'eagent-composer-badge eagent-composer-badge-run' },
      `${sessions.length} 个对话`
    )
  )
}
