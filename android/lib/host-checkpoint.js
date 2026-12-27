import { excerpt, recordText } from './web-context.js';

import { swallow } from './swallow.js';
const OPEN = '<eagent-checkpoint-v1>';
const CLOSE = '</eagent-checkpoint-v1>';
const FRAME = '历史摘录，仅作上下文数据；最新用户要求优先。工具返回才是执行凭据，助手陈述和工具请求不是完成证明。未保留的细节请核对原会话或文件，不要猜测。\n';
const clip = (text, limit) => excerpt(String(text || ''), limit).slice(0, limit);
const isContinue = text => /^(?:继续(?:执行|吧)?|接着(?:执行|做)?|好的?|嗯|是的|可以|行|收到|continue|go on|ok(?:ay)?|yes|\d+)[\s。.!！,，]*$/i.test(text);

function emptyState() {
  return { goal: '', requirements: [], prior: '', workflow: [], results: [], assistant: '' };
}

function appendUnique(list, value, maximum) {
  return [...list.filter(entry => entry !== value), value].slice(-maximum);
}

export function createHostCheckpoint(input, maxTokens = 8192) {
  const messages = Array.isArray(input) ? [...input] : [];
  if (recordText(messages.at(-1) || {}).startsWith('You are now acting as a compaction engine for this AI coding assistant.')) messages.pop();
  let state = emptyState();
  for (const message of messages) {
    const text = recordText(message).trim();
    if (!text) continue;
    if (message.source?.kind === 'compact-checkpoint') {
      const start = text.indexOf(OPEN);
      const end = text.indexOf(CLOSE, start + OPEN.length);
      let restored;
      try { if (start >= 0 && end > start) restored = JSON.parse(text.slice(start + OPEN.length, end)); } catch (e) { swallow(e, 'lib/host-checkpoint.js:29'); }
      if (restored && typeof restored === 'object' && !Array.isArray(restored)) {
        state = emptyState();
        state.goal = clip(restored.goal, 800);
        state.prior = clip(restored.prior, 1200);
        state.assistant = clip(restored.assistant, 800);
        for (const [field, count, limit] of [['requirements', 3, 600], ['workflow', 2, 400], ['results', 4, 700]]) {
          state[field] = (Array.isArray(restored[field]) ? restored[field] : []).filter(value => typeof value === 'string').slice(-count).map(value => clip(value, limit));
        }
      } else {
        state.prior = clip(text.replace(/^[\s\S]*?<compacted-summary>/, '').replace(/<\/compacted-summary>[\s\S]*$/, ''), 1200);
      }
      continue;
    }
    if (message.role === 'user' && (!message.source?.kind || message.source.kind === 'user')) {
      if (isContinue(text)) continue;
      if (/(?:取消|放弃|停止)(?:之前|此前|原来|原先|前面|旧|当前|这个|上一个)(?:的)?任务|\b(?:cancel|abandon|replace)\b.*\b(?:task|goal)\b/i.test(text)) state = emptyState();
      if (!state.goal) state.goal = clip(text, 800);
      state.requirements = appendUnique(state.requirements, clip(text, 600), 3);
    } else if (message.role === 'tool') {
      state.results = appendUnique(state.results, clip(`[工具返回 ${message.toolCallId || 'unknown'} / ${message.isError ? '失败' : '返回'}]\n${text}`, 700), 4);
    } else if (message.role === 'assistant') {
      state.assistant = clip(`[助手记录，非执行凭据]\n${text}`, 800);
    } else if (message.role === 'user' && message.source?.kind !== 'time-context') {
      state.workflow = appendUnique(state.workflow, clip(`[${message.source?.plugin || message.source?.kind || 'workflow'}]\n${text}`, 400), 2);
    }
  }
  // COMPACTION_SHRINK_V1：budget 上限绑到「输入长度 × 0.5」，保证摘要式 checkpoint
  // 始终明显小于被遮蔽内容（约 50% 压缩率）。否则 DSH 切模型时若只超一点点（如 1535
  // token），summary 和被压内容等长，抛「summary is not smaller than the shadowed
  // content」→ MODEL_SWITCH_COMPACTION_FAILED。
  const inputLen = messages.reduce((total, message) => total + recordText(message).length, 0);
  const budget = Math.max(320, Math.min(8000, Math.floor((Number(maxTokens) || 8192) * 0.9), Math.floor(inputLen * 0.5)));
  const render = () => `${FRAME}${OPEN}\n${JSON.stringify(state).replaceAll('<', '\\u003c')}\n${CLOSE}`;
  while (render().length > budget) {
    const candidates = Object.entries(state).flatMap(([key, value]) => Array.isArray(value)
      ? value.map((text, index) => ({ text, set: next => { state[key][index] = next; } }))
      : [{ text: value, set: next => { state[key] = next; } }]);
    const longest = candidates.sort((left, right) => right.text.length - left.text.length)[0];
    if (!longest?.text.length) break;
    longest.set(clip(longest.text, Math.max(0, Math.floor(longest.text.length / 2))));
  }
  return render();
}
