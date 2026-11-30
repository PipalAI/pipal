import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';

const runFile = promisify(execFile);

// Callers select the executable and arguments. Never send raw stderr or the
// child's environment to the model, including in errors from execFile.
export async function runDiagnosticCommand(executable: string, args: string[], signal?: AbortSignal, allowNoMatch = false, maxBuffer = 4 * 1024 * 1024) {
  const env: NodeJS.ProcessEnv = process.platform === 'win32'
    ? { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot }
    : { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' };
  if (process.platform === 'linux' && args.includes('--user')) {
    env.XDG_RUNTIME_DIR = `/run/user/${process.getuid!()}`;
  }
  try {
    const { stdout } = await runFile(executable, args, {
      env, signal, timeout: 5000, maxBuffer, windowsHide: true, encoding: 'utf8'
    });
    return stdout;
  } catch (error) {
    signal?.throwIfAborted();
    if (allowNoMatch) {
      const failure = error as { code?: unknown; stderr?: string; stdout?: string };
      if (failure.code === 1 && !failure.stderr?.trim() && !failure.stdout?.trim()) return '';
    }
    throw new Error(`Could not collect host diagnostics with ${basename(executable)}.`);
  }
}
