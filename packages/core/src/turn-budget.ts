import type { Message } from '@earendil-works/pi-ai';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { AgentDoc, CompactionTask, GenerationTask, LiveDoc, ToolTask, defineExtension, hook, section, type Harness } from '@earendil-works/pi-durable';
import { Chat } from './chat.ts';
import { workspaceName } from './contracts.ts';
import { logModelFailure } from './fault-log.ts';
import { withRequestTime } from './request-time.ts';
import { addSummaryCitations, withCitations } from './search-metadata.ts';

// Pi serializes only the first 2,000 characters of a tool result for compaction,
// dropping isError and often the final diagnostics (exit status, next offset).
function summaryToolResult(message: Message): Message {
  if (message.role !== 'toolResult') return message;
  const limit = 2000;
  const side = (limit - 50) / 2; // Leave room for the omission notice.
  const output = contentText(message.content);
  if (!message.isError && output.length <= limit) return message;
  const text = message.isError ? `[${message.toolName} failed]\n${output}` : output;
  const excerpt = text.length <= limit ? text
    : `${text.slice(0, side)}\n[... ${text.length - 2 * side} characters omitted ...]\n${text.slice(-side)}`.toWellFormed();
  return { ...message, content: [{ type: 'text', text: excerpt }] };
}

export function createTurnContext(harness: () => Harness, workspace: readonly string[] = []) {
  return defineExtension({
    name: 'pipal.turn-budget',
    // Pi replays changed sections independently. Keep a switch or trip from repeating the agent instructions.
    sections: [
      section('pipal_timezone', async ({ read, conversationId }, ctx) => {
        const zone = (await read.snapshot(Chat, conversationId, ctx))?.timezone;
        if (zone) return `The user’s browser timezone is ${zone}. Use it for local dates and schedules. A timezone explicitly specified by the user takes precedence. Do not ask for a timezone when this default resolves the request.`;
      }),
      section('pipal_workspace', async ({ read, conversationId, agent }, ctx) => {
        const chat = await read.snapshot(Chat, conversationId, ctx);
        if (!chat) return;
        const { location, project } = chat.routineWorkspace ?? chat;
        if (!agent.extensions.some(ext => workspace.includes(ext.name))) {
          return location && location !== 'none'
            ? `The selected ${workspaceName(location, project)} workspace is unavailable.`
            : 'No development workspace is selected.';
        }
        const tools = agent.tools.map(tool => tool.name);
        let description = location ? `Workspace: ${workspaceName(location, project)}.` : 'Use the configured project.';
        if (chat.workspaceRevision) description += ' Earlier messages may describe another workspace. Check the current files.';
        if (tools.includes('bash')) {
          description += location === 'docker' ? ' Bash runs offline in /workspace.'
            : ' Check the working directory. Bind development services to loopback and verify they respond.';
          description += ' Give each command a short description.';
        }
        if (tools.includes('publish_file')) description += ' Attach requested project files with publish_file. Include new files in Git patches.';
        return description;
      })
    ],
    hooks: [hook(CompactionTask, {
      beforeSummarize({ messages }) {
        const summary = messages.map(summaryToolResult);
        addSummaryCitations(summary);
        return { messages: summary };
      }
    }), hook(GenerationTask, {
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
        const request = messages.map(message => message.role === 'user' ? withRequestTime(message)
          : message.role === 'assistant' ? withCitations(message) : message);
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
