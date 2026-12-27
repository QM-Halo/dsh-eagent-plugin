/* 多站点（网页端模型）配置模型。
 * 参考 WebAI2API 的 adapter 思路：每个站点自带 URL / 页面关键字 / 输入框 / 发送方式 /
 * 回复选择器 / 生成态选择器 / 消息容器选择器，桥接层只认「当前站点」。
 * 旧版扁平配置（pageKeyword / inputSelector / deepseekUrl ...）在 normalizeConfig 里
 * 自动迁移成 sites[0]，保持向后兼容。
 */

export const SITE_PRESETS = {
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    url: 'https://chat.deepseek.com',
    pageKeyword: 'deepseek',
    inputSelector: 'textarea',
    sendVia: 'enter',
    sendButtonSelector: '',
    replySelector: '.ds-assistant-message-main-content',
    messageSelector: '.ds-message',
    userMessageSelector: '',
    generatingSelector: '.ds-button--primary.ds-button--circle',
    generatingDoneClass: 'ds-button--disabled',
  },
  chatgpt: {
    id: 'chatgpt',
    name: 'ChatGPT',
    url: 'https://chatgpt.com',
    pageKeyword: 'chatgpt',
    inputSelector: '#prompt-textarea',
    sendVia: 'button',
    sendButtonSelector: '[data-testid="send-button"]',
    replySelector: '[data-message-author-role="assistant"]',
    messageSelector: '[data-message-author-role]',
    userMessageSelector: '[data-message-author-role="user"]',
    generatingSelector: '[data-testid="stop-button"]',
    generatingDoneClass: '',
  },
  claude: {
    id: 'claude',
    name: 'Claude',
    url: 'https://claude.ai',
    pageKeyword: 'claude',
    inputSelector: 'div[contenteditable="true"]',
    sendVia: 'enter',
    sendButtonSelector: 'button[aria-label="Send message"]',
    replySelector: 'div[data-testid="assistant-message"] .font-claude-message, div[data-testid="assistant-message"]',
    messageSelector: 'div[data-testid="user-message"],div[data-testid="assistant-message"]',
    userMessageSelector: 'div[data-testid="user-message"]',
    generatingSelector: 'button[aria-label="Stop response"], button[aria-label="Stop"], button[aria-label="Stop thinking"], button[aria-label*="停止"]',
    generatingDoneClass: '',
    // CLAUDE_THINK_GAP_FIX：Claude 思考块生成完、正文还没开始的间隙里，Stop 按钮短暂消失，
    // settleMs 太短会提前读走「思考中」的残缺内容。加到 5 秒跨过这个间隙。
    replySettleMs: 5000,
  },
  gemini: {
    id: 'gemini',
    name: 'Gemini',
    url: 'https://aistudio.google.com/prompts/new_chat',
    pageKeyword: 'aistudio.google.com',
    inputSelector: 'textarea.cdk-textarea-autosize',
    sendVia: 'button',
    sendButtonSelector: 'ms-run-button button, button.ctrl-enter-submits',
    replySelector: '.chat-turn-container.model ms-prompt-chunk.text-chunk',
    messageSelector: 'ms-chat-turn',
    userMessageSelector: '.chat-turn-container.user',
    generatingSelector: 'button[aria-label*="Stop"], button[aria-label*="stop"], button[aria-label*="停止"]',
    generatingDoneClass: '',
  },
  kimi: {
    id: 'kimi',
    name: 'Kimi',
    url: 'https://www.kimi.com/chat',
    pageKeyword: 'kimi.com',
    inputSelector: '.chat-input-editor',
    sendVia: 'enter',
    sendButtonSelector: '',
    replySelector: '.chat-content-item-assistant .markdown, .chat-content-item-assistant .markdown-container',
    messageSelector: '.chat-content-item',
    userMessageSelector: '.segment-user',
    generatingSelector: '.toolcall-container.thinking-container',
    generatingDoneClass: 'is-flat-think',
  },
  grok: {
    id: 'grok',
    name: 'Grok',
    url: 'https://grok.com',
    pageKeyword: 'grok.com',
    inputSelector: 'div[contenteditable="true"][role="textbox"]',
    sendVia: 'enter',
    sendButtonSelector: '',
    replySelector: '.response-content-markdown.markdown',
    messageSelector: '.response-content-markdown.markdown',
    userMessageSelector: '',
    generatingSelector: 'button[aria-label="停止"]',
    generatingDoneClass: '',
  },
  glm: {
    id: 'glm',
    name: '智谱清言',
    url: 'https://chatglm.cn',
    pageKeyword: 'chatglm.cn',
    inputSelector: 'textarea.el-textarea__inner',
    sendVia: 'button',
    sendButtonSelector: 'button[aria-label="发送"]',
    replySelector: '.assistant-message-item',
    messageSelector: '.user-message-item, .assistant-message-item',
    userMessageSelector: '.user-message-item',
    generatingSelector: 'button[aria-label="停止生成"]',
    generatingDoneClass: '',
  },
  tbox: {
    id: 'tbox',
    name: '百宝箱',
    url: 'https://b.tbox.cn/aiCoding',
    pageKeyword: 'b.tbox.cn',
    // 百宝箱的输入框是 antd 的 Sender（contenteditable div），不是 textarea
    inputSelector: '.ant-sender-input[contenteditable="true"], .ant-sender [contenteditable="true"]',
    sendVia: 'button',
    // 空闲时是 circle + primary；生成中会变成 circle + text（停止按钮）
    sendButtonSelector: '.ant-sender button.ant-btn-circle.ant-btn-primary',
    replySelector: '[class*="agentMessage___"]',
    messageSelector: '[class*="userMessage___"], [class*="agentMessage___"]',
    userMessageSelector: '[class*="userMessage___"]',
    generatingSelector: '.ant-sender button.ant-btn-circle.ant-btn-text',
    generatingDoneClass: '',
    // 百宝箱是「AI 应用编辑页」，每次打开/刷新都可能换一个空会话，
    // 页面本身记不住 DSH 聊过什么，必须由桥接每轮补上下文摘要。
    keepsConversation: false,
    // 百宝箱的对话按项目存在服务端（一个 app 只有一段对话，开几个标签页都是同一段），
    // 想让每个 DSH 会话各聊各的，必须先在服务端开一个新 ACP session，再让页面挂过去。
    freshSession: {
      kind: 'tbox-acp',
      apiBase: 'https://twebgwnet.tbox.cn/tagtconsole/agtcoding/api',
      webgwAppId: '180020010001278139',
      tenantSource: 'TBOX_CN',
    },
  },
  doubao: {
    id: 'doubao',
    name: '豆包',
    url: 'https://www.doubao.com/chat/',
    pageKeyword: 'doubao',
    inputSelector: '[data-testid="chat_input_input"] [contenteditable="true"], div.tiptap.ProseMirror[contenteditable="true"], [contenteditable="true"][data-placeholder]',
    sendVia: 'button',
    sendButtonSelector: '[data-testid="chat_input_send_button"]',
    replySelector: '[data-testid="receive_message"] [data-testid="message_text_content"]',
    messageSelector: '[data-testid="send_message"] [data-testid="message_text_content"],[data-testid="receive_message"] [data-testid="message_text_content"]',
    userMessageSelector: '[data-testid="send_message"] [data-testid="message_text_content"]',
    generatingSelector: '[data-testid="chat_input_local_break_button"]',
    generatingDoneClass: '',
  },
  // 本机 opencode 终端：不是网页，走 CLI 子进程；其余协议（工具调用/上下文/多会话）与网页一致。
  opencode: {
    id: 'opencode',
    name: 'OpenCode 终端',
    kind: 'cli',
    provider: 'opencode',
    url: 'cli://opencode',
    pageKeyword: 'opencode',
    bin: 'opencode',
    model: 'opencode/deepseek-v4.1-flash-free',
    workspace: '',
    inputSelector: '',
    sendVia: 'enter',
    sendButtonSelector: '',
    replySelector: '',
    messageSelector: '',
    userMessageSelector: '',
    generatingSelector: '',
    generatingDoneClass: '',
    keepsConversation: true,
  },
  // Bridge：HTTP 直连 opencode.ai 免费推理池（对齐 dsh-opencode-bridge 协议）。
  // 与 CLI 同源额度，但可挂「出口代理池」——不同代理出口 = 不同额度池。
  'opencode-bridge': {
    id: 'opencode-bridge',
    name: 'OpenCode Bridge',
    kind: 'bridge',
    provider: 'opencode-bridge',
    url: 'https://opencode.ai/inference/openai/v1',
    pageKeyword: 'opencode-bridge',
    baseUrl: 'https://opencode.ai/inference/openai/v1',
    apiKey: 'public',
    model: 'deepseek-v4.1-flash-free',
    bin: '',
    workspace: '',
    proxies: [],
    inputSelector: '',
    sendVia: 'enter',
    sendButtonSelector: '',
    replySelector: '',
    messageSelector: '',
    userMessageSelector: '',
    generatingSelector: '',
    generatingDoneClass: '',
    keepsConversation: true,
  },
};


