import { createContext } from 'svelte';
import type { ApiErrorCode } from '@pipal/core/contracts';

// Only active callers should lock the workspace. Stale requests and extension endpoints can also return 401.
export const [getUnauthorizedHandler, setUnauthorizedHandler] = createContext<(error: unknown) => boolean>();

export class ApiError extends Error {
  readonly status: number;
  readonly code?: ApiErrorCode;
  constructor(status: number, message: string, code?: ApiErrorCode) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function apiPath(path: string) {
  return import.meta.env.BASE_URL + 'api/v1/' + path;
}

export async function request<T>(path: string, init: RequestInit, fallback = 'Request failed'): Promise<T> {
  let response: Response;
  try {
    response = await fetch(apiPath(path), init);
  } catch (cause) {
    if (init.signal?.aborted) throw cause;
    throw new Error('Could not reach Pipal.', { cause });
  }
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new ApiError(response.status, body?.error ?? fallback, body?.code);
  }
  return response.json();
}

export function api<T>(path: string, method = 'GET', data?: unknown, signal?: AbortSignal) {
  return request<T>(path, data === undefined ? { method, signal } : {
    method, signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
  });
}
