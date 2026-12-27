import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { httpJson, listTargets, CdpSession } from './cdp-bridge.js';
import { pageMatchesSite } from './sites.js';

import { swallow } from './swallow.js';
// DESKTOP_UA_ALL_V1：手机 Edge 默认按移动端渲染（client hints 报 mobile:true），
// 只改 UA 字符串不够——chatglm 等服务端还会看 Sec-CH-UA-Mobile 头。
// 这里把 UA 与 client hints 元数据一起覆盖成桌面版，并在导航前就生效。
export const EAGENT_DESKTOP_METADATA = {
  brands: [
    { brand: 'Chromium', version: '131' },
    { brand: 'Microsoft Edge', version: '131' },
    { brand: 'Not_A Brand', version: '24' },
  ],
  fullVersionList: [
    { brand: 'Chromium', version: '131.0.0.0' },
    { brand: 'Microsoft Edge', version: '131.0.0.0' },
    { brand: 'Not_A Brand', version: '24.0.0.0' },
  ],
  fullVersion: '131.0.0.0',
  platform: 'Windows',
  platformVersion: '10.0.0',
  architecture: 'x86',
  model: '',
  mobile: false,
  bitness: '64',
  wow64: false,
};

export async function openSiteShortcut(port, site, overrides = {}) {
  const dependencies = {
    targets: () => listTargets(port),
    version: () => httpJson(`http://127.0.0.1:${port}/json/version`),
    session: address => new CdpSession(address),
    ...overrides,
  };
  const page = (await dependencies.targets()).find(target => target.type === 'page' && pageMatchesSite(target, site));
  const address = page?.webSocketDebuggerUrl || (await dependencies.version()).webSocketDebuggerUrl;
  const session = dependencies.session(address);
  try {
    await session.connect();
    if (page) {
      await session.send('Page.bringToFront');
      return page;
    }
    const result = await session.send('Target.createTarget', { url: site.url, background: false });
    if (!result.targetId) throw new Error('浏览器未返回新网页标识');
    return { id: result.targetId, url: site.url };
  } finally { session.close(); }
}

function diagnostic(error) {
  return [error?.code || error?.cause?.code, error?.message || String(error)].filter(Boolean).join(': ');
}

export async function closeOwnedPage(port, targetId, scope, overrides = {}, cfg = {}) {
  if (!scope.ownedIds.has(targetId) || scope.protectedIds.has(targetId)) return false;
  const dependencies = {
    targets: () => listTargets(port),
    version: () => httpJson(`http://127.0.0.1:${port}/json/version`),
    session: address => new CdpSession(address, { timeoutMs: 5000 }),
    delay,
    ...overrides,
  };
  const target = (await dependencies.targets()).find(page => page.id === targetId && page.type === 'page');
  if (!target) return true;
  const page = dependencies.session(target.webSocketDebuggerUrl);
  try {
    await page.connect();
    const INPUT_SEL = JSON.stringify(String(cfg.inputSelector || 'textarea'));
    const GEN_SEL = JSON.stringify(String(cfg.generatingSelector || '.ds-button--primary.ds-button--circle'));
    const DONE_CLS = JSON.stringify(String(cfg.generatingDoneClass || 'ds-button--disabled'));
    const status = await page.evaluate(`(() => {
      const input = document.querySelector(${INPUT_SEL});
      const button = document.querySelector(${GEN_SEL});
      const doneCls = ${DONE_CLS};
      const disabled = doneCls ? (button ? (button.className || '').toString().indexOf(doneCls) >= 0 : true) : !button;
      const draft = (input ? input.value ?? input.innerText ?? input.textContent ?? '' : '').trim();
      return { draft, generating: !!button && !disabled && !draft };
    })()`);
    if (status.draft || status.generating) return false;
  } finally { page.close(); }
  if (scope.protectedIds.has(targetId)) return false;
  const version = await dependencies.version();
  const browser = dependencies.session(version.webSocketDebuggerUrl);
  try {
    await browser.connect();
    if ((await browser.send('Target.closeTarget', { targetId })).success !== true) return false;
  } finally { browser.close(); }
  for (let attempt = 0; attempt < 6; attempt++) {
    if (!(await dependencies.targets()).some(page => page.id === targetId)) return true;
    await dependencies.delay(150);
  }
  return false;
}