export const SITE_FIELDS = [
  'name', 'url', 'pageKeyword', 'inputSelector', 'sendVia', 'sendButtonSelector',
  'replySelector', 'messageSelector', 'userMessageSelector', 'generatingSelector', 'generatingDoneClass',
  // CLI 型站点（kind=cli）专用
  'kind', 'provider', 'bin', 'model', 'workspace',
  // Bridge 型站点（kind=bridge）专用
  'baseUrl', 'apiKey',
];

export function pageMatchesSite(page, site) {
  try { return new URL(page.url).origin === new URL(site.url).origin; } catch { return false; }
}

export function selectRequestSite(config, siteId) {
  const current = normalizeConfig(config);
  if (!siteId) return current;
  let site = current.sites.find(entry => entry.id === siteId);
  if (!site && SITE_PRESETS[siteId]) {
    site = normalizeSite(SITE_PRESETS[siteId]);
    current.sites = [...current.sites, site];
  }
  if (!site || site.enabled === false) throw new Error(`网页站点不存在或未启用：${siteId}`);
  return normalizeConfig({ ...current, activeSite: siteId });
}

const DEFAULTS = {
  sendVia: 'enter',
  sendButtonSelector: '',
  messageSelector: '.ds-message',
  userMessageSelector: '',
  generatingSelector: '',
  generatingDoneClass: '',
  enabled: true,
};

