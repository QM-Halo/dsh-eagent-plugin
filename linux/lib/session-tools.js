import { swallow } from './swallow.js';
export async function withToolScope(ctx, agent, signal, operation) {
  signal?.throwIfAborted();
  if (!agent) return operation(undefined);
  let modelSelection = agent.model?.current();
  if (!modelSelection) {
    // EAGENT_TOOL_GLOBAL_FALLBACK_V2：agent 未选模型（网页端 orchestrator 常驻）
    // 时先尝试 agent-default-model 服务的当前默认选择（网页端 superagent 已配
    // eagent/deepseek），这样桌面端旧版 dsh-tools 的 resolve({modelSelection})
    // 能走完整投影，ops_bash 等 agent 级核心工具才会出现。
    try {
      modelSelection = ctx.get('agentDefaultModel')?.currentSelection?.() ?? undefined;
    } catch (e) { swallow(e, 'lib/session-tools.js:13'); }
  }
  const tools = ctx.get('tools');
  const hasResolve = tools && typeof tools.resolve === 'function';
  if (modelSelection && hasResolve) {
    return ctx.get('agents').withInitiator(agent, async () => {
      const toolSet = await tools.resolve({ agent, modelSelection, signal });
      try {
        return await operation(toolSet);
      } finally {
        toolSet.dispose();
      }
    });
  }
  // EAGENT_TOOL_GLOBAL_FALLBACK_V3：新版 dsh-tools（WSL 0.2.1-rc.3 等）没有
  // resolve()，schemas(scope) 纯按 scope 链投影、不接收 toolSet 参数。此时直接
  // operation(undefined)，让 toolCatalog 走 schemas(scope, undefined)。
  // EAGENT_TOOL_GLOBAL_FALLBACK_V1：连默认模型都没有时同样退回无 toolSet 视图。
  return operation(undefined);
}
