/**
 * EAgent 设置面板：设定 / 延迟发送 / log / 其他 四个标签页，以及退出连接按钮。
 * 直接通过 HTTP fetch 调用 http-bridge.js（端口 8788）的 API。
 */
import { useState, useEffect, useRef, createElement } from 'react';

const BRIDGE_BASE = 'http://127.0.0.1:8788';

const STYLE = `
.eagent-root { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; font-size: 13px; line-height: 1.5; color: #333; }
.eagent-tabs { display: flex; gap: 8px; margin-bottom: 16px; border-bottom: 1px solid #e5e7eb; }
.eagent-tab { padding: 8px 16px; border: none; background: transparent; border-bottom: 2px solid transparent; cursor: pointer; font-size: 13px; color: #6b7280; }
.eagent-tab.active { color: #2563eb; border-bottom-color: #2563eb; font-weight: 600; }
.eagent-tab:hover { background: #f3f4f6; }
.eagent-panel { padding: 16px 0; }
.eagent-section { margin-bottom: 20px; }
.eagent-section-title { font-size: 14px; font-weight: 600; margin-bottom: 8px; color: #111827; }
.eagent-section-copy { font-size: 12px; color: #6b7280; margin-bottom: 12px; }
.eagent-row { display: flex; gap: 12px; margin-bottom: 10px; align-items: center; flex-wrap: wrap; }
.eagent-label { min-width: 140px; font-size: 13px; color: #374151; }
.eagent-input { min-height: 32px; padding: 6px 10px; border: 1px solid #d1d5db; border-radius: 6px; font-size: 13px; flex: 1; min-width: 120px; }
.eagent-input:focus { border-color: #2563eb; outline: none; }
.eagent-select { min-height: 32px; padding: 6px 10px; border: 1px solid #d1d5db; border-radius: 6px; font-size: 13px; flex: 1; min-width: 120px; }
.eagent-btn { min-height: 32px; padding: 6px 14px; border: 1px solid #d1d5db; border-radius: 6px; background: #fff; font-size: 13px; cursor: pointer; color: #374151; }
.eagent-btn:hover { background: #f3f4f6; border-color: #9ca3af; }
.eagent-btn-primary { background: #2563eb; color: #fff; border-color: #2563eb; }
.eagent-btn-primary:hover { background: #1d4ed8; }
.eagent-btn-danger { color: #dc2626; border-color: #fca5a5; }
.eagent-btn-danger:hover { background: #fee2e2; }
.eagent-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.eagent-badge { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; }
.eagent-badge-ok { background: #dcfce7; color: #166534; border: 1px solid #86efac; }
.eagent-badge-bad { background: #fee2e2; color: #991b1b; border: 1px solid #fecaca; }
.eagent-badge-wait { background: #fef3c7; color: #92400e; border: 1px solid #fcd34d; }
.eagent-log { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 12px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 10px; max-height: 300px; overflow: auto; white-space: pre-wrap; }
.eagent-status { display: flex; align-items: center; gap: 10px; margin-bottom: 12px; }
`

let styleMounted = false
function ensureStyle() {
  if (styleMounted || typeof document === 'undefined') return
  styleMounted = true
  const node = document.createElement('style')
  node.textContent = STYLE
  document.head.appendChild(node)
}

const TABS = [
  { id: 'setting', label: '设定' },
  { id: 'models', label: '模型选择器' },
  { id: 'delay', label: '延迟发送' },
  { id: 'log', label: 'log' },
  { id: 'other', label: '其他' },
]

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