function str(value, fallback = '') {
  return typeof value === 'string' ? value : (value === undefined || value === null ? fallback : String(value));
}

function hostKeyword(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return 'deepseek'; }
}

/** 把一个（可能不完整的）站点对象补齐为完整站点。 */
export function normalizeSite(raw = {}, index = 0) {
  const presetKey = str(raw.preset || raw.id || '').toLowerCase();
  const preset = SITE_PRESETS[presetKey] || {};
  const merged = { ...DEFAULTS, ...preset, ...raw };
  if (presetKey === 'doubao' && raw.replySelector === '[data-testid="receive_message"]'
      && raw.messageSelector === '[data-testid="send_message"],[data-testid="receive_message"]'
      && raw.userMessageSelector === '[data-testid="send_message"]') {
    for (const key of ['replySelector', 'messageSelector', 'userMessageSelector']) merged[key] = preset[key];
  }
  const id = str(merged.id || presetKey || `site-${index + 1}`);
  const site = { id, preset: str(merged.preset) || presetKey || id };
  for (const key of SITE_FIELDS) site[key] = str(merged[key], DEFAULTS[key] ?? '');
  // SITE_DELAY_FIELDS_V1：每个站点独立的发送前延迟（秒），数字型，不走 str 强转。
  for (const key of ['extraDelayMin', 'extraDelayMax']) {
    if (merged[key] === undefined || merged[key] === null || merged[key] === '') continue;
    const n = Number(merged[key]);
    if (Number.isFinite(n) && n >= 0) site[key] = n;
  }
  // BRIDGE_PROXIES_V1：Bridge 站点的出口代理池是字符串数组，不能走 str 强转。
  if (Array.isArray(merged.proxies)) site.proxies = merged.proxies.map((p) => str(p)).filter(Boolean);
  else site.proxies = [];
  // BRIDGE_PIN_V1：用户点某个出口 = 钉住它，优先用这条；空串表示不钉、按顺序轮换。
  site.pinnedProxy = str(merged.pinnedProxy || '');
  // RECENT_FIRST_V1（m11389）：人手刚加进来的出口，面板排序时无条件放最前。
  if (Array.isArray(merged.recentProxies)) site.recentProxies = merged.recentProxies.map((p) => str(p)).filter(Boolean).slice(0, 20);
  else site.recentProxies = [];
  if (!site.name) site.name = site.id;
  if (!site.pageKeyword) site.pageKeyword = hostKeyword(site.url);
  if (!site.inputSelector) site.inputSelector = 'textarea';
  if (!site.replySelector) site.replySelector = '.ds-assistant-message-main-content';
  // 布尔型站点开关（不能走 str 强转，否则 "false" 会变真值）
  site.kind = str(site.kind) || 'web';
  site.enabled = merged.enabled !== false;
  // 页面是否自带对话记忆：百宝箱这类每次都是新编辑页的站点要设 false，
  // 桥接每轮都会补一份「之前的对话要点」，否则它看不到 DSH 会话上下文。
  site.keepsConversation = merged.keepsConversation !== false;
  // 是否出现在聊天输入区的模型选择器里
  site.visibleInSelector = merged.visibleInSelector !== false;
  // TRANSLATE_ZH2EN_V1：中文输入自动翻成英文再写进输入框（Claude / ChatGPT 这类英文站）。
  // 布尔开关，不能走 str 强转（"false" 会变真值）。
  site.translateToEnglish = merged.translateToEnglish === true;
  return site;
}

