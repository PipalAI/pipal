import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createRuntime, type PipalRuntime } from '@pipal/core';

it('streams through Pi AI’s OpenAI Responses adapter and persists a model change', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pipal-provider-'));
  const apiKey = 'sk-offline-test-fixture';
  vi.stubEnv('OPENAI_API_KEY', apiKey);
  const model = 'gpt-5-mini';
  const item = { id: 'msg_1', type: 'message', role: 'assistant' };
  const finalItem = { ...item, content: [{ type: 'output_text', text: 'It works.' }] };
  const terminal = { id: 'resp_1', status: 'completed', output: [finalItem], usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } };
  const release = Promise.withResolvers<void>();
  const frame = (event: object) => new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n');
  const efforts: string[] = [];
  const imageData = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZ9sAAAAASUVORK5CYII=';
  const intercepted = vi.fn(async (url: string, init: RequestInit) => {
    expect(String(url)).toBe('https://api.openai.com/v1/responses');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer ' + apiKey);
    const payload = JSON.parse(String(init.body));
    expect(payload).toMatchObject({ model, stream: true });
    expect(payload.input).toEqual(expect.arrayContaining([expect.objectContaining({
      role: 'user', content: expect.arrayContaining([expect.objectContaining({
        type: 'input_image', image_url: 'data:image/png;base64,' + imageData
      })])
    })]));
    efforts.push(payload.reasoning.effort);
    if (efforts.length === 2) {
      expect(JSON.stringify(payload.input)).toContain('It works.');
      expect(JSON.stringify(payload.input)).toContain('Continue.');
    }
    const bytes = new ReadableStream({
      async start(controller) {
        controller.enqueue(frame({ type: 'response.output_item.added', output_index: 0, item }));
        controller.enqueue(frame({ type: 'response.output_text.delta', output_index: 0, delta: 'It' }));
        // Keep the stream open until the durable watch exposes the partial assistant response.
        await release.promise;
        controller.enqueue(frame({ type: 'response.output_text.delta', output_index: 0, delta: ' works.' }));
        controller.enqueue(frame({ type: 'response.output_item.done', output_index: 0, item: finalItem }));
        controller.enqueue(frame({ type: 'response.completed', response: terminal }));
        controller.close();
      }
    });
    return new Response(bytes, { headers: { 'Content-Type': 'text/event-stream' } });
  });
  vi.stubGlobal('fetch', intercepted);
  let runtime: PipalRuntime | undefined;
  try {
    runtime = await createRuntime({ dataDir, openaiModel: model });
    const { id, model: defaultModel } = await runtime.create();
    expect(defaultModel).toBe('openai/' + model);
    await runtime.configure(id, { model: 'openai/' + model, thinkingLevel: 'high' });
    await runtime.submit(id, 'Hello', 'openai-adapter-test', { attachments: ['test-image'], prepare: async () => [{
      id: 'test-image', name: 'pixel.png', mimeType: 'image/png', parts: [{ type: 'image', mimeType: 'image/png', data: imageData }]
    }] });
    const signal = AbortSignal.timeout(3000);
    for await (const view of runtime.watch(id, signal)) {
      expect(JSON.stringify(view)).not.toContain(apiKey);
      if (view.partial === 'It') release.resolve();
      if (view.status === 'failed') throw new Error('OpenAI adapter run failed: ' + view.error);
      if (view.messages.some(m => m.role === 'assistant') && view.status === 'idle') break;
    }
    expect(signal.aborted).toBe(false);
    expect(efforts).toEqual(['high']);
    const result = await runtime.get(id);
    expect(result.messages.at(-1)?.text).toBe('It works.');
    expect((await runtime.sessionInfo(id)).tokens).toMatchObject({ input: 10, output: 3, total: 13 });
    await runtime.close();
    runtime = await createRuntime({ dataDir, openaiModel: model });
    expect(await runtime.get(id)).toMatchObject({ model: 'openai/' + model, thinkingLevel: 'high' });
    await expect(runtime.configure(id, { model: 'faux/faux-1', thinkingLevel: 'high' })).rejects.toMatchObject({ status: 400 });
    expect(await runtime.get(id)).toMatchObject({ model: 'openai/' + model, thinkingLevel: 'high' });
    // Switch to a model that cannot express the former effort. Pi keeps the transcript.
    const switched = await runtime.configure(id, { model: 'faux/faux-1' });
    expect(switched.thinkingLevel).toBeNull();
    expect(switched.messages).toEqual(result.messages);
    const reopened = await runtime.configure(id, { model: 'openai/' + model, thinkingLevel: 'low' });
    expect(reopened.thinkingLevel).toBe('low');
    await runtime.submit(id, 'Continue.', 'continue-after-switch');
    const continuation = AbortSignal.timeout(3000);
    for await (const view of runtime.watch(id, continuation)) {
      if (view.status === 'idle' && view.messages.length === 4) break;
    }
    expect(continuation.aborted).toBe(false);
    expect(efforts).toEqual(['high', 'low']);
    expect((await runtime.configure(id, { thinkingLevel: null })).thinkingLevel).toBeNull();
  } finally {
    release.resolve();
    await runtime?.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(dataDir, { recursive: true, force: true });
  }
});
