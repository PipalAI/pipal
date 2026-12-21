import type { Api, AssistantMessage, Message, Model, TextContent, UserMessage } from '@earendil-works/pi-ai';
import { estimateMessageTokens } from '@earendil-works/pi-ai/utils/estimate';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import {
  AgentDoc, CompactionEntry, CompactionTask, GenerationTask, LiveDoc, ToolTask, UserEntry, defineExtension, hook, section,
  type ConversationId, type Harness, type LiveRun, type SubmissionId, type Tx
} from '@earendil-works/pi-durable';
import { Chat, type InteractiveRun } from './chat.ts';
import { modelFilename } from './attachments.ts';
import { AttachmentMessage, type AttachmentData } from './view.ts';
import { messageLimit, questionTool, workspaceName } from './contracts.ts';
import { canAsk, QuestionAnswer } from './questions.ts';
import { logModelFailure } from './fault-log.ts';
import { withRequestTime } from './request-time.ts';
import { addSummaryCitations, citationNote, withCitations } from './search-metadata.ts';

// Keep the excerpt and the follow-up in one entry. A summary can be queued
// ahead of that entry, so the start of the run need not be the user's input.
type Source = Pick<AssistantMessage, 'api' | 'provider' | 'model' | 'timestamp'>;
type Draft = TextContent & { interrupted?: Source; question?: Source };
export function questionInput({ api, provider, id }: Model<Api>, context: string, answer: string) {
  const draft: Draft = { type: 'text', text: '[Earlier assistant suggestions]\n' + context,
    question: { api, provider, model: id, timestamp: 0 } };
  return [draft, { type: 'text' as const, text: answer }];
}

const resumePrompt = 'Continue the previous request from the saved results and the end of any interrupted reply. Do not repeat completed actions. Check the workspace before retrying an interrupted action.';
export function followUpInput(partial?: AssistantMessage, prompt: UserMessage['content'] = resumePrompt) {
  if (!partial) return prompt;
  const tail = contentText(partial.content).slice(-messageLimit / 2).toWellFormed();
  const excerpt = tail + citationNote(partial, tail);
  if (!excerpt.trim()) return prompt;
  const { api, provider, model, timestamp } = partial;
  const draft: Draft = { type: 'text', text: '[Interrupted reply]\n' + excerpt, interrupted: { api, provider, model, timestamp } };
  return typeof prompt === 'string' ? [draft, { type: 'text' as const, text: prompt }] : [draft, ...prompt];
}

function assistantContext(source: Source, text: string): AssistantMessage {
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  return { ...source, role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }],
    usage: { ...tokens, totalTokens: 0, cost: { ...tokens, total: 0 } } };
}

// Restore only visible assistant text for both generation and summarization.
function modelMessages(messages: readonly Message[], project: (message: Message) => Message) {
  const result: Message[] = [];
  for (let i = 0; i < messages.length; i++) {
    let message = messages[i];
    if (message.role === 'assistant' && message.stopReason === 'length') {
      // Pi orders results immediately after their calls, including synthetic ones.
      // Replace only a whole skipped round. IDs can recur in later rounds.
      const calls = message.content.filter(block => block.type === 'toolCall');
      if (calls.length && calls.every((call, offset) => {
        const next = messages[i + 1 + offset];
        if (next?.role !== 'toolResult' || !next.isError || next.toolCallId !== call.id || next.toolName !== call.name) return false;
        const { details } = next;
        return details && typeof details === 'object' && 'reason' in details && details.reason === 'missing_result';
      })) {
        const note = '[Tool requests in this reply were cut short. None ran. Recheck state before acting.]';
        const text = [contentText(message.content), note].filter(Boolean).join('\n\n');
        message = { ...message, content: [{ type: 'text', text }] };
        i += calls.length;
      }
    }
    if (message.role === 'user' && Array.isArray(message.content)) {
      const first = message.content[0];
      const draft: Draft | undefined = first?.type === 'text' ? first : undefined;
      const source = draft?.interrupted ?? draft?.question;
      if (draft && source) {
        const last = draft.question && result.findLast(m => m.role !== 'system');
        if (!last || last.role !== 'toolResult' || last.toolName !== questionTool || last.isError) {
          result.push(assistantContext(source, draft.text));
        }
        message = { ...message, content: message.content.slice(1) };
      }
    }
    result.push(project(message));
  }
  return result;
}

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

