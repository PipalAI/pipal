import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { addAbortListener, once } from 'node:events';

// Wait for close so the backend drains both output pipes, even after the worker exits.
export async function waitForWorker(child: ChildProcessWithoutNullStreams, timeoutMs: number, signal?: AbortSignal,
  abort = () => { child.kill('SIGKILL'); }) {
  let timedOut = false;
  using _timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
  using _cancel = signal && !signal.aborted ? addAbortListener(signal, abort) : undefined;
  if (signal?.aborted) abort();
  child.stdin.on('error', () => {}); // An early failure is reported by the child.
  const [code, ended] = await once(child, 'close') as [number | null, NodeJS.Signals | null];
  return { code, ended, timedOut };
}
