import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { AgentDoc, GenerationTask, LiveDoc, ToolTask, defineExtension, hook, type Harness } from '@earendil-works/pi-durable';
import { Chat } from './view.ts';
import type { Profile } from './contracts.ts';
import { withRequestTimes } from './request-time.ts';

export function createTurnContext(harness: () => Harness, profiles: ReadonlyMap<string, Profile>) {
  return defineExtension({
    // Keep the persisted name so pre-upgrade generations and tool calls still recover.
    name: 'pipal.turn-budget',
    hooks: [hook(GenerationTask, {
      async beforeRequest({ messages }, api, ctx) {
        const id = api.conversationId;
        const { available, requestTimes } = await harness().commit(async tx => {
          const chat = await tx.doc(Chat, id);
          const { run } = await tx.doc(LiveDoc, id);
          const { maxTurns } = await tx.doc(AgentDoc, id);
          // Reserve a final answer while preserving one usable round for a one-round profile.
          const available = maxTurns && run?.taskId === api.taskId ? Math.max(1, maxTurns - 1) - run.turns : undefined;
          if (run && available !== undefined && available <= 0) chat.closeoutRun = run.taskId;
          return { available, requestTimes: profiles.get(chat.profile)?.allEnabledExtensions };
        }, ctx);
        if (requestTimes) messages = withRequestTimes(messages);
        if (available === undefined || available > 2) return { messages };
        const final = available <= 0;
        const content = final
          ? 'Give your final answer now using the saved tool results. Deliver the requested work, link any published files, and identify unfinished work or verification.'
          : `You have ${available} tool round${available === 1 ? '' : 's'} left. Prioritize completing and delivering the requested work. Publish any requested file while tools are available, and report verification accurately.`;
        return { messages: [...messages, {
          role: 'system', content, timestamp: api.now(),
          ...(final && { toolsRemoved: getCurrentTools(messages).map(({ name }) => ({ name })) })
        }] };
      },
      async beforeProviderRequest({ model, payload }, api, ctx) {
        if (model.provider !== 'openai' && model.provider !== 'deepseek') return;
        if ((await api.snapshot(Chat, api.conversationId, ctx))?.closeoutRun !== api.taskId) return;
        // Responses can retain earlier additional_tools declarations. Hosted search
        // can also be present independently of the tools in Pi's transcript.
        if (payload && typeof payload === 'object') return { payload: { ...payload, tool_choice: 'none' } };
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
