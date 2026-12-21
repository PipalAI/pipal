import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { defineDocFamily, defineExtension, type Conversation, type SubmissionId, type Tx } from '@earendil-works/pi-durable';
import { AdmissionBusy, RuntimeError } from './errors.ts';
import { deliveryTask, readAnswer, type DeliveryTarget } from './message-delivery.ts';
import { Chat } from './chat.ts';

export type DirectMessenger = DeliveryTarget<{ messageId: number; text: string }>;
type Answer = { submission: SubmissionId } | { notice: string };
type ReplyInput = { destination: string; messageId: number; answer: Answer };
type Incoming = { destination: string; messageId: number; text: string };
type Admit = (tx: Tx) => Promise<SubmissionId>;
const Received = defineDocFamily<{ received?: true }, null>({
  kind: 'pipal.direct-message', scope: 'conversation', family: true, history: 'latest', fork: 'initial', version: 1,
  initial: () => ({}), checkpointWhen: () => true
});

export function createDirectMessages(sender?: DirectMessenger) {
  const Reply = deliveryTask('pipal.direct-message-reply', sender,
    ({ answer }: ReplyInput) => 'submission' in answer ? answer.submission : undefined,
    async (tx, { messageId, answer }, receipt) => {
      if ('notice' in answer) return { messageId, text: answer.notice };
      const result = await readAnswer(tx, receipt);
      const text = 'text' in result ? result.text || 'The response finished without text. Open the conversation in Pipal for details.'
        : 'Pipal could not finish this response (' + result.reason.replaceAll('_', ' ') + '). Open the conversation in Pipal for details.';
      return { messageId, text };
    });
  return {
    extension: defineExtension({ name: 'pipal.direct-messages', tasks: [Reply.task] }),
    async receive(conv: Conversation, { destination, messageId, text }: Incoming, admit: Admit) {
      return conv.commit(async tx => {
        const receipt = await tx.doc(Received, conv.id, String(messageId), null);
        if (receipt.received) return;
        (await tx.doc(Chat, conv.id)).archived = false;
        let answer: Answer;
        if (/^\/(?:start|help)$/.test(text.trim())) {
          answer = { notice: 'Send a text question here. Open this chat in Pipal to read full replies, choose a model or approve workspace actions.' };
        } else {
          try {
            answer = { submission: await admit(tx) };
          } catch (error) {
            if (!(error instanceof RuntimeError) || error.status === 503) throw error;
            answer = { notice: error instanceof AdmissionBusy ? error.message + ' Send your message again when a response finishes.' : error.message };
          }
        }
        await Reply.enqueue(tx, conv.id, { destination, messageId, answer });
        receipt.received = true;
        if ('submission' in answer) return answer.submission;
      }, context);
    }
  };
}
