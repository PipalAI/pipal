import type { ConversationId, Report, TaskId } from '@earendil-works/pi-durable';
import { RuntimeError } from './errors.ts';
import { modelFailure } from './model-failure.ts';

// An identifier such as an error name or code, at most 64 characters of [A-Za-z0-9_.:-]. Anything else is dropped.
function label(value: unknown) {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : undefined;
  if (typeof value !== 'string') return;
  return value.replace(/[^\w.:-]/g, '').slice(0, 64) || undefined;
}

/**
 * The log event of a faulted task, or of a task's own error report: the task's ID and kind, its conversation, and the
 * error's name and code. An error message can quote a prompt, tool arguments or model output, so the event has none.
 */
export function taskFaultEvent(report: Report) {
  if (report.kind !== 'task_faulted' && report.kind !== 'task_error' && report.kind !== 'extension_error') return;
  const { error } = report;
  const code = error !== null && typeof error === 'object' && 'code' in error ? label(error.code) : undefined;
  return {
    event: report.kind,
    ...(report.task && { task: { id: report.task.id, kind: label(report.task.kind) } }),
    conversation: report.task?.conversationId ?? (report.kind === 'extension_error' ? report.conversationId : undefined),
    ...(report.kind === 'task_faulted' && { reason: report.reason }),
    ...(report.extension !== undefined && { extension: label(report.extension) }),
    error: {
      name: error instanceof Error ? label(error.name) ?? 'Error' : typeof error,
      ...(code !== undefined && { code }),
      ...(error instanceof RuntimeError && { status: error.status })
    }
  };
}

/** One event per failed provider attempt, including attempts that Pi can retry. */
export function logModelFailure(conversation: ConversationId, task: TaskId, detail?: string) {
  console.error(JSON.stringify({ event: 'model_request_failed', conversation, task, ...modelFailure(detail) }));
}
