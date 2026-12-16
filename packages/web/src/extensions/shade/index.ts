import type { UiExtension } from '../../lib/ui-extensions';
import Appearance from './Appearance.svelte';
import { appearanceCommands } from './appearance/commands';
import Home from './Home.svelte';
import HeaderActions from './HeaderActions.svelte';
import { noteCommands, searchNotes } from './notes/commands';

export default {
  id: 'shade',
  usesHostExtensions: true,
  appearance: Appearance,
  newConversation: Home,
  headerActions: HeaderActions,
  commands: [...appearanceCommands, ...noteCommands],
  search: searchNotes
} satisfies UiExtension;
