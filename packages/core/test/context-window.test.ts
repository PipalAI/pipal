import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import type { ToolResultMessage } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { estimateContextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { createRegistry, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import { expect, it, vi } from 'vitest';
import { measureContext } from '../src/context-window.ts';

it.each(['toolUse', 'length'] as const)('measures %s rounds across artifacts and failed attempts until a duplicate result', async stopReason => {
  const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, context);
  try {
    const conv = await harness.createConversation({ ownership: { kind: 'ownerless' } }, context);
    const calls = ['a', 'b'].map(id => fauxToolCall('read', {}, { id }));
    const assistant = fauxAssistantMessage(calls, { stopReason });
    assistant.usage = { ...assistant.usage, totalTokens: 120 };
    const partial = fauxAssistantMessage('incomplete');
    partial.usage = { ...partial.usage, totalTokens: 999 };
    const result = (toolCallId: string, text: string): ToolResultMessage => ({
      role: 'toolResult', toolCallId, toolName: 'read', content: [{ type: 'text', text }], isError: false, timestamp: 1
    });
    const entries = await conv.commit(async tx => [
      await tx.appendEntry(conv.id, { kind: 'pi.assistant', model: [assistant] }),
      await tx.appendEntry(conv.id, { kind: 'pipal.file-artifact', data: { title: 'example.txt', base64: 'YWJj' } }),
      await tx.appendEntry(conv.id, { kind: 'pi.tool-result', model: [result('b', 'second')] }),
      await tx.appendEntry(conv.id, { kind: 'pi.assistant', model: [{ ...partial, stopReason: 'aborted' }] }),
      await tx.appendEntry(conv.id, { kind: 'pi.assistant', model: [{ ...partial, stopReason: 'error' }] }),
      await tx.appendEntry(conv.id, { kind: 'pi.tool-result', model: [result('a', 'first')] }),
      await tx.appendEntry(conv.id, { kind: 'pi.user', model: [{ role: 'user', content: 'continue', timestamp: 2 }] }),
      await tx.appendEntry(conv.id, { kind: 'pi.tool-result', model: [result('a', 'duplicate')] })
    ], context);
    const read = vi.spyOn(conv, 'context');
    for (const [index, { id: at }] of entries.entries()) {
      const active = await conv.context(context, { at });
      const { tokens } = estimateContextTokens(active.messages);
      read.mockClear();
      expect(await measureContext(conv, entries.slice(0, index + 1), at)).toEqual({ used: tokens, reportedModel: null });
      expect(read).toHaveBeenCalledTimes(index === entries.length - 1 ? 1 : 0);
    }
  } finally { await harness.close(context); }
});
