import { int, obj, opt, str } from '@earendil-works/pi-schema';

export const bashDefinition = {
  name: 'bash',
  description: 'Run Bash in the selected project. Local and SSH projects support network access and services managed by Docker or the account. Offline Docker projects run without network access in /workspace.',
  parameters: obj({
    command: str({ minLength: 1 }),
    description: opt(str({ description: 'Short purpose for the transcript.' })),
    working_dir: opt(str({ description: 'Relative to the selected project, or an absolute directory inside it.' })),
    timeout: opt(int({ minimum: 1, maximum: 3600, description: 'Foreground command timeout in seconds. Defaults to 60.' }))
  }),
  replay: 'unsafe',
  outputLimits: { retain: 'tail' }
} as const;

export const cloneDefinition = {
  name: 'git_clone',
  description: 'Clone a user-requested HTTP(S) Git repository into a new directory in the offline Docker project at /workspace.',
  parameters: obj({
    url: str({ minLength: 1, maxLength: 4096, description: 'Repository clone URL, without credentials, query, or fragment.' }),
    directory: str({ minLength: 1, maxLength: 255, description: 'New directory name directly under /workspace.' })
  }),
  replay: 'unsafe',
  outputLimits: { retain: 'tail' }
} as const;