export async function createOwnedPage(port, url, overrides = {}) {
  const dependencies = {
    version: () => httpJson(`http://127.0.0.1:${port}/json/version`),
    targets: () => listTargets(port),
    session: address => new CdpSession(address, { timeoutMs: 5000 }),
    delay,
    ...overrides,
  };
  let browser;
  let failure;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const version = await dependencies.version();
      if (!version.webSocketDebuggerUrl) throw new Error('浏览器未提供 CDP WebSocket 地址');
      browser = dependencies.session(version.webSocketDebuggerUrl);
      await browser.connect();
      failure = null;
      break;
    } catch (error) {
      failure = error;
      browser?.close();
      browser = null;
      if (attempt < 2) await dependencies.delay(200);
    }
  }
  if (!browser) throw new Error(`无法连接浏览器创建网页：${diagnostic(failure)}`);
  const marker = `about:blank#eagent-${randomUUID()}`;
  let targetId;
  let createFailed = false;
  try {
    const result = await browser.send('Target.createTarget', { url: marker, background: true });
    targetId = result.targetId;
    if (!targetId) failure = new Error('浏览器未返回新网页标识');
  } catch (error) { failure = error; createFailed = true; }
  finally { browser.close(); }
  let page;
  // CREATE_TARGET_WINDOW_OPEN_FAST_V1：createTarget 失败（手机 Edge 的 Could not create a Tab）时，
  // marker 页根本不存在，找 page 的 5 次重试纯属白等约 1 秒，直接跳过、立即走下面的 window.open。
  if (!createFailed) for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const targets = await dependencies.targets();
      page = targets.find(target => target.webSocketDebuggerUrl && (targetId ? target.id === targetId : target.url === marker));
      if (page) break;
    } catch (error) { failure ||= error; }
    if (attempt < 4) await dependencies.delay(200);
  }
  // CREATE_TARGET_WINDOW_OPEN_V1：手机 Edge 的 Target.createTarget 完全不可用（Could not create a Tab，
  // 无论前台后台、background true/false 都失败）。改用 window.open 注入（带 userGesture）新建标签页，
  // 这是 Edge 原生行为、不经过 CDP 的 createTarget，能真正「新建」豆包/新站点标签页，而不是覆盖旧页。
  if (!page) {
    const hostTargets = (await dependencies.targets()).filter(t => t.type === 'page' && t.webSocketDebuggerUrl);
    const host = hostTargets[0];
    if (host) {
      const hs = dependencies.session(host.webSocketDebuggerUrl);
      try {
        await hs.connect();
        await hs.send('Runtime.evaluate', { expression: `void window.open(${JSON.stringify(url)}, '_blank')`, userGesture: true, returnByValue: true });
        const before = new Set(hostTargets.map(t => t.id));
        for (let attempt = 0; attempt < 10 && !page; attempt++) {
          await dependencies.delay(300);
          const nowTargets = await dependencies.targets();
          page = nowTargets.find(t => t.type === 'page' && t.webSocketDebuggerUrl && !before.has(t.id)) || null;
        }
      } catch (error) { failure = error; } finally { hs.close(); }
    }
  }
  if (!page) throw new Error(`无法确认新网页已建立：${diagnostic(failure || new Error('新网页未出现在浏览器目标列表'))}`);
  const userAgent = typeof overrides.userAgent === 'string' ? overrides.userAgent.trim() : '';
  const session = dependencies.session(page.webSocketDebuggerUrl);
  let navigated = false;
  let navError;
  try {
    await session.connect();
    // DESKTOP_UA_V1：手机 Edge 默认按移动端渲染，插件的选择器都是桌面版；
    // 建页后、导航前先切桌面 UA 与视口，否则 chatglm 这类站点只给 miniapp 页面。
    if (userAgent) {
      // DESKTOP_UA_V1：手机 Edge 默认按移动端渲染，插件的选择器都是桌面版；
      // 建页后、导航前先切桌面 UA 与视口（含 client hints），否则 chatglm 这类站点只给 miniapp 页面。
      try { await session.send('Emulation.setUserAgentOverride', { userAgent, platform: 'Win32', userAgentMetadata: EAGENT_DESKTOP_METADATA }, 5000); } catch (e) { swallow(e, 'lib/web-page-lifecycle.js:176'); }
      try { await session.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, 5000); } catch (e) { swallow(e, 'lib/web-page-lifecycle.js:177'); }
    }
    // 导航给足时间并重试一次：调试浏览器里攒了七八个聊天页时，
    // Page.navigate 在两三秒内根本排不上队，旧实现的 5 秒超时会让整轮直接判死。
    for (let attempt = 0; attempt < 2 && !navigated; attempt += 1) {
      try {
        if (attempt) await dependencies.delay(800);
        const result = await session.send('Page.navigate', { url }, 25000);
        if (result.errorText) throw new Error(result.errorText);
        navigated = true;
      } catch (error) { navError = error; }
    }
  } catch (error) { navError ||= error; }
  finally { session.close(); }
  if (!navigated) {
    const slow = /超时|timeout|CDP_COMMAND_TIMEOUT/i.test(String((navError && navError.message) || navError));
    throw new Error(`独立网页已建立，但打开网站失败：${diagnostic(navError)}${slow ? '（浏览器标签页太多或主线程卡住，已重试一次仍打不开；请关掉不用的聊天页再试）' : ''}`);
  }
  return { ...page, url };
}

