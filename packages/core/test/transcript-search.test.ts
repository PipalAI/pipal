import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, Harness, MemoryStorage, type ConversationId } from '@earendil-works/pi-durable';
import { expect, it } from 'vitest';
import { createTranscriptIndex } from '../src/transcript-search.ts';

it.each([3, 50])('links low-ranked messages when %i results match by title', async titleCount => {
  const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, context);
  const index = createTranscriptIndex(harness);
  try {
    const chats = new Map<ConversationId, { title: string }>();
    const best = 'Look for the lighthouse.';
    const entry = await harness.commit(async tx => {
      async function add(title: string) {
        const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } });
        chats.set(id, { title });
        return id;
      }
      const notes = await tx.appendEntry(await add('Lighthouse notes'), {
        kind: 'test.group', model: [
          { role: 'system', content: 'Lighthouse', timestamp: 0 },
          { role: 'user', content: best, timestamp: 1 },
          { role: 'user', content: 'A longer message mentioning the lighthouse much later.', timestamp: 2 }
        ]
      });
      await tx.appendEntry(await add('Lighthouse walk'), {
        kind: 'test.note', model: [{ role: 'user', content: 'Lighthouse trail.', timestamp: 1 }]
      });
      for (let i = 2; i < titleCount; i++) await add('Lighthouse plans');
      // All 50 body-only matches outrank the visible messages in the title hits.
      for (let i = 0; i < 50; i++) {
        const id = await add('Trip');
        await tx.appendEntry(id, { kind: 'test.note', model: [{ role: 'user', content: 'Lighthouse', timestamp: 1 }] });
      }
      return notes;
    }, context);
    const ids = [...chats.keys()];
    await index.update(ids);
    const results = index.search(chats, 'lighthouse');
    expect(results.get(ids[0])).toEqual({ snippet: best, messageId: entry.id + '.1' });
    expect(results.get(ids[1])?.snippet).toBe('Lighthouse trail.');
    expect(results.get(ids[2])).toBeNull();
    const titles = ids.slice(0, titleCount);
    const bodies = ids.slice(titleCount).reverse();
    expect([...results.keys()]).toEqual([...titles, ...bodies].slice(0, 50));
  } finally {
    index.close();
    await harness.close(context);
  }
});