const instructionHeader = 'Earlier user messages in this run, oldest first. Follow later corrections. Do not repeat completed actions.';
const instructionBytes = 2048 - Buffer.byteLength(instructionHeader);

export function attachmentInstruction(id: SubmissionId, { text, attachments }: AttachmentData) {
  const caption = '\n\n' + new Date().toISOString() + '\n' + text;
  const remaining = instructionBytes - Buffer.byteLength(caption);
  if (remaining < 0) return { id };
  const names = '\nAttached files: ' + attachments.map(file => modelFilename(file.name)).join(', ');
  return { id, caption, ...(Buffer.byteLength(names) <= remaining && { names }) };
}

// Record guidance only after Pi places it. Queued steers can still be withdrawn.
export function rememberInputs(active: InteractiveRun, placed: SubmissionId[]) {
  const last = active.inputs.at(-1)!;
  const newest = placed.at(-1);
  if (!newest || newest === last || newest === active.continuationId) return;
  const recent = placed.slice(-4);
  const start = active.continuationId ? recent.indexOf(active.continuationId) : -1;
  if (start < 0) active.inputs = recent;
  else {
    // Resume and answers already retain the earlier task. Append only new steering.
    const next = Math.max(start, recent.indexOf(last)) + 1;
    active.inputs = [...active.inputs, ...recent.slice(next)].slice(-4);
  }
}

// Restore only complete, recent user instructions from the active run. Pi may
// summarize them away while keeping the corresponding assistant/tool round.
async function earlierInstructions(tx: Tx, id: ConversationId, run: LiveRun, active: InteractiveRun) {
  if (active.questionInputs && active.questionRun !== run.inputs[0]) active.questionRun = run.inputs[0];
  rememberInputs(active, run.inputs);
  const marker = await tx.latestHeadMarker(id);
  if (!CompactionEntry.is(marker) || (!active.continuationId && run.first && run.first >= marker.head)) return;
  const { inputs, attachment } = active;
  let remaining = instructionBytes;
  let context = '';
  const exchanges: Message[] = [];
  for (let i = inputs.length - 1; i >= 0; i--) {
    const input = await tx.submission(inputs[i]);
    if (!input?.entry) break;
    if (input.entry >= marker.head) continue;
    if (inputs[i] === attachment?.id) {
      // Only the initial input accepts files. Give the complete caption priority over filenames.
      const { caption, names } = attachment;
      if (caption && Buffer.byteLength(caption) <= remaining) {
        const files = names && Buffer.byteLength(caption + names) <= remaining ? names : '';
        context = caption + files + context;
      }
      break;
    }
    const entry = await tx.entry(input.entry);
    const message = entry?.model?.[0];
    if (message?.role !== 'user') break;
    const reply = QuestionAnswer.is(entry) && Array.isArray(message.content) && message.content[1];
    const text = reply && reply.type === 'text' ? reply.text
      : AttachmentMessage.is(entry) ? entry.data.text : UserEntry.is(entry) ? message.content : undefined;
    if (typeof text !== 'string') break;
    const line = '\n\n' + new Date(message.timestamp).toISOString() + '\n' + text;
    remaining -= Buffer.byteLength(line);
    if (remaining < 0) break;
    if (reply && Array.isArray(message.content)) {
      const draft = message.content[0] as Draft;
      if (draft.question) {
        exchanges.unshift(assistantContext(draft.question, draft.text),
          { role: 'user', content: line + context, timestamp: message.timestamp });
        context = '';
        continue;
      }
    }
    context = line + context;
  }
  if (context || exchanges.length) return { text: instructionHeader + context, exchanges };
}

