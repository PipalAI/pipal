import type { UiContext } from '../../lib/ui-extensions';

type Starter = [label: string, prompt: string];

export const starters: Starter[] = [
  ['Explain a concept', 'Help me understand this concept with a concrete example: '],
  ['Research recent news', 'Research the latest news on this topic, check the dates, and link to the sources: '],
  ['Compare options', 'Help me weigh the trade-offs between these options: '],
  ['Polish a draft', 'Polish this draft for clarity while keeping my voice: '],
  ['Plan a project', 'Break this project into steps and help me choose where to start: '],
  ['Debug a problem', 'Help me debug this issue. Here is what I expected and what happened: '],
  ['Implement a feature', 'Help me implement this feature in my existing code: '],
  ['Review a patch', 'Review this patch and highlight the most consequential issues: '],
  ['Find test gaps', 'Suggest test cases for the edge conditions in this code: '],
  ['Check RAM usage', 'Which processes are using the most RAM on the Pipal host? '],
  ['Read a log', 'Help me interpret this log and decide what to check next: '],
  ['Diagnose a service', 'Help me diagnose this service issue. The symptoms are: ']
];

const prefixes = [
  ...starters.map(([, prompt]) => prompt),
  // Replace a saved starter from before the specialist profiles were consolidated.
  'Ask Code reviewer to check this patch for regressions, then explain which findings you agree with: '
];

export function insertStarter(context: UiContext, prompt: string) {
  const previous = prefixes.find(prefix => context.draft.startsWith(prefix));
  context.setDraft(prompt + context.draft.slice(previous?.length ?? 0));
}
