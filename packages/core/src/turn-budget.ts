import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { AgentDoc, GenerationTask, LiveDoc, ToolTask, defineExtension, hook, type Harness } from '@earendil-works/pi-durable';
import { Chat } from './view.ts';
import { logModelFailure } from './fault-log.ts';
import { withRequestTimes } from './request-time.ts';

export function createTurnContext(harness: () => Harness) {
  return defineExtension({
    name: 'pipal.turn-budget',
    hooks: [hook(GenerationTask, {
      async beforeRequest({ messages }, api, ctx) {
        const id = api.conversationId;
        const { available, modelId, thinkingLevel } = await harness().commit(async tx => {
          const chat = await tx.doc(Chat, id);
          const { run } = await tx.doc(LiveDoc, id);
          const { maxTurns, model, thinkingLevel } = await tx.doc(AgentDoc, id);
          // Reserve a final answer while preserving one usable round for a one-round run.
          const available = maxTurns && run?.taskId === api.taskId ? Math.max(1, maxTurns - 1) - run.turns : undefined;
          if (run?.turns === 0) delete chat.closeoutRun;
          if (run && available !== undefined && available <= 0) chat.closeoutRun = run.taskId;
          return { available, modelId: model && `${model.provider}/${model.modelId}`, thinkingLevel };
        }, ctx);
        const request = withRequestTimes(messages);
        if (modelId) {
          // Keep Pi's leading tool declarations and a stable prefix across turns. Only the request sees this section.
          const identity = `Pipal configured ${modelId} with thinking set to ${thinkingLevel ?? 'Auto'} for this request. The provider may resolve this ID to another model.`;
          const first = request[0];
          if (first?.role === 'system') request[0] = { ...first, sections: { ...first.sections, 'pipal.runtime': identity } };
          else request.unshift({ role: 'system', content: identity, timestamp: 0 });
        }
        if (available === undefined || available > 2) return { messages: request };
        const final = available <= 0;
        const content = final
          ? 'Give your final answer now using the saved tool results. Deliver the requested work, link any published files, and identify unfinished work or verification.'
          : `You have ${available} tool round${available === 1 ? '' : 's'} left. Prioritize completing and delivering the requested work. Publish any requested file while tools are available, and report verification accurately.`;
        request.push({
          role: 'system', content, timestamp: api.now(),
          ...(final && { toolsRemoved: getCurrentTools(request).map(({ name }) => ({ name })) })
        });
        return { messages: request };
      },
      async beforeProviderRequest({ model, payload }, api, ctx) {
        if (model.provider !== 'openai' && model.provider !== 'deepseek') return;
        if ((await api.snapshot(Chat, api.conversationId, ctx))?.closeoutRun !== api.taskId) return;
        // Responses can retain earlier additional_tools declarations. Hosted search
        // can also be present independently of the tools in Pi's transcript.
        if (payload && typeof payload === 'object') return { payload: { ...payload, tool_choice: 'none' } };
      },
      afterResponse(message, { conversationId, taskId }) {
        if (message.stopReason === 'error') logModelFailure(conversationId, taskId, message.errorMessage);
      }
    }), hook(ToolTask, {
      async beforeTool(_call, api, ctx) {
        // Pi validates calls against the saved declarations, before request-only
        // filtering. Block a provider that nevertheless returns a tool call.
        const closeout = (await api.snapshot(Chat, api.conversationId, ctx))?.closeoutRun;
        if (closeout && (await api.snapshot(LiveDoc, api.conversationId, ctx))?.run?.taskId === closeout) {
          return { block: 'The final turn is reserved for the response.' };
        }
      }
    })]
  });
}