export function createTurnContext(harness: () => Harness, workspace: readonly string[] = [], questionsEnabled = true) {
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
        const summary = modelMessages(messages, summaryToolResult);
        addSummaryCitations(summary);
        return { messages: summary };
      }
    }), hook(GenerationTask, {
      // Pi can continue after a hook fails. Restore roles before the budget lookup.
      beforeRequest({ messages }) {
        return { messages: modelMessages(messages, message => message.role === 'user' ? withRequestTime(message)
          : message.role === 'assistant' ? withCitations(message) : message) };
      }
    }), hook(GenerationTask, {
      async beforeRequest({ messages }, api, ctx) {
        const id = api.conversationId;
        if (!await api.snapshot(Chat, id, ctx)) return;
        const { available, modelId, thinkingLevel, earlier, limit, questions } = await harness().commit(async tx => {
          const chat = await tx.doc(Chat, id);
          const { run } = await tx.doc(LiveDoc, id);
          const { maxTurns, model, thinkingLevel } = await tx.doc(AgentDoc, id);
          // Reserve a final answer while preserving one usable round for a one-round run.
          const available = maxTurns && run?.taskId === api.taskId ? Math.max(1, maxTurns - 1) - run.turns : undefined;
          if (run?.turns === 0) delete chat.closeoutRun;
          if (run && available !== undefined && available <= 0) chat.closeoutRun = run.taskId;
          // An onYield continuation resets turns but keeps the same inputs. Check the compaction head instead.
          const earlier = chat.interactive && run?.taskId === api.taskId
            ? await earlierInstructions(tx, id, run, chat.interactive) : undefined;
          const limit = earlier && model ? api.models.getModel(model.provider, model.modelId)?.contextWindow : undefined;
          const questions = questionsEnabled && run?.taskId === api.taskId && canAsk(chat, run);
          return { earlier, limit, available, questions, modelId: model && `${model.provider}/${model.modelId}`, thinkingLevel };
        }, ctx);
        const request = messages.slice();
        if (!questions) {
          // Responses can retain earlier additional_tools after Pi withdraws a tool.
          for (const [i, message] of request.entries()) {
            if (message.role !== 'system' || (!message.toolsAdded?.some(t => t.name === questionTool)
                && !message.toolsRemoved?.some(t => t.name === questionTool))) continue;
            request[i] = { ...message, toolsAdded: message.toolsAdded?.filter(t => t.name !== questionTool),
              toolsRemoved: message.toolsRemoved?.filter(t => t.name !== questionTool) };
          }
        }
        if (modelId) {
          // Keep Pi's leading tool declarations and a stable prefix across turns. Only the request sees this section.
          const identity = `Pipal configured ${modelId} with thinking set to ${thinkingLevel ?? 'Auto'} for this request. The provider may resolve this ID to another model.`;
          const first = request[0];
          if (first?.role === 'system') request[0] = { ...first, sections: { ...first.sections, 'pipal.runtime': identity } };
          else request.unshift({ role: 'system', content: identity, timestamp: 0 });
        }
        // Keep earlier requests inside the summary and reserve space for the answer.
        if (earlier && limit && request.reduce((sum, m) => sum + estimateMessageTokens(m),
            earlier.exchanges.reduce((sum, m) => sum + estimateMessageTokens(m), 0)) + 2048 < limit) {
          const index = request.findIndex(m => m.role === 'user');
          const summary = request[index];
          if (summary?.role === 'user' && Array.isArray(summary.content)) {
            request[index] = { ...summary, content: [...summary.content, { type: 'text', text: earlier.text }] };
            if (earlier.exchanges.length) request.splice(index + 1, 0, ...earlier.exchanges);
          }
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
      },
      afterTool(call, result) {
        // The assistant call already contains these arguments. Keep any different values from a repair or hook.
        if (call.parent || !result.isError || result.diagnostics?.length !== 1) return;
        const [error] = result.diagnostics;
        if (error.code !== 'invalid_arguments') return;
        if (call.argumentsError) {
          const message = `Invalid JSON arguments for "${call.name}". Retry with a complete JSON object matching the tool schema.`;
          return { ...result, diagnostics: [{ ...error, message }] };
        }
        if (!error.message.startsWith(`Validation failed for tool "${call.name}":\n`)) return;
        const echo = '\n\nReceived arguments:\n' + JSON.stringify(call.arguments, null, 2);
        if (!error.message.endsWith(echo)) return;
        return { ...result, diagnostics: [{ ...error, message: error.message.slice(0, -echo.length) }] };
      }
    })]
  });
}
