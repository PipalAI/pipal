import { isDeepStrictEqual } from 'node:util';
import type { Context, Handler } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { PipalRuntime, ConversationSnapshot } from '@pipal/core';
import { conversationHeartbeatMs } from '@pipal/core/contracts';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Path = (string | number)[];
type Edit = ['set', Path, Json] | ['delete', Path] | ['slice', Path, number, number, string | Json[]];
const streamCacheControl = 'no-store, no-transform';

function diff(before: Json, after: Json, edits: Edit[], path: Path = []) {
  if (before === after) return;
  if (typeof before === 'string' && typeof after === 'string' && before.length >= 32) {
    // Try one suffix for a rolling output tail. Compare the entire overlap before reusing it.
    const start = before.indexOf(after.slice(0, 32), Math.max(0, before.length - after.length));
    if (start >= 0 && before.length - start >= 32 && after.startsWith(before.slice(start))) {
      edits.push(['slice', path, start, before.length, after.slice(before.length - start)]);
      return;
    }
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    if (!before.length && !after.length) return;
    if (path.length === 1 && path[0] === 'messages') {
      // Committed windows generally append entries, or drop a prefix and append.
      const start = after.length ? before.findIndex(message => isDeepStrictEqual(message, after[0])) : -1;
      if (start >= 0) {
        let kept = 1;
        while (start + kept < before.length && kept < after.length &&
          isDeepStrictEqual(before[start + kept], after[kept])) kept++;
        if (start !== 0 || kept !== before.length || kept !== after.length) {
          edits.push(['slice', path, start, start + kept, after.slice(kept)]);
        }
        return;
      }
    } else if (before.length === after.length) {
      before.forEach((value, index) => diff(value, after[index], edits, [...path, index]));
      return;
    }
  } else if (before && after && typeof before === 'object' && typeof after === 'object' &&
    !Array.isArray(before) && !Array.isArray(after)) {
    for (const key of Object.keys(before)) {
      if (!Object.hasOwn(after, key)) edits.push(['delete', [...path, key]]);
    }
    for (const [key, value] of Object.entries(after)) {
      if (Object.hasOwn(before, key)) diff(before[key], value, edits, [...path, key]);
      else edits.push(['set', [...path, key], value]);
    }
    return;
  }
  edits.push(['set', path, after]);
}

export function conversationEvents(
  runtime: PipalRuntime, session: (c: Context) => AbortSignal, shutdown?: AbortSignal
): Handler<{}, '/conversations/:id/events', {}, Promise<Response>> {
  return async c => {
    const id = c.req.param('id');
    // Hono dispatches HEAD to GET and discards the body. Avoid leaving a watch without a reader.
    if (c.req.method === 'HEAD') {
      await runtime.get(id);
      return c.body(null, 200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no', 'Cache-Control': streamCacheControl });
    }
    const owner = session(c);
    const disconnect = new AbortController();
    const signals = [disconnect.signal, c.req.raw.signal, owner];
    if (shutdown) signals.push(shutdown);
    const signal = AbortSignal.any(signals);
    const snapshots = runtime.watch(id, signal);
    // Open the watch before sending headers so a missing conversation still returns 404.
    const delta = c.req.query('delta') === '1';
    const compact = c.req.query('compact') === '1';
    let update = await snapshots.next();

    c.header('X-Accel-Buffering', 'no');
    const response = streamSSE(c, async stream => {
      stream.onAbort(() => disconnect.abort());
      const abortStream = () => stream.abort();
      // Release any blocked writes immediately on logout, session expiry or host shutdown.
      signal.addEventListener('abort', abortStream, { once: true });
      const heartbeat = setTimeout(async () => {
        await stream.write(delta ? 'event: ping\ndata: {}\n\n' : ': heartbeat\n\n');
        if (!signal.aborted) heartbeat.refresh();
      }, conversationHeartbeatMs);
      try {
        if (signal.aborted) return abortStream();
        let previousMessages: ConversationSnapshot['messages'] | undefined;
        let previous: { [key: string]: Json } | undefined;
        let revision = 0;
        while (!update.done && !signal.aborted) {
          const reused = previousMessages === update.value.messages;
          const snapshot = reused && (delta || compact) ? { ...update.value, messages: undefined } : update.value;
          let event = 'snapshot';
          let data: string | undefined;
          if (delta && previous) {
            // The watch yields the public projection, including approvals and artifact redaction.
            // Diff its JSON representation. A reused committed window is already serialized.
            const next: NonNullable<typeof previous> = JSON.parse(JSON.stringify(snapshot));
            if (reused) next.messages = previous.messages;
            const edits: Edit[] = [];
            diff(previous, next, edits);
            if (edits.length) {
              event = 'delta';
              data = JSON.stringify({ version: 1, revision: ++revision, edits });
            }
            previous = next;
          } else {
            if (compact && reused) event = 'update';
            data = JSON.stringify({ version: 1, snapshot });
            if (delta) previous = JSON.parse(data).snapshot;
          }
          // JSON escapes CR and LF, so the frame fits on one SSE data line.
          if (data !== undefined) await stream.write('event: ' + event + '\ndata: ' + data + '\n\n');
          previousMessages = update.value.messages;
          update = await snapshots.next();
        }
      } catch {
        if (!signal.aborted) await stream.writeSSE({ event: 'resync', data: '{"version":1}' });
      } finally {
        clearTimeout(heartbeat);
        signal.removeEventListener('abort', abortStream);
        disconnect.abort();
        await snapshots.return(undefined);
      }
    });
    // Intermediaries that recompress the stream can delay small updates and heartbeats.
    response.headers.set('Cache-Control', streamCacheControl);
    return response;
  };
}
