import type { TaskId } from '@earendil-works/pi-durable';
import type { ApiErrorCode } from './contracts.ts';

type RuntimeStatus = 400 | 404 | 409 | 429 | 503;
export class RuntimeError extends Error {
  readonly status: RuntimeStatus;
  readonly code?: ApiErrorCode;
  constructor(status: RuntimeStatus, message: string, code?: ApiErrorCode) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Temporary contention at admission. A scheduled prompt waits for the chat's run task, if any, or tries again later. */
export class AdmissionBusy extends RuntimeError {
  readonly runTask?: TaskId;
  constructor(status: 409 | 429, message: string, runTask?: TaskId) { super(status, message); this.runTask = runTask; }
}
