import { expect, it } from 'vitest';
import type { ConversationId, Report, TaskId } from '@earendil-works/pi-durable';
import { RuntimeError } from '../src/errors.ts';
import { taskFaultEvent } from '../src/fault-log.ts';
import { modelFailure } from '../src/model-failure.ts';

const task = { id: 7 as TaskId, kind: 'pipal.routine-alarm', conversationId: 3 as ConversationId };

it('logs a task fault by its task, chat and error type, without the message that can quote user content', () => {
  const secret = 'PROMPT_TEXT {"command":"rm -rf ~"}\n{"event":"forged"}';
  const error = Object.assign(new TypeError(secret), { code: 'ERR_SOMETHING' });
  const faulted = taskFaultEvent({ kind: 'task_faulted', task, reason: 'threw', extension: 'pipal.routines', error } as Report);
  expect(faulted).toEqual({
    event: 'task_faulted', task: { id: 7, kind: 'pipal.routine-alarm' }, conversation: 3, reason: 'threw', extension: 'pipal.routines',
    error: { name: 'TypeError', code: 'ERR_SOMETHING' }
  });
  expect(taskFaultEvent({ kind: 'task_error', task, error: new RuntimeError(400, secret) } as Report))
    .toEqual({ event: 'task_error', task: { id: 7, kind: 'pipal.routine-alarm' }, conversation: 3, error: { name: 'Error', status: 400 } });
  // A name or code is an identifier of at most 64 characters, and anything that is not an error is named by its type.
  const odd = Object.assign(new Error(secret), { name: 'Bad name\n' + 'x'.repeat(100), code: { text: secret } });
  expect(taskFaultEvent({ kind: 'task_error', task, error: odd } as Report)?.error).toEqual({ name: 'Badname' + 'x'.repeat(57) });
  expect(taskFaultEvent({ kind: 'task_error', task, error: secret } as Report)?.error).toEqual({ name: 'string' });
  for (const event of [faulted, taskFaultEvent({ kind: 'task_error', task, error: odd } as Report)]) {
    expect(JSON.stringify(event)).not.toMatch(/PROMPT_TEXT|rm -rf|forged/);
  }
  expect(taskFaultEvent({ kind: 'storage_failed', error } as Report)).toBeUndefined();
});

it.each([
  ["You've reached your subscription's shared usage limit. Try again later.", 'quota', undefined],
  ['OpenAI API error (429): {"code":"subscription_sharing_workplace_individual_usage_limit_exceeded"}', 'quota', 429],
  ['OAuth refresh failed for openai: OpenAI OAuth token request failed (429): retry later', 'rate_limit', 429],
  ['OAuth refresh failed for openai: OpenAI OAuth token request failed (503): retry later', 'unavailable', 503],
  ['OAuth refresh failed for openai: unknown provider failure', 'chatgpt_refresh', undefined],
  ['OpenAI API error (400): {"code":"invalid_encrypted_content","message":"private"}', 'conversation_state', 400],
  ['OpenAI API error (400): {"message":"private"}', 'request_rejected', 400],
  ['OpenAI API error (401): {"message":"private"}', 'authentication', 401],
  [{ message: 'private' }, 'unknown', undefined]
] as const)('extracts safe diagnostics from %j', (detail, reason, status) => {
  expect(modelFailure(detail)).toEqual(status === undefined ? { reason } : { reason, status });
});
