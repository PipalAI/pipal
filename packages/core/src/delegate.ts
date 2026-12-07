import { contentText } from '@earendil-works/pi-ai/utils/text';
import {
  AssistantEntry, SubmissionSettled, defineExtension, defineTool,
  type ConversationId, type TaskId, type Tx
} from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { messageLimit } from './contracts.ts';
import { artifactRefs } from './web-artifacts.ts';

type Authorize = (tx: Tx, parentId: ConversationId, profile: string, taskId?: TaskId) => Promise<void>;
type PrepareChild = (tx: Tx, parentId: ConversationId, childId: ConversationId, profile: string, task: string) => Promise<void>;

export function createDelegateExtension(authorize: Authorize, prepareChild: PrepareChild) {
  return defineExtension({
    name: 'pipal.delegate',
    tools: [defineTool({
      name: 'delegate',
      callers: ['model'],
      description: 'Give a self-contained task to an allowed agent profile and receive its answer. Include all context the agent needs.',
      parameters: obj({
        profile: str({ description: 'ID of the agent profile to use.' }),
        task: str({ minLength: 1, maxLength: messageLimit })
      }),
      replay: 'safe',
      async execute({ profile, task }, api, ctx) {
        // Pi starts a fresh invocation after a park or restart. Recheck the active profile each time.
        await api.commit(tx => authorize(tx, api.conversationId, profile, api.taskId), ctx);
        if (!task.trim() || task.length > messageLimit) throw new Error(`Supply a task of 1 to ${messageLimit} characters.`);

        const signal = await api.readSignal(SubmissionSettled, 'answered', ctx);
        if (signal?.kind === 'value') {
          const settled = signal.value;
          // The parent chat shows the specialist's artifacts with this result and can read or revise them.
          const artifacts = await artifactRefs(api, settled.conversationId, ctx);
          const details = { conversationId: settled.conversationId, profile, ...(artifacts.length && { artifacts }) };
          const published = artifacts.length
            ? `\n\nArtifacts the specialist published, shown in this chat: ${artifacts.map(item => `${item.id} (${item.title})`).join(', ')}.` : '';
          if (settled.status !== 'done' || settled.type !== 'input') {
            const reason = settled.status === 'unanswered' ? settled.reason : settled.status;
            return { isError: true, output: [{ type: 'text', text: `Delegate ended without an answer (${reason}).${published}` }], details };
          }
          const entry = await api.commit(tx => tx.entry(AssistantEntry, settled.answer), ctx);
          const message = entry?.model?.[0];
          if (message?.role !== 'assistant') throw new Error('Delegate answer is unavailable.');
          return { output: [{ type: 'text', text: contentText(message.content) + published }], details };
        }

        const childId = await api.commit(async tx => {
          // The tool task owns exactly one conversation across retries and restarts.
          const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
          if (existing) return existing.id;
          const child = await tx.createConversation({ ownership: { kind: 'task', taskId: api.taskId } });
          await prepareChild(tx, api.conversationId, child.id, profile, task);
          return child.id;
        }, ctx);
        await api.details({ conversationId: childId, profile }, ctx);
        const child = await api.conversation(childId, ctx);
        if (!child) throw new Error('Delegate conversation is unavailable.');
        // Pi delivers the signal in the same commit that settles this submission.
        await child.submit({
          type: 'input', content: task, requestId: `delegate:${api.taskId}`,
          notify: { taskId: api.taskId, key: 'answered' }
        }, ctx);
        return { kind: 'sleep', signals: [SubmissionSettled.key('answered')] };
      }
    })]
  });
}
