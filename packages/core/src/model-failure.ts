import type { ModelFailureReason } from './contracts.ts';

// Provider diagnostics can quote prompts, headers, or tool payloads. Only return a fixed reason and HTTP status.
export function modelFailure(detail: unknown): { reason: ModelFailureReason; status?: number } {
  const text = typeof detail === 'string' ? detail.slice(0, 4096).replace(/^Summarization failed: /, '') : '';
  const refresh = /^OAuth refresh failed for openai(?:: |$)/i.exec(text);
  const match = refresh
    ? /^OpenAI OAuth token request failed \(([45]\d{2})\)/i.exec(text.slice(refresh[0].length))
    : /^(?:HTTP\s+|[\w -]+ API error \()?([45]\d{2})\b/i.exec(text);
  let status = match ? Number(match[1]) : undefined;
  // Pi returns Gemini's JSON error envelope without an HTTP prefix.
  if (text.startsWith('{')) {
    try {
      const code = JSON.parse(text)?.error?.code;
      if (Number.isInteger(code) && code >= 400 && code < 600) status = code;
    } catch { /* Malformed or truncated diagnostic. */ }
  }
  return { reason: failureReason(text, status, !!refresh), ...(status !== undefined && { status }) };
}

function failureReason(text: string, status: number | undefined, refresh: boolean): ModelFailureReason {
  if (/^Compaction failed:|^Compaction was aborted$/.test(text)) return 'compaction';
  if (/^Summarization (?:hit the token limit|attempted to call a tool|produced no text)/.test(text)) return 'incomplete_summary';
  if (/^The host stopped while |^Compaction was interrupted /.test(text)) return 'interrupted';
  if (refresh && (status === 401 || status === 403 ||
      /"(?:code|error)"\s*:\s*"(?:invalid_grant|invalid_client|unauthorized_client|refresh_token_(?:reused|expired|revoked))"|does not contain an issued client ID/i.test(text))) return 'chatgpt_reconnect';
  if (status === 401 || /invalid[_ ]api[_ ]key|API_KEY_INVALID|API key (?:not valid|was reported as leaked)/i.test(text)) return 'authentication';
  if (status === 402 || /credit balance is too low|billing_error/i.test(text)) return 'quota';
  if (/insufficient_quota|quota exceeded|exceeded your current quota|billing limit|usage[_ -]?limit|free-models-per-day/i.test(text)) return 'quota';
  if (status === 429 || /rate[_ -]?limit|too many requests/i.test(text)) return 'rate_limit';
  if (/context[_ ]length[_ ]exceeded|exceeds the context window|prompt (?:is )?too long/i.test(text)) return 'context_limit';
  if ((status !== undefined && status >= 500) || /overloaded|service unavailable|connection error|fetch failed/i.test(text)) return 'unavailable';
  if (refresh) return 'chatgpt_refresh';
  if (status === 400 && /"code"\s*:\s*"invalid_encrypted_content"/i.test(text)) return 'conversation_state';
  if (status === 400 || status === 403 || status === 404 || status === 422) return 'request_rejected';
  return 'unknown';
}
