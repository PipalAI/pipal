import type { UiExtension } from '../../lib/ui-extensions';
import Starters from './Starters.svelte';
import { starters, insertStarter } from './prompts';

export default {
  id: 'prompt-starters',
  composerActions: Starters,
  commands: [{
    command: '/starter',
    label: 'Insert a prompt starter',
    available: context => context.canEditDraft && !context.conversationId,
    run(context) {
      const [, prompt] = starters(context.profile)[0];
      insertStarter(context, prompt);
    }
  }]
} satisfies UiExtension;
