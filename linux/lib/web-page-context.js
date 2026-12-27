import { limitNotice } from './web-context.js';

export function limitExpression() {
  return `(() => {
    const matches = ${limitNotice.toString()};
    return Array.from(document.querySelectorAll('span,p,div,[role="alert"]')).some(element => {
      if (element.children.length || !element.getClientRects().length || element.closest('.ds-markdown,pre,textarea,[contenteditable="true"]')) return false;
      return matches(element.textContent || '');
    });
  })()`;
}

export function snapshotExpression(cfg = {}) {
  const MSG_SEL = JSON.stringify(String(cfg.messageSelector || '.ds-message'));
  const REPLY_SEL = JSON.stringify(String(cfg.replySelector || '.ds-assistant-message-main-content'));
  const USER_SEL = JSON.stringify(String(cfg.userMessageSelector || ''));
  return `(() => ({
    url: location.origin + location.pathname,
    messages: Array.from(document.querySelectorAll(${MSG_SEL})).map(element => ({
      role: ${USER_SEL} ? (element.querySelector(${USER_SEL}) ? 'user' : 'assistant') : (element.querySelector(${REPLY_SEL}) ? 'assistant' : 'user'),
      text: element.innerText || element.textContent || ''
    }))
  }))()`;
}
