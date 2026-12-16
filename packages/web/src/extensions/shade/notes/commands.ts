import type { UiCommand, UiContext, UiSearchResult } from '../../../lib/ui-extensions';
import { request } from './api.js';

export function notesAvailable(context: UiContext) {
  return context.hostExtensions?.includes('shade') ?? false;
}

export const noteCommands: UiCommand[] = [
  { command: '/notes', label: 'Open notes', available: notesAvailable, run() { window.dispatchEvent(new Event('shade:notes')); } },
  { command: '/new-note', label: 'New note', available: notesAvailable, run() { window.dispatchEvent(new Event('shade:new-note')); } }
];

export async function searchNotes(query: string, context: UiContext): Promise<UiSearchResult[]> {
  const term = query.trim().toLocaleLowerCase();
  if (!notesAvailable(context) || !term || term.startsWith('/')) return [];
  const { notes }: { notes: { id: string; title: string }[] } =
    await request('?scope=title&q=' + encodeURIComponent(term) + '&limit=12');
  return notes.filter(note => note.title.toLocaleLowerCase().includes(term)).slice(0, 12).map(note => ({
    id: 'note-' + note.id,
    label: note.title || 'Untitled',
    run() { window.dispatchEvent(new CustomEvent('shade:note', { detail: note.id })); }
  }));
}
