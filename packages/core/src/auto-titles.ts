import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import type { Api, Model } from '@earendil-works/pi-ai';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { AgentDoc, UserEntry, type Conversation, type ConversationId, type EntryId, type SubmissionId } from '@earendil-works/pi-durable';
import { Chat, selectedModel, type Metadata } from './chat.ts';
import { questionTool, requiresInteractiveSession } from './contracts.ts';
import { readAssistant } from './message-delivery.ts';
import type { modelRegistry } from './models.ts';
import { AttachmentMessage, messages, transcriptPageSize } from './view.ts';

export function createAutoTitles(generate: ReturnType<typeof modelRegistry>['generateTitle'], closed: () => boolean) {
  const requests = new Map<ConversationId, AbortController>();
  function cancel(id: ConversationId) {
    requests.get(id)?.abort();
  }
  function forInput(conv: Conversation, model: Model<Api>, { autoTitleTurns }: Metadata, text: string) {
    if (autoTitleTurns === undefined || autoTitleTurns >= 5 || model.provider === 'faux' || requiresInteractiveSession(model.provider)) return;
    const prompt = text.slice(0, 600).toWellFormed();
    const modelId = `${model.provider}/${model.id}`;
    return async ({ answer: answerId, entry, id }: { answer: EntryId; entry: EntryId; id: SubmissionId }) => {
      const job = await conv.commit(async tx => {
        const meta = await tx.doc(Chat, conv.id);
        if (meta.autoTitleTurns === undefined || meta.autoTitleTurns >= 5) return;
        const { assistant, cutoff } = await readAssistant(tx, answerId);
        if (!assistant || cutoff) return;
        if (assistant.content.some(block => block.type === 'toolCall' && block.name === questionTool)) {
          if (meta.interactive && meta.interactive.questionInputs?.includes(id)) meta.interactive.titlePrompt = prompt;
          return;
        }
        const turn = ++meta.autoTitleTurns;
        if (meta.archived || (turn !== 1 && turn !== 5)) return;
        if (selectedModel(await tx.doc(AgentDoc, conv.id)) !== modelId) return;
        const answer = contentText(assistant.content).trim();
        if (!answer) return;
        // We already have this prompt. Don't deserialize its images to title the chat.
        const prompts = [prompt];
        if (turn === 5) {
          const { items } = await tx.scanEntries({ conversationId: conv.id, maxEntryId: (entry - 1) as EntryId }, transcriptPageSize - 1);
          const earlier = items.filter(e => UserEntry.is(e) || AttachmentMessage.is(e)).slice(0, 4);
          for (const message of messages(earlier)) prompts.unshift(message.text.slice(0, 600).toWellFormed());
        }
        return { turn, title: meta.title, prompts, answer: answer.slice(0, 800).toWellFormed() };
      }, context);
      if (!job || closed()) return;
      // Provider setup can still be pending when the chat becomes idle and the user switches models.
      const request = new AbortController();
      cancel(conv.id);
      requests.set(conv.id, request);
      const candidate = await generate(model, job.title, job.prompts, job.answer, request.signal).finally(() => {
        if (requests.get(conv.id) === request) requests.delete(conv.id);
      });
      if (!candidate || closed() || request.signal.aborted) return;
      await conv.commit(async tx => {
        const meta = await tx.doc(Chat, conv.id);
        // A rename removes the counter, even if the user saved identical text.
        if (!meta.archived && meta.autoTitleTurns === job.turn && selectedModel(await tx.doc(AgentDoc, conv.id)) === modelId) {
          meta.title = candidate;
        }
      }, context);
    };
  }
  return { forInput, cancel };
}
