import { int, obj, opt, str } from '@earendil-works/pi-schema';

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
