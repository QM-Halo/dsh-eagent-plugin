import { setTimeout as delay } from 'node:timers/promises';
import { limitNotice, contextLimitError } from './web-context.js';

// 回复是否以「完整闭合的 eagent_tool 代码块」收尾。
// 为什么需要：模型把动作写成调用块就等于说完了一轮，页面此时已经停止生成；
// 再为「文本是否还在变」等一个 settle 窗口，等于每轮白等 0.7 秒。
// 判据保守：必须是最后一个代码块、语言标记是 eagent/eagent_tool、体内能看出工具名。
function endsWithToolBlock(text) {
  const trimmed = String(text || '').trimEnd();
  const match = /```([^\n`]*)\n([\s\S]*?)```\s*$/.exec(trimmed);
  if (!match) return false;
  if (!/^eagent(?:_tool)?$/i.test(match[1].trim())) return false;
  const body = match[2].trim();
  if (!body) return false;
  return /"?(?:tool|name|toolName|tool_name)"?\s*:/.test(body);
}

export async function waitForWebReply({ read, shouldAbort = () => false, pollIntervalMs = 350, idleTimeoutMs = 180000, maxWaitMs = 900000, stableMs = 2500, settleMs = 1500, confirmGraceMs = 15000, noReplyGraceMs = 25000, onProgress, onWait, now = Date.now, sleep = delay }) {
  const started = now();
  let lastText = '';
  let lastChange = started;
  let lastActivity = started;
  let lastProgress = started;
  let lastWaitNotice = started;
  let sawGenerating = false;
  let supersededSeen = false;
  let idleSince = null;
  let lastSnapshot;
  // 发送确认宽限：15 秒内页面里始终没有「本轮请求标记」，就判定消息没送达。
  // 以前这种情况要干等到 maxWait（4 分 39 秒）才报错，白白烧掉一轮等待。
  let unconfirmedSince = null;
  // 没气泡宽限：页面确实收到了这条消息（marker 在），但一直是「用户消息之后没有任何回答气泡」。
  // 真实现场是 DeepSeek 收到 3.4 万字符的长请求后既不动也不报错，页面上只有用户气泡；
  // 以前这里要死等 idleTimeout（180 秒）× 重试次数，实测烧掉 9 分钟才报「已确认接收但未读取到回复」。
  let confirmedAt = null;
  let headerOnlySince = null;
  const checkAbort = () => {
    if (shouldAbort()) throw Object.assign(new Error('已急停'), { code: 'ABORTED' });
  };
  const timeout = () => {
    const diagnostics = { requestFound: lastSnapshot?.reply?.requestFound ?? null, generating: lastSnapshot?.state?.generating === true, inputChars: lastSnapshot?.state?.inputLen ?? null, replyChars: lastText.length, elapsedMs: now() - started };
    const detail = diagnostics.generating ? '网页仍显示生成中，已达到本次等待时限'
      : diagnostics.requestFound === false ? '网页未确认发送，未找到本轮请求标记'
      : diagnostics.replyChars > 0 ? '只读取到部分回复，未确认完整结束'
      : diagnostics.requestFound === true ? '网页已确认接收，但未读取到回复'
      : '尚未读取到完整回复';
    return Object.assign(new Error(`等待网页完整回复超时：${detail}。未根据不完整回复执行工具；同一请求重试将续读原网页，不重复发送。`), { code: 'WEB_REPLY_TIMEOUT', diagnostics });
  };
  while (now() - started < maxWaitMs) {
    checkAbort();
    await sleep(Math.min(pollIntervalMs, Math.max(0, maxWaitMs - (now() - started))));
    checkAbort();
    const snapshot = await read();
    lastSnapshot = snapshot;
    checkAbort();
    const current = now();
    const reply = snapshot?.reply || {};
    if (reply.superseded && !supersededSeen) {
      // 页面里“看起来像用户发言”的节点出现了：以前这里直接抛错中止整轮，
      // 用户看到的是莫名其妙的「本轮运行失败」。但页面结构（思考气泡/提示条/工具卡片）
      // 经常误判，直接中止的代价比“继续读同一请求的回复”大得多。
      // 现在只记一次观察，继续按正常稳定判据读；真读不到会走超时提示，误差可控。
      supersededSeen = true;
      onWait?.({ superseded: true, chars: (reply.text || '').length, elapsedMs: current - started, generating: snapshot?.state?.generating === true });
    }
    const text = reply.text || '';
    // HEADER_ONLY_REJECT_V1：网页偶尔只渲染出一行「#### ChatGPT 说：ChatGPT」这种抬头，
    // 正文还没长出来。以前这条被当成完整回复返回，DSH 侧看到的就是一句空话（实测多次）。
    // 这里把它当「还没回复」继续等；等 20 秒还是只有抬头就快速判死，交给上层换对话重发。
    const core = text.replace(/^[\s#>*·\-]+/, '').replace(/[\s#>*·\-]+$/, '');
    const headerOnly = !!core && !core.includes('\n') && /^[^\n]{0,24}说[：:][^\n]{0,24}$/.test(core);
    if (headerOnly) {
      if (headerOnlySince === null) headerOnlySince = current;
      else if (current - headerOnlySince >= 20000) {
        throw Object.assign(new Error('网页只渲染出一行标题（例如「ChatGPT 说：ChatGPT」），正文一直没有出现，已换新对话重发本轮。'), {
          code: 'WEB_HEADER_ONLY',
          diagnostics: { headerOnly: core.slice(0, 60), elapsedMs: current - started },
        });
      }
      if (current - lastActivity >= idleTimeoutMs) throw timeout();
      continue;
    }
    headerOnlySince = null;
    if (snapshot?.limit || limitNotice(text)) throw contextLimitError();
    if (text && text !== lastText) {
      lastText = text;
      lastChange = current;
      lastActivity = current;
      if (current - lastProgress >= 5000) {
        onProgress?.(text.length);
        lastProgress = current;
      }
    }
    const generating = snapshot?.state?.generating === true;
    const busy = snapshot?.state?.busy === true;
    if (reply.requestFound === false) {
      // CONFIRM_ON_GENERATING_V1：网页「正在生成/思考中」（generating || busy）本身就证明消息
      // 已经送达——模型已经在处理这条消息了。此时 requestFound 仍为 false 只是 marker 没被
      // replyExpr 扫到（长文本走附件 / 站点把 marker 拆进不同文本节点 / 思考气泡遮挡 / 输入框
      // 未清空前的渲染延迟），绝不能据此判「没接收」然后换页重发——那会打断正在进行的思考，
      // 还会在输入框重复输入任务、重复挂附件。宁可多等，绝不误判换页。
      if (generating || busy) {
        unconfirmedSince = null;
        if (confirmedAt === null) confirmedAt = current;
      } else if (unconfirmedSince === null) {
        unconfirmedSince = current;
      } else if (current - unconfirmedSince >= confirmGraceMs) {
        throw Object.assign(new Error(`网页没有接收这条消息（${Math.round((current - unconfirmedSince) / 1000)} 秒内页面上没出现本轮请求标记），可以安全重发。`), {
          code: 'WEB_REQUEST_NOT_CONFIRMED',
          diagnostics: { generating, inputChars: snapshot?.state?.inputLen ?? null, elapsedMs: current - started },
        });
      }
    } else {
      unconfirmedSince = null;
      if (confirmedAt === null) confirmedAt = current;
    }
    if (current - started >= idleTimeoutMs && current - lastWaitNotice >= 30000) {
      onWait?.({ chars: text.length, elapsedMs: current - started, generating });
      lastWaitNotice = current;
    }
    // THINKING_GRACE_V1：busy（思考中/正在生成占位，可能没有 Stop 按钮）也纳入「不超时」保护。
    // 长任务里网页模型会思考很久，思考期间不该因为「没识别到生成按钮」被误判超时。
    if (generating || busy) {
      sawGenerating = true;
      lastActivity = current;
      idleSince = null;
      continue;
    }
    if (idleSince === null) idleSince = current;
    // 收了消息、但一直没长出回答气泡：快速判死，交给上层换对话重发。
    // 三个条件缺一不可：明确知道 marker 之后助手节点数为 0（不是读不到、是根本没有）、
    // 页面不忙（没有生成按钮/思考中提示）、正文一个字都没有。
    if (reply.afterCount === 0 && !text && snapshot?.state?.busy !== true && confirmedAt !== null && current - confirmedAt >= noReplyGraceMs) {
      const waited = Math.round((current - confirmedAt) / 1000);
      throw Object.assign(new Error(`网页收了这条消息，但 ${waited} 秒内一直没有出现回答（页面空闲、用户消息后面没有回复气泡），已停止死等。`), {
        code: 'WEB_NO_REPLY_BUBBLE',
        diagnostics: { requestFound: true, afterCount: 0, generating: false, busy: snapshot?.state?.busy === true, inputChars: snapshot?.state?.inputLen ?? null, elapsedMs: current - started },
      });
    }
    const incompleteTool = Array.from(text.matchAll(/```([^\n]*)\n([\s\S]*?)(```|$)/g)).some(match => /^eagent(?:_tool)?$/i.test(match[1].trim()) && !match[3]);
    // 快速出口：生成已结束（stop 按钮消失）+ 正文以「完整的 eagent_tool 代码块」收尾时，
    // 不需要再等 settleMs —— 工具块就是这段回复的终点，等下去只是白等 0.7 秒/轮。
    if (!incompleteTool && sawGenerating && endsWithToolBlock(text)) return text;
    // EMPTY_TOOL_BLOCK_V1：网页模型输出半个/空的 eagent_tool 代码块就停了（生成已结束），
    // 不该僵持到 idleTimeout（180s）超时。稳定 settleMs 后直接返回，上层 parseProtocolCalls
    // 解析出空块/半块 → 触发「无工具块」打回，让网页模型重出完整工具块。
    if (incompleteTool && sawGenerating && !generating) {
      const quietSinceEmpty = Math.max(idleSince ?? current, lastChange);
      if (current - quietSinceEmpty >= settleMs) return text;
    }
    const quietSince = sawGenerating ? Math.max(idleSince, lastChange) : lastChange;
    if (text && !incompleteTool && current - quietSince >= (sawGenerating ? settleMs : stableMs)) return text;
    if (current - lastActivity >= idleTimeoutMs) throw timeout();
  }
  throw timeout();
}
