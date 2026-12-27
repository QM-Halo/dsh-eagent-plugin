/**
 * dsh-eagent-browser: EAgent 控制面板的浏览器端入口。
 * 直接通过 HTTP fetch 调用 http-bridge.js（端口 8788）的 API，不依赖 MCP 客户端。
 * 注入位置：
 *  - `conversation.input.left`：聊天输入区，显示“连接 EAgent”/“退出连接”按钮
 *  - `settings.section`：设置页，显示设定/延迟发送/log/其他面板
 */
import { EAgentComposerControl } from './composer-control.js';
import { EAgentSettings } from './settings-panel.js';

export const name = 'dsh-eagent-browser';
export const inject = ['slots', 'connection'];

export function apply(ctx) {
  const connection = ctx.get('connection');
  if (!connection) {
    throw new Error('dsh-eagent-browser: connection is unavailable');
  }

  const label = (zhText, enText) => {
    const resolved = ctx.get('locale')?.resolveText?.({ zh: zhText, en: enText });
    return typeof resolved === 'string' && resolved !== '' ? resolved : zhText;
  };

  const React = typeof window !== 'undefined' ? window.React : undefined;
  if (!React) {
    throw new Error('dsh-eagent-browser: window.React is unavailable');
  }

  const injectFace = { React };

  // ---- 聊天输入区控制：连接/退出连接 ----
  ctx.effect(() => ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
    name: 'conversation.input.left',
    id: 'eagent-connect',
    order: 10,
    inject: () => injectFace,
  }, EAgentComposerControl)), 'dsh-eagent: composer control');

  // ---- 设置页面板：设定/延迟发送/log/其他 ----
  ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'eagent-settings',
    order: 130,
    label: () => label('EAgent', 'EAgent'),
    inject: () => injectFace,
  }, EAgentSettings)), 'dsh-eagent: settings section');
}
