import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, Harness, MemoryStorage, type ConversationId } from '@earendil-works/pi-durable';
import { expect, it } from 'vitest';
import { Chat } from '../src/chat.ts';
import { createTranscriptIndex } from '../src/transcript-search.ts';

it.each([3, 50])('links low-ranked messages when %i results match by title', async titleCount => {
  const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, context);
  const index = createTranscriptIndex(harness);
  try {
    const ids: ConversationId[] = [];
    const best = 'Look for the lighthouse.';
    const entry = await harness.commit(async tx => {
      async function add(title: string) {
        const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } });
        ids.push(id);
        (await tx.doc(Chat, id)).title = title;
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
    const results = await index.search('lighthouse');
    expect(results.get(ids[0])).toEqual({ snippet: best, messageId: entry.id + '.1' });
    expect(results.get(ids[1])?.snippet).toBe('Lighthouse trail.');
    expect(results.get(ids[2])).toBeNull();
    const titles = ids.slice(0, titleCount).reverse();
    const bodies = ids.slice(titleCount).reverse();
    expect([...results.keys()]).toEqual([...titles, ...bodies].slice(0, 50));
  } finally {
    index.close();
    await harness.close(context);
  }
});

it('keeps BM25 independent of searches in the other tab and removes chats that move', async () => {
  const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, context);
  const index = createTranscriptIndex(harness);
  try {
    const ids: ConversationId[] = [];
    await harness.commit(async tx => {
      for (const content of ['beta beta', 'alpha alpha', ...Array<string>(9).fill('alpha filler')]) {
        const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } });
        (await tx.doc(Chat, id)).archived = ids.length >= 2;
        ids.push(id);
        await tx.appendEntry(id, { kind: 'test.note', model: [{ role: 'user', content, timestamp: 1 }] });
      }
    }, context);
    const recent = async () => [...await index.search('alpha beta')];
    const before = await recent();
    for (const repeated of ['BETA', 'BÉTA']) expect([...await index.search('alpha beta ' + repeated)]).toEqual(before);
    expect(before.map(([id]) => id)).toEqual([ids[1], ids[0]]);
    expect((await index.search('alpha beta', true)).size).toBe(9);
    expect(await recent()).toEqual(before);

    const move = (archived: boolean) => harness.commit(async tx => {
      for (const id of ids.slice(2)) (await tx.doc(Chat, id)).archived = archived;
    }, context);
    await move(false);
    expect((await recent())[0][0]).toBe(ids[0]);
    expect((await index.search('alpha beta', true)).size).toBe(0);
    await move(true);
    expect(await recent()).toEqual(before);
    expect((await index.search('alpha beta', true)).size).toBe(9);
  } finally {
    index.close();
    await harness.close(context);
  }
});

it('cancels a warm ranking pass without leaking its partial matches into the next query', async () => {
  const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, context);
  const index = createTranscriptIndex(harness);
  try {
    const id = await harness.commit(async tx => {
      const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      await tx.doc(Chat, id);
      const model = Array.from({ length: 2048 }, () => ({ role: 'user' as const, content: 'reconnect', timestamp: 1 }));
      await tx.appendEntry(id, { kind: 'test.group', model });
      return id;
    }, context);
    const expected = await index.search('reconnect');
    expect(expected.has(id)).toBe(true);
    const cancel = new AbortController();
    const ranking = index.search('reconnect', false, cancel.signal);
    setImmediate(() => cancel.abort());
    await expect(ranking).rejects.toMatchObject({ name: 'AbortError' });
    expect((await index.search('unrelated')).size).toBe(0);
    expect(await index.search('reconnect')).toEqual(expected);
  } finally {
    index.close();
    await harness.close(context);
  }
});
