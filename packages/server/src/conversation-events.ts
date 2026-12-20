import { overlap } from '@earendil-works/chord/delta';
import type { Context, Handler } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { ChatMessage, ConversationSnapshot, PipalRuntime } from '@pipal/core';
import { conversationHeartbeatMs } from '@pipal/core/contracts';

type Path = (string | number)[];
type Edit = ['set', Path, unknown] | ['delete', Path] | ['slice', Path, number, number, string | unknown[]];
const streamCacheControl = 'no-store, no-transform';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sameMessage(before: ChatMessage, after: ChatMessage) {
  if (before === after) return true;
  if (before.id !== after.id) return false;
  const edits: Edit[] = [];
  diff(before, after, edits);
  return edits.length === 0;
}

function diff(before: unknown, after: unknown, edits: Edit[], path: Path = []) {
  if (before === after) return;
  if (typeof before === 'string' && typeof after === 'string' && before.length >= 32) {
    // Shared log prefixes can match several times before the retained tail.
    const kept = overlap(before, after, Math.min(before.length, after.length), 128);
    if (kept >= 32) {
      edits.push(['slice', path, before.length - kept, before.length, after.slice(kept)]);
      return;
    }
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    if (!before.length && !after.length) return;
    if (path.length === 1 && path[0] === 'messages') {
      // Committed windows generally append entries, or drop a prefix and append.
      const start = after.length ? before.findIndex(message => sameMessage(message, after[0])) : -1;
      if (start >= 0) {
        let kept = 1;
        while (start + kept < before.length && kept < after.length &&
          sameMessage(before[start + kept], after[kept])) kept++;
        if (start !== 0 || kept !== before.length || kept !== after.length) {
          edits.push(['slice', path, start, start + kept, after.slice(kept)]);
        }
        return;
      }
    } else if (before.length === after.length) {
      before.forEach((value, index) => diff(value, after[index], edits, [...path, index]));
      return;
    }
  } else if (record(before) && record(after)) {
    // Optional fields set to undefined are absent on the wire.
    for (const key of Object.keys(before)) {
      if (before[key] !== undefined && (!Object.hasOwn(after, key) || after[key] === undefined)) {
        edits.push(['delete', [...path, key]]);
      }
    }
    for (const key of Object.keys(after)) {
      const value = after[key];
      if (value === undefined || value === before[key]) continue;
      diff(Object.hasOwn(before, key) ? before[key] : undefined, value, edits, [...path, key]);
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
        // The watch yields read-only public snapshots and reuses unchanged message windows.
        let previous: ConversationSnapshot | undefined;
        let revision = 0;
        while (!update.done && !signal.aborted) {
          const current = update.value;
          let event = 'snapshot';
          let data: string | undefined;
          if (delta && previous) {
            const edits: Edit[] = [];
            diff(previous, current, edits);
            if (edits.length) {
              event = 'delta';
              data = JSON.stringify({ version: 1, revision: ++revision, edits });
            }
          } else {
            if (compact && previous?.messages === current.messages) event = 'update';
            const snapshot = event === 'update' ? { ...current, messages: undefined } : current;
            data = JSON.stringify({ version: 1, snapshot });
          }
          // JSON escapes CR and LF, so the frame fits on one SSE data line.
          if (data !== undefined) await stream.write('event: ' + event + '\ndata: ' + data + '\n\n');
          previous = current;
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