/** 回收同一站点下多余的标签页（历史会话残留），只保留 keepId。 */
export async function reapSitePages(port, site, options = {}) {
  const { keepId = '', protectedIds = new Set(), cfg = {}, max = 8, siteCap = 0, pinnedId = '' } = options;
  let targets = [];
  try { targets = (await listTargets(port)).filter(t => t.type === 'page'); } catch { return 0; }
  const sameSite = targets.filter(t => pageMatchesSite(t, site));
  const stale = sameSite.filter(t => t.id !== keepId && !protectedIds.has(t.id));
  // 硬上限（PAGE_FLOOD_CAP_V1）：同一站点只允许留 siteCap 张标签页。
  // 「最近碰过 2 分钟」只是软保护；超过上限时连刚碰过的也按最旧优先关掉，
  // 否则反复失败/换页会把浏览器堆到打不开新页（实测 6 张 deepseek + 2 张 doubao 就让 Page.navigate 超时）。
  // 超编清理也要放过「别的站点正在用的对话页」：只按 keepId/pinnedId 放行的话，
  // A 站绑定的页面会被 B 站的回收顺手关掉，切回 A 就接不上原对话了。
  const overflow = siteCap > 0 && sameSite.length > siteCap
    ? sameSite.filter(t => t.id !== keepId && t.id !== pinnedId && !protectedIds.has(t.id))
    : [];
  const queue = [];
  const seen = new Set();
  for (const target of [...stale, ...overflow]) {
    if (seen.has(target.id)) continue;
    seen.add(target.id);
    queue.push(target);
  }
  let closed = 0;
  for (const target of queue.slice(0, max)) {
    try {
      const ok = await closeOwnedPage(port, target.id, { ownedIds: new Set([target.id]), protectedIds: new Set() }, {}, cfg);
      if (ok) closed += 1;
    } catch (e) { swallow(e, 'lib/web-page-lifecycle.js:225'); }
  }
  return closed;
}
