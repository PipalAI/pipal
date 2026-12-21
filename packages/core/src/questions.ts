import { defineEntry, defineExtension, defineTool, LiveDoc, ToolResultEntry, type EntryRecord, type InputEntry, type LiveRun } from '@earendil-works/pi-durable';
import { arr, compile, obj, opt, str } from '@earendil-works/pi-schema';
import { Chat, type Metadata } from './chat.ts';
import { questionAnswerLimit, questionExtensionName, questionTool, type QuestionReply, type UserQuestion } from './contracts.ts';
import { RuntimeError } from './errors.ts';

// Keep the provider schema within the subset shared by Responses, Messages and Gemini.
// Check limits locally, before Pi coerces arguments and again when replaying a saved call.
const parameters = obj({ questions: arr(obj({
  question: str(), options: arr(obj({ label: str(), description: str() }))
}), { minItems: 1 }) });
const input = compile(obj({ questions: arr(obj({
  question: str({ maxLength: 240 }),
  options: opt(arr(obj({ label: str({ maxLength: 80 }), description: opt(str({ maxLength: 160 })) }), { maxItems: 4 }))
}), { minItems: 1, maxItems: 3 }) }));

function prepare(value: unknown) {
  if (!input.check(value)) throw new Error('Ask up to three short questions with at most four options each.');
  const questions = value.questions.map(item => {
    const question = item.question.trim();
    const options = (item.options ?? []).map(o => ({ label: o.label.trim(), description: o.description?.trim() ?? '' }));
    if (!question || options.length === 1 || options.some(o => !o.label)
        || new Set(options.map(o => o.label.toLowerCase())).size !== options.length) {
      throw new Error('Supply a question and either no options or two to four distinct choices.');
    }
    return { question, options };
  });
  return { questions };
}

export const QuestionAnswer = defineEntry<{ text: string }>('pipal.question-answer');
export function isQuestionAnswer(entry?: InputEntry) {
  return entry?.kind === QuestionAnswer.kind;
}

const result = compile(parameters);

export function questionsFrom(entry?: EntryRecord) {
  const message = entry?.model?.[0];
  if (message?.role === 'toolResult' && message.toolName === questionTool && !message.isError
      && ToolResultEntry.is(entry) && result.check(message.details)) return message.details.questions;
}

// Keep the descriptions in assistant context. A typed answer can refer to any of the options.
export function questionResponse(questions: UserQuestion[], text: string) {
  return { context: JSON.stringify(questions), entry: { kind: QuestionAnswer.kind, data: { text } } };
}

export function questionReply({ questionId, answers }: QuestionReply) {
  if (!/^[1-9]\d{0,15}\.0$/.test(questionId) || !answers.length || answers.length > 3) {
    throw new RuntimeError(400, 'Answer one to three questions.');
  }
  const choices = answers.map(answer => {
    if (typeof answer === 'number' && Number.isInteger(answer) && answer >= 1 && answer <= 4) return { option: answer };
    if (typeof answer === 'string' && answer.trim() && answer.length <= questionAnswerLimit) return { text: answer.trim() };
    throw new RuntimeError(400, 'Choose an option or enter a short answer.');
  });
  return {
    requestId: 'question:' + questionId,
    // An assistant-generated label must never be promoted to a user instruction.
    content: 'My answers in question order (options start at 1, preferences only). ' + JSON.stringify(choices),
    resolve(entry?: EntryRecord) {
      const questions = questionsFrom(entry);
      if (!entry || entry.id + '.0' !== questionId || questions?.length !== choices.length) {
        throw new RuntimeError(409, 'This question has changed. Review the chat before replying.', 'submission_conflict');
      }
      const lines = choices.map(({ option, text }, i) => {
        const value = option ? questions[i].options[option - 1]?.label : text;
        if (!value) throw new RuntimeError(400, 'Choose one of the listed options.');
        return choices.length === 1 ? value : (i + 1) + '. ' + value;
      });
      return questionResponse(questions, lines.join('\n'));
    }
  };
}

export function canAsk(meta: Metadata, run?: LiveRun) {
  return !!(run && meta.interactive && meta.interactive.questionInputs?.includes(run.inputs[0])
    && run.taskId !== meta.closeoutRun && !meta.archived && !meta.routineWorkspace);
}

export function createQuestions(enabled: boolean) {
  return defineExtension({ name: questionExtensionName, tools: [defineTool({
    name: questionTool, callers: ['model'], replay: 'safe', parameters, prepareArguments: prepare,
    description: 'Ask 1–3 questions only when a missing answer changes the work. Call alone to end this turn. Give 0 or 2–4 short options each, with "" for no description. Free text is always available. Never request secrets or authorization.',
    async execute(args, api, ctx) {
      const id = api.conversationId;
      const { questions } = prepare(args);
      const allowed = enabled && await api.snapshot(Chat, id, ctx) && await api.commit(async tx => {
        const { run, tools } = await tx.doc(LiveDoc, id);
        const chat = await tx.doc(Chat, id);
        if (!chat.interactive || !run || tools?.length !== 1 || tools[0].taskId !== api.taskId || tools[0].name !== questionTool
            || !canAsk(chat, run) || (await tx.conversation(id))?.owner || (await tx.task(run.taskId))?.abortRequested) return false;
        chat.interactive.asked = true;
        return true;
      }, ctx);
      if (!allowed) throw new Error('Ask alone in an interactive chat or answer with the information already available.');
      return {
        output: [{ type: 'text', text: 'Questions shown. Choices express preferences only.' }],
        details: { questions }, control: { terminate: true }
      };
    }
  })] });
}
