import type { Context } from '@earendil-works/chord/context';
import { boundOutput, sanitizeOutput } from '@earendil-works/chord/output';
import { defineExtension, defineTool, type Extension, type ToolRegistration } from '@earendil-works/pi-durable';
import { int, num, obj, opt, str } from '@earendil-works/pi-schema';
import { projectShellName } from './extension-names.ts';

// Pi coerces integer inputs by truncation. Validate whole lines before slicing or opening a file.
const wholeLine = { minimum: 1, maximum: Number.MAX_SAFE_INTEGER, multipleOf: 1 };
export const projectReadParameters = obj({
  path: str({ minLength: 1, description: 'Relative or absolute path inside the project.' }),
  offset: opt(num({ ...wholeLine, description: 'First line, starting at 1.' })),
  limit: opt(num({ ...wholeLine, description: 'Maximum lines to return.' }))
});

const bashArguments = {
  command: str({ minLength: 1 }),
  description: opt(str({ description: 'Short purpose for the transcript.' })),
  working_dir: opt(str({ description: 'Relative to the selected project, or an absolute directory inside it.' }))
};

export const bashDefinition = {
  name: 'bash',
  description: 'Run Bash in the selected project. Local and SSH projects support network access and services managed by Docker or the account. Docker shell commands run without network access in /workspace.',
  parameters: obj({
    ...bashArguments,
    timeout: opt(int({ minimum: 1, maximum: 3600, description: 'Foreground command timeout in seconds. Defaults to 60.' }))
  }),
  replay: 'unsafe',
  outputLimits: { retain: 'tail' }
} as const;

export function checkBashCommand(command: string) {
  if (!command.trim() || command.includes('\0')) throw new Error('Supply a non-empty Bash command.');
}

const head = { retain: 'head', maxBytes: 4 * 1024, maxLines: 200 } as const;
const tail = { retain: 'tail', maxBytes: 12 * 1024, maxLines: 1000 } as const;
type RunBash = (input: { command: string; cwd?: string; timeout: number }, output: (text: string) => void, ctx: Context) => Promise<number>;

export function projectShell(run: RunBash, extra: readonly ToolRegistration[] = []): Extension {
  const bash = defineTool({
    ...bashDefinition,
    async execute({ command, working_dir: cwd, timeout = 60 }, api, ctx) {
      checkBashCommand(command);
      let first = '', last = '';
      const code = await run({ command, cwd, timeout }, chunk => {
        api.output(chunk);
        // Keep one extra character for partial lines. Defer UTF-8 and line counting until the command exits.
        if (first.length <= head.maxBytes) first += chunk.slice(0, head.maxBytes + 1 - first.length);
        last = chunk.length > tail.maxBytes ? chunk : last + chunk;
        if (last.length > 2 * tail.maxBytes) last = last.slice(-tail.maxBytes - 1);
      }, ctx);
      const retained = api.retainedOutput();
      // Cut before stripping terminal escapes. A sanitized tail can otherwise overlap the head.
      const text = retained.truncated
        ? sanitizeOutput(boundOutput(first, head).text).replace(/\n$/, '') + '\n[... output omitted ...]\n' +
          sanitizeOutput(boundOutput(last, tail).text)
        : retained.text;
      return { output: text ? [{ type: 'text', text }] : [], isError: code !== 0, diagnostics: [{
        severity: code === 0 ? 'info' : 'error', code: 'exit_code', message: `Project command exited with code ${code}.`
      }] };
    }
  });
  return defineExtension({ name: projectShellName, tools: [bash, ...extra] });
}

export const bashBackgroundDefinition = {
  name: 'bash_background',
  description: 'Start a long Bash command in this local project and return its job ID. Use background_jobs to check progress or read the output tail, and stop_background_job to stop it.',
  parameters: obj({
    ...bashArguments,
    timeout: opt(int({ minimum: 1, maximum: 3600, description: 'Job lifetime in seconds. Defaults to 3600.' }))
  }),
  replay: 'unsafe'
} as const;

const jobId = str({ description: 'Job ID returned by bash_background or background_jobs.' });
export const backgroundJobsDefinition = {
  name: 'background_jobs',
  description: 'List recent background jobs in this local project, or inspect one job with its latest output by ID.',
  parameters: obj({ id: opt(jobId) }),
  replay: 'safe',
  // A 16 KiB tail can expand to six times its size when JSON escapes control bytes.
  outputLimits: { maxBytes: 100 * 1024 }
} as const;

export const stopBackgroundJobDefinition = {
  name: 'stop_background_job',
  description: 'Request that an existing background job in this local project stop. Check background_jobs for its final status.',
  parameters: obj({ id: jobId }),
  replay: 'unsafe'
} as const;

export const cloneDefinition = {
  name: 'git_clone',
  description: 'Clone a user-requested HTTP(S) Git repository into a new directory in the Docker project at /workspace.',
  parameters: obj({
    url: str({ minLength: 1, maxLength: 4096, description: 'Repository clone URL, without credentials, query, or fragment.' }),
    directory: str({ minLength: 1, maxLength: 255, description: 'New directory name directly under /workspace.' })
  }),
  replay: 'unsafe',
  outputLimits: { retain: 'tail' }
} as const;