export function EAgentSettings({ React }) {
  ensureStyle()
  const [activeTab, setActiveTab] = useState('setting')
  const [config, setConfig] = useState(null)
  const [loading, setLoading] = useState(false)
  const [status, setStatus] = useState({ connected: false, bridge: false, eagent: false })
  const [logLines, setLogLines] = useState([])
  const [inputText, setInputText] = useState('')
  const [newSiteId, setNewSiteId] = useState('')
  const [syncResult, setSyncResult] = useState(null)
  const [modelData, setModelData] = useState({ models: [], cliModels: [], activeSite: '' })
  const [modelDraft, setModelDraft] = useState({})
  const logRef = useRef(null)

  useEffect(() => {
    loadConfig()
    loadStatus()
    loadModels()
  }, [])

  async function loadModels() {
    const data = await fetchJson('/models')
    if (data && data.ok) {
      setModelData({
        models: data.models || [],
        cliModels: data.cliModels || [],
        activeSite: data.activeSite || '',
      })
    }
  }

  async function enableModel(id) {
    const data = await fetchJson('/eagent/enable', { method: 'POST', body: { id } })
    if (data.ok) {
      addLog(`已启用模型：${data.site ? data.site.name : id}`)
      await Promise.all([loadModels(), loadConfig(), loadStatus()])
    } else {
      addLog(`启用失败：${data.error}`)
    }
  }

  async function patchModel(id, patch) {
    const data = await fetchJson('/config', { method: 'POST', body: { siteOp: 'upsert', site: { id, ...patch } } })
    if (data.ok) {
      setConfig(data.config)
      await loadModels()
      addLog(`模型设置已保存：${id}`)
    } else {
      addLog(`模型设置保存失败：${data.error}`)
    }
  }

  async function loadConfig() {
    setLoading(true)
    const data = await fetchJson('/config', { method: 'GET' })
    if (data.ok) {
      setConfig(data.config || {})
    }
    setLoading(false)
  }

  async function loadStatus() {
    const data = await fetchJson('/status')
    setStatus({
      connected: data.ok === true,
      bridge: data.ok === true,
      eagent: data.eagent === true,
    })
  }

  async function saveConfig() {
    if (!config) return
    setLoading(true)
    const data = await fetchJson('/config', { method: 'POST', body: config })
    if (data.ok) {
      setConfig(data.config || config)
      addLog('配置已保存')
    } else {
      addLog(`保存失败：${data.error}`)
    }
    setLoading(false)
  }

  async function startEAgent() {
    const data = await fetchJson('/start', { method: 'POST' })
    if (data.ok) {
      addLog(`启动成功：bridge=${data.bridge}, deepseek=${data.deepseek || 'N/A'}`)
      setStatus({ connected: true, bridge: true, eagent: data.eagent })
    } else {
      addLog(`启动失败：${data.error}`)
    }
  }

  async function stopEAgent() {
    const data = await fetchJson('/stop', { method: 'POST' })
    if (data.ok) {
      addLog(`已停止：${data.stopped ? data.stopped.join(', ') : '未知'}`)
      setStatus({ connected: false, bridge: false, eagent: false })
    } else {
      addLog(`停止失败：${data.error}`)
    }
  }

  function addLog(text) {
    const time = new Date().toLocaleTimeString()
    setLogLines(prev => [...prev, `[${time}] ${text}`].slice(-200))
    if (logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight
    }
  }

  async function writeInput() {
    const data = await fetchJson('/sync-input', {
      method: 'POST',
      body: { direction: 'write', text: inputText },
    })
    if (data.ok) {
      addLog(`已写入输入框：${data.written}`)
      setSyncResult(data)
    } else {
      addLog(`写入失败：${data.error}`)
    }
  }

  async function readInput() {
    const data = await fetchJson('/sync-input', { method: 'GET' })
    if (data.ok) {
      setInputText(data.text || '')
      addLog(`读取输入框：${data.text || '(空)'}`)
    } else {
      addLog(`读取失败：${data.error}`)
    }
  }

  async function sendMessage() {
    if (!inputText.trim()) return
    const data = await fetchJson('/send', { method: 'POST', body: { message: inputText } })
    if (data.ok) {
      addLog(`发送成功，回复：${data.reply || ''}`)
    } else {
      addLog(`发送失败：${data.error}`)
    }
  }

  function field(key, label, type = 'text', placeholder) {
    const value = config ? config[key] ?? '' : ''
    return createElement('div', { className: 'eagent-row', key: key },
      createElement('div', { className: 'eagent-label' }, label),
      createElement('input', {
        className: 'eagent-input',
        type,
        value,
        placeholder,
        onChange: (e) => setConfig({ ...config, [key]: e.target.value }),
      })
    )
  }

  function option(value, label) {
    return createElement('option', { value }, label)
  }

  const SITE_FIELD_LABELS = [
    ['kind', '类型 (web/cli)', 'web'],
    ['model', 'CLI 模型 id', 'opencode/deepseek-v4.1-flash-free'],
    ['url', '站点地址', 'https://chat.deepseek.com'],
    ['pageKeyword', '页面关键字', 'deepseek'],
    ['inputSelector', '输入框选择器', 'textarea'],
    ['sendVia', '发送方式 (enter/button)', 'enter'],
    ['sendButtonSelector', '发送按钮选择器', ''],
    ['replySelector', '回复节点选择器', '.ds-message'],
    ['replyDoneSelector', '完成标记选择器', ''],
    ['messageSelector', '消息节点选择器', ''],
    ['userMessageSelector', '用户消息选择器', ''],
    ['generatingSelector', '生成中标记选择器', ''],
  ]

  function activeSiteObj() {
    const sites = (config && Array.isArray(config.sites)) ? config.sites : []
    const id = config ? config.activeSite : ''
    return sites.find(s => s.id === id) || sites[0] || null
  }

  async function doSiteOp(body) {
    const data = await fetchJson('/config', { method: 'POST', body })
    if (data.ok) {
      setConfig(data.config)
      addLog('站点已更新')
    } else {
      addLog(`站点更新失败：${data.error}`)
    }
  }

  function siteRow() {
    const sites = (config && Array.isArray(config.sites)) ? config.sites : []
    const act = activeSiteObj()
    const activeId = act ? act.id : ''
    return createElement('div', { className: 'eagent-section' },
      createElement('div', { className: 'eagent-section-title' }, '网页端站点'),
      createElement('div', { className: 'eagent-section-copy' }, '可桥接多个网页端模型（DeepSeek / ChatGPT / Claude / Gemini / 豆包），切换后新任务生效。'),
      createElement('div', { className: 'eagent-row' },
        createElement('div', { className: 'eagent-label' }, '当前站点'),
        createElement('select', {
          className: 'eagent-select',
          value: activeId,
          onChange: (e) => doSiteOp({ siteOp: 'activate', id: e.target.value }),
        }, sites.map(s => option(s.id, `${s.name || s.id}${s.id === activeId ? '（当前）' : ''}`)))
      ),
      createElement('div', { className: 'eagent-row' },
        createElement('div', { className: 'eagent-label' }, '新增站点'),
        createElement('input', {
          className: 'eagent-input',
          value: newSiteId,
          placeholder: '输入站点 id，如 chatgpt',
          onChange: (e) => setNewSiteId(e.target.value),
        }),
        createElement('button', {
          className: 'eagent-btn',
          onClick: () => {
            const id = (newSiteId || '').trim()
            if (!id) { addLog('请先输入站点 id'); return }
            doSiteOp({ siteOp: 'upsert', site: { id, name: id } })
          },
        }, '新增'),
        createElement('button', {
          className: 'eagent-btn',
          onClick: () => {
            if (!activeId) return
            doSiteOp({ siteOp: 'remove', id: activeId })
          },
        }, '删除当前')
      ),
      act ? createElement('div', { className: 'eagent-section' },
        createElement('div', { className: 'eagent-section-copy' }, `编辑站点：${act.name || act.id}`),
        SITE_FIELD_LABELS.map(([k, label, ph]) => createElement('div', { className: 'eagent-row', key: k },
          createElement('div', { className: 'eagent-label' }, label),
          createElement('input', {
            className: 'eagent-input',
            key: `${act.id}:${k}`,
            defaultValue: act[k] ?? '',
            placeholder: ph,
            onBlur: (e) => {
              const v = e.target.value
              if (v === (act[k] ?? '')) return
              doSiteOp({ siteOp: 'upsert', site: { ...act, [k]: v } })
            },
          })
        )),
        // TRANSLATE_ZH2EN_V1：按站点开关「中文自动转英文再发送」
        createElement('div', { className: 'eagent-row', style: { marginTop: 4 } },
          createElement('div', { className: 'eagent-label' }, '中文自动转英文'),
          createElement('input', {
            type: 'checkbox',
            key: `${act.id}:translateToEnglish`,
            checked: act.translateToEnglish === true,
            style: { width: 18, height: 18 },
            onChange: (e) => doSiteOp({ siteOp: 'upsert', site: { ...act, translateToEnglish: e.target.checked } }),
          }),
          createElement('div', { className: 'eagent-section-copy', style: { margin: 0, flex: 1 } },
            '打开后，发给这个站点的中文会先自动翻成英文，再写进网页输入框（适合 ChatGPT / Claude 这类英文站）；关掉就按原文发送。')
        )
      ) : null
    )
  }

  const tabContent = {
    models: createElement('div', { className: 'eagent-panel' },
      createElement('div', { className: 'eagent-section' },
        createElement('div', { className: 'eagent-section-title' }, '模型选择器'),
        createElement('div', { className: 'eagent-section-copy' },
          '这里列出的模型会出现在聊天输入区的「模型」下拉里。点 DSH 的模型选择器或这个下拉，会自动启用 EAgent。网页站点与 opencode 终端共用同一套工具协议、上下文与多会话机制。'),
        createElement('datalist', { id: 'eagent-cli-models' },
          (modelData.cliModels || []).map((m) => createElement('option', { key: m, value: m }))
        ),
        (modelData.models || []).map((m) => createElement('div', { className: 'eagent-row', key: m.id },
          createElement('div', { className: 'eagent-label' }, `${m.kind === 'cli' ? '⌨' : '🌐'} ${m.name}`),
          createElement('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 } },
            createElement('input', {
              type: 'checkbox',
              defaultChecked: m.visibleInSelector !== false,
              onChange: (e) => patchModel(m.id, { visibleInSelector: e.target.checked }),
            }), '显示在下拉'
          ),
          createElement('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 } },
            createElement('input', {
              type: 'checkbox',
              defaultChecked: m.enabled !== false,
              onChange: (e) => patchModel(m.id, { enabled: e.target.checked }),
            }), '启用'
          ),
          m.kind === 'cli' && createElement('input', {
            className: 'eagent-input',
            style: { minWidth: 220 },
            list: 'eagent-cli-models',
            defaultValue: modelDraft[m.id] ?? m.model ?? '',
            placeholder: 'opencode/deepseek-v4.1-flash-free',
            onBlur: (e) => {
              const v = e.target.value.trim()
              setModelDraft((prev) => ({ ...prev, [m.id]: v }))
              if (v !== (m.model || '')) patchModel(m.id, { model: v })
            },
          }),
          createElement('button', {
            className: `eagent-btn ${m.id === modelData.activeSite ? '' : 'eagent-btn-primary'}`,
            onClick: () => enableModel(m.id),
          }, m.id === modelData.activeSite ? '当前模型' : '启用')
        )),
        createElement('div', { className: 'eagent-row', style: { marginTop: 8 } },
          createElement('button', { className: 'eagent-btn', onClick: loadModels }, '刷新列表')
        )
      ),
      createElement('div', { className: 'eagent-section' },
        createElement('div', { className: 'eagent-section-title' }, '多对话'),
        createElement('div', { className: 'eagent-section-copy' },
          '每个 DSH 会话各自绑定一个模型会话（网页页面或 opencode session），可以同时用不同模型跑不同任务，互不覆盖。会话数可在输入区徽标查看。')
      )
    ),
    setting: createElement('div', { className: 'eagent-panel' },
      createElement('div', { className: 'eagent-section' },
        createElement('div', { className: 'eagent-section-title' }, 'CDP 桥接设定'),
        createElement('div', { className: 'eagent-section-copy' }, 'Edge 浏览器需以远程调试端口启动（默认 9222）。'),
        field('cdpPort', 'CDP 调试端口', 'number', '9222'),
        siteRow()
      ),
      createElement('div', { className: 'eagent-section' },
        createElement('div', { className: 'eagent-section-title' }, '发送设定'),
        createElement('div', { className: 'eagent-section-copy' }, '选择发送方式及回复检测规则。'),
        createElement('div', { className: 'eagent-row' },
          createElement('div', { className: 'eagent-label' }, '发送方式'),
          createElement('select', {
            className: 'eagent-select',
            value: config ? config.sendVia ?? 'enter' : 'enter',
            onChange: (e) => setConfig({ ...config, sendVia: e.target.value }),
          },
            option('enter', '回车发送'),
            option('button', '点击按钮')
          )
        ),
        (config && config.sendVia === 'button') && field('sendButtonSelector', '发送按钮选择器', 'text', ''),
        field('replySelector', '回复节点选择器', 'text', '.ds-message'),
        field('replyDoneSelector', '完成标记选择器', 'text', ''),
        field('pollIntervalMs', '轮询间隔 (ms)', 'number', '800'),
        field('replyTimeoutMs', '回复超时 (ms)', 'number', '120000')
      ),
      createElement('div', { className: 'eagent-row', style: { marginTop: 16 } },
        createElement('button', {
          className: 'eagent-btn eagent-btn-primary',
          disabled: loading,
          onClick: saveConfig,
        }, loading ? '保存中...' : '保存设定')
      )
    ),
    delay: createElement('div', { className: 'eagent-panel' },
      createElement('div', { className: 'eagent-section' },
        createElement('div', { className: 'eagent-section-title' }, '延迟发送设定'),
        createElement('div', { className: 'eagent-section-copy' }, '设置发送前的延迟时间，避免输入过快。'),
        field('pollIntervalMs', '发送轮询间隔 (ms)', 'number', '800'),
        field('replyTimeoutMs', '等待回复超时 (ms)', 'number', '120000')
      ),
      createElement('div', { className: 'eagent-section' },
        createElement('div', { className: 'eagent-section-title' }, '输入同步'),
        createElement('div', { className: 'eagent-section-copy' }, '将 DSH 输入框内容同步到 EAgent 网页，或从网页读取。'),
        createElement('div', { className: 'eagent-row', style: { gap: 8 } },
          createElement('input', {
            className: 'eagent-input',
            value: inputText,
            placeholder: '输入要同步的文本...',
            onChange: (e) => setInputText(e.target.value),
          }),
          createElement('button', { className: 'eagent-btn eagent-btn-primary', onClick: writeInput }, '写入网页'),
          createElement('button', { className: 'eagent-btn', onClick: readInput }, '从网页读取'),
          createElement('button', { className: 'eagent-btn', onClick: sendMessage }, '发送消息')
        ),
        syncResult && createElement('div', { className: 'eagent-section-copy', style: { marginTop: 8, color: '#2563eb' } },
          `同步结果：${JSON.stringify(syncResult)}`)
      )
    ),
    log: createElement('div', { className: 'eagent-panel' },
      createElement('div', { className: 'eagent-section' },
        createElement('div', { className: 'eagent-section-title' }, '运行日志'),
        createElement('div', { className: 'eagent-section-copy' }, '显示 EAgent 桥接服务的运行日志。'),
        createElement('div', { className: 'eagent-log', ref: logRef },
          logLines.join('\n') || '(暂无日志)'
        ),
        createElement('div', { className: 'eagent-row', style: { marginTop: 8 } },
          createElement('button', { className: 'eagent-btn', onClick: () => setLogLines([]) }, '清空日志'),
          createElement('button', { className: 'eagent-btn', onClick: loadStatus }, '刷新状态')
        )
      )
    ),
    other: createElement('div', { className: 'eagent-panel' },
      createElement('div', { className: 'eagent-section' },
        createElement('div', { className: 'eagent-section-title' }, '程序与网页设定'),
        createElement('div', { className: 'eagent-section-copy' }, '配置 EAgent 程序路径与 HTTP bridge 地址；网页站点地址请在「设定」标签页的站点编辑区维护。'),
        field('eagentExe', 'EAgent 程序路径', 'text', ''),
        field('bridgeUrl', 'HTTP bridge 地址', 'text', 'http://127.0.0.1:8788')
      ),
      createElement('div', { className: 'eagent-section' },
        createElement('div', { className: 'eagent-section-title' }, '一键启动'),
        createElement('div', { className: 'eagent-section-copy' }, '同时启动 EAgent 程序与 DeepSeek 网页，并启动 HTTP bridge（端口 8788）。'),
        createElement('div', { className: 'eagent-row', style: { gap: 8 } },
          createElement('button', {
            className: 'eagent-btn eagent-btn-primary',
            disabled: loading,
            onClick: startEAgent,
          }, loading ? '启动中...' : status.connected ? '已启动' : '启动 EAgent + 网页'),
          createElement('button', {
            className: 'eagent-btn eagent-btn-danger',
            disabled: loading,
            onClick: () => {
              if (!status.connected) {
                addLog('尚未启动，无需停止')
                return
              }
              stopEAgent()
            },
          }, '退出连接')
        )
      ),
      createElement('div', { className: 'eagent-section' },
        createElement('div', { className: 'eagent-section-title' }, '连接状态'),
        createElement('div', { className: 'eagent-row' },
          createElement('div', { className: 'eagent-label' }, 'HTTP Bridge'),
          createElement('span', { className: `eagent-badge ${status.bridge ? 'eagent-badge-ok' : 'eagent-badge-bad'}` },
            status.bridge ? '监听 8788' : '未启动'
          )
        ),
        createElement('div', { className: 'eagent-row' },
          createElement('div', { className: 'eagent-label' }, 'EAgent 程序'),
          createElement('span', { className: `eagent-badge ${status.eagent ? 'eagent-badge-ok' : 'eagent-badge-bad'}` },
            status.eagent ? '运行中' : '未运行'
          )
        ),
        createElement('div', { className: 'eagent-row' },
          createElement('div', { className: 'eagent-label' }, '网页端站点'),
          createElement('span', { className: `eagent-badge ${status.connected ? 'eagent-badge-ok' : 'eagent-badge-bad'}` },
            status.connected ? '已连接' : '未连接'
          )
        )
      )
    ),
  }

  return createElement('div', { className: 'eagent-root' },
    createElement('div', { className: 'eagent-tabs' },
      TABS.map(tab => createElement('button', {
        key: tab.id,
        className: `eagent-tab ${activeTab === tab.id ? 'active' : ''}`,
        onClick: () => setActiveTab(tab.id),
      }, tab.label))
    ),
    tabContent[activeTab]
  )
}