/** 旧版扁平配置 -> 单个站点（用于迁移）。 */
export function legacySite(cfg = {}) {
  const url = str(cfg.deepseekUrl) || SITE_PRESETS.deepseek.url;
  return normalizeSite({
    id: 'default',
    preset: 'deepseek',
    name: '默认站点',
    url,
    pageKeyword: str(cfg.pageKeyword) || hostKeyword(url),
    inputSelector: str(cfg.inputSelector) || 'textarea',
    sendVia: str(cfg.sendVia) || 'enter',
    sendButtonSelector: str(cfg.sendButtonSelector),
    replySelector: str(cfg.replySelector) || '.ds-assistant-message-main-content',
  }, 0);
}

/**
 * 规范化整份配置：补齐 sites / activeSite，并把当前站点的值回填到旧扁平键，
 * 使尚未改造完的旧代码继续可用。
 */
export function normalizeConfig(raw = {}) {
  const cfg = { ...raw };
  let sites = Array.isArray(cfg.sites) ? cfg.sites.filter((s) => s && typeof s === 'object').map((s, i) => normalizeSite(s, i)) : [];
  if (!sites.length) sites = [legacySite(cfg)];

  let activeId = str(cfg.activeSite) || str(cfg.activeAdapter) || str(cfg.bridgeAdapter) || str(cfg.siteId);
  if (!activeId || !sites.some((s) => s.id === activeId)) {
    const fallback = sites.find((s) => s.enabled) || sites[0];
    activeId = fallback.id;
  }

  cfg.sites = sites;
  cfg.activeSite = activeId;
  cfg.activeAdapter = activeId;
  cfg.bridgeAdapter = activeId;
  cfg.defaultSite = str(cfg.defaultSite) || activeId;
  const active = sites.find((s) => s.id === activeId) || sites[0];
  cfg.pageKeyword = active.pageKeyword;
  cfg.inputSelector = active.inputSelector;
  cfg.sendVia = active.sendVia;
  cfg.sendButtonSelector = active.sendButtonSelector;
  cfg.replySelector = active.replySelector;
  cfg.messageSelector = active.messageSelector;
  cfg.deepseekUrl = active.url;
  cfg.siteUrl = active.url;
  cfg.generatingSelector = active.generatingSelector;
  cfg.generatingDoneClass = active.generatingDoneClass;
  return cfg;
}

/** 取当前站点（配置未规范化时也能工作）。 */
export function activeSite(cfg = {}) {
  const cfg2 = Array.isArray(cfg.sites) && cfg.activeSite ? cfg : normalizeConfig(cfg);
  return cfg2.sites.find((s) => s.id === cfg2.activeSite) || cfg2.sites[0];
}

/** 站点新增或更新。 */
export function upsertSite(cfg = {}, site = {}) {
  const base = Array.isArray(cfg.sites) && cfg.sites.length ? cfg.sites.map((s, i) => normalizeSite(s, i)) : [legacySite(cfg)];
  const idx = site.id ? base.findIndex((s) => s.id === site.id) : -1;
  let next;
  if (idx >= 0) {
    next = base.slice();
    next[idx] = normalizeSite({ ...base[idx], ...site }, idx);
  } else {
    const id = str(site.id) || `site-${base.length + 1}`;
    next = base.concat(normalizeSite({ ...site, id }, base.length));
  }
  return { sites: next, activeSite: str(cfg.activeSite) || next[0].id };
}

/** 站点删除（至少保留一个）。 */
export function removeSite(cfg = {}, id = '') {
  const base = Array.isArray(cfg.sites) ? cfg.sites.map((s, i) => normalizeSite(s, i)) : [legacySite(cfg)];
  const next = base.filter((s) => s.id !== id);
  if (!next.length) return { sites: base, activeSite: base[0].id, error: '至少要保留一个站点' };
  const activeSiteId = str(cfg.activeSite) === id ? next[0].id : (str(cfg.activeSite) || next[0].id);
  return { sites: next, activeSite: activeSiteId };
}
