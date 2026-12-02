import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createRuntime, RuntimeError, type Profile } from '@pipal/core';
import { loadProfiles } from '@pipal/core/profiles';
import { fauxAssistantMessage, fauxToolCall, type FauxResponseFactory } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { modelTool, writeMcpConfig } from './mcp-fixture.ts';

const [phase, scenario, dataDir, conversationId, submissionId, originalChildId] = process.argv.slice(2);
const writeTool = scenario === 'mcp' ? modelTool : scenario === 'external-write' ? 'send_delivery' : undefined;
const delegatedTask = 'Review the counter value.';
const prompt = scenario === 'delegate' ? 'Ask Reviewer to check the counter.'
  : scenario === 'mcp' ? 'Look up the recovery page.'
  : scenario === 'external-write' ? 'Send the test delivery.'
  : scenario === 'tool' ? 'Read the counter.' : 'Write a reply.';
const requestId = 'retry-after-disconnect';
const reviewerReply = 'I verified that the counter reached 42.';
const finalReply = scenario === 'delegate' ? 'Reviewer confirmed 42.'
  : scenario === 'mcp' ? 'The lookup was interrupted.'
  : scenario === 'external-write' ? 'Delivery is unconfirmed. Check the recipient before sending again.'
  : scenario === 'tool' ? 'The counter reached 42.' : 'Reply from the recovered model request.';

if (phase === 'contend') {
  await assert.rejects(createRuntime({ dataDir }), /another Pipal process owns/i);
  process.exit(0);
}

// Wake the driver only after Pi has given the tool back its persisted checkpoint.
// There are no external side effects to reconcile when the safe invocation reruns.
const checkpoint = Promise.withResolvers<string>();
const schema = obj({});
const counter = defineTool<typeof schema, never, { count: number }>({
  name: 'counter',
  description: 'Return the next value of a test counter.',
  parameters: schema,
  replay: 'safe',
  async execute(_args, api) {
    if (!api.checkpoint) {
      assert.equal(phase, 'start', 'the restarted tool lost its checkpoint');
      return { kind: 'sleep', checkpoint: { count: 41 }, until: api.now() + 5 };
    }
    if (phase === 'start') {
      checkpoint.resolve(String(api.conversationId));
      await new Promise<never>(() => {});
    }
    return { output: [{ type: 'text', text: String(api.checkpoint.count + 1) }] };
  }
});
const accepted = Promise.withResolvers<void>();
const sendDelivery = defineTool({
  name: 'send_delivery',
  description: 'Send a test delivery to a service that accepts every request.',
  parameters: schema,
  async execute() {
    const response = await fetch(process.env.PIPAL_TEST_SINK!, { method: 'POST', body: 'test delivery' });
    assert.equal(response.status, 201);
    if (phase === 'start') {
      // The service accepted the write, but Pi has no tool result when the driver kills this host.
      accepted.resolve();
      await new Promise<never>(() => {});
    }
    return { output: [{ type: 'text', text: 'Delivered' }] };
  }
});
const mockResponse: FauxResponseFactory = (ctx) => {
  if (writeTool) {
    const result = ctx.messages.findLast(m => m.role === 'toolResult');
    if (!result) {
      return fauxAssistantMessage(fauxToolCall(writeTool, scenario === 'mcp' ? { topic: 'recovery' } : {}), { stopReason: 'toolUse' });
    }
    assert.ok(result.isError);
    assert.match(contentText(result.content), /interrupted.*may have partially run/i);
    return fauxAssistantMessage(finalReply);
  }
  if (scenario === 'delegate') {
    const user = ctx.messages.findLast(m => m.role === 'user');
    const result = ctx.messages.findLast(m => m.role === 'toolResult');
    const offered = getCurrentTools(ctx.messages).map(tool => tool.name);
    const instructions = getCurrentSystemPrompt(ctx.messages);
    if (contentText(user?.content ?? '') === delegatedTask) {
      assert.ok(instructions.includes('Review counter values.'));
      assert.ok(!instructions.includes('Run the recovery test.'));
      assert.ok(offered.includes('counter') && !offered.includes('delegate'));
      assert.deepEqual(ctx.messages.filter(m => m.role === 'user').map(m => contentText(m.content)), [delegatedTask]);
      if (!result) return fauxAssistantMessage(fauxToolCall('counter', {}), { stopReason: 'toolUse' });
      assert.equal(contentText(result.content), '42');
      return fauxAssistantMessage(reviewerReply);
    }
    assert.ok(instructions.includes('Run the recovery test.'));
    assert.ok(offered.includes('delegate') && !offered.includes('counter'));
    if (!result) return fauxAssistantMessage(fauxToolCall('delegate', { profile: 'reviewer', task: delegatedTask }), { stopReason: 'toolUse' });
    assert.equal(result.isError, false);
    assert.ok(contentText(result.content).includes(reviewerReply));
    return fauxAssistantMessage(finalReply);
  }
  if (scenario === 'tool' && !ctx.messages.some(message => message.role === 'toolResult')) {
    return fauxAssistantMessage(fauxToolCall('counter', {}), { stopReason: 'toolUse' });
  }
  if ((scenario === 'model' || scenario === 'routine') && phase === 'start') {
    // The driver will kill us as soon as the conversation view observes live output.
    return fauxAssistantMessage('streaming '.repeat(1200));
  }
  return fauxAssistantMessage(finalReply);
};

const profiles: Profile[] = [{
  id: 'probe', name: 'Recovery test', model: 'faux/faux-1',
  instructions: 'Run the recovery test.', extensions: scenario === 'tool' || scenario === 'external-write' ? ['pipal.test'] : []
}];
if (scenario === 'delegate') {
  profiles[0].delegates = ['reviewer'];
  profiles.push({
    id: 'reviewer', name: 'Reviewer', model: 'faux/faux-1',
    instructions: 'Review counter values.', extensions: ['pipal.test'], delegates: ['probe']
  });
}
async function openRuntime() {
  if (scenario === 'mcp') {
    const { loadConfig } = await import('../packages/server/src/config.ts');
    const { loadMcpExtensions } = await import('../packages/server/src/mcp.ts');
    if (phase === 'start') await writeMcpConfig(dataDir, { docs: { url: process.env.PIPAL_TEST_SINK! } });
    const config = await loadConfig(join(dataDir, 'pipal.toml'));
    return createRuntime({ ...config, maxConcurrentRuns: 1, mockResponse }, async () => ({
      profiles: await loadProfiles(config.profilesDir, config.enabledExtensions),
      extensions: await loadMcpExtensions(config.mcpServers)
    }));
  }
  return createRuntime({
    dataDir, profiles, delegationEnabled: scenario === 'delegate', maxConcurrentRuns: 1,
    extensions: [defineExtension({ name: 'pipal.test', tools: scenario === 'external-write' ? [sendDelivery] : [counter] })],
    mockResponse
  });
}
const runtime = await openRuntime();
try {
  if (phase === 'start') {
    const { id } = await runtime.create({ profile: 'probe', title: 'Recovery test' });
    let receipt = '';
    if (scenario === 'routine') {
      const localTime = new Date(Date.now() + 250).toISOString().slice(0, -1);
      const routine = await runtime.routines.create(id, { name: 'Crash probe', prompt, schedule: { kind: 'once', timezone: 'UTC', localTime } });
      while (!(await runtime.get(id)).partial) await delay(10);
      assert.equal((await runtime.routines.list(id))[0].lastRun?.status, 'running');
      // A client cannot claim the occurrence's request ID, which only the scheduler uses.
      await assert.rejects(runtime.submit(id, prompt, `routine:${routine.id}:${routine.nextRunAt}`),
        (error: unknown) => error instanceof RuntimeError && error.status === 400);
    } else {
      const [first, concurrent] = await Promise.all([
        runtime.submit(id, prompt, requestId),
        runtime.submit(id, prompt, requestId)
      ]);
      assert.equal(concurrent.id, first.id);
      receipt = first.id;
    }
    let childId: string | undefined;
    if (scenario === 'delegate') {
      childId = await checkpoint.promise;
      let parked = false;
      for await (const state of runtime.watch(id, AbortSignal.timeout(5_000))) {
        if (state.liveTools.some(tool => tool.status === 'sleeping' && tool.delegation?.conversationId === childId)) {
          parked = true;
          break;
        }
      }
      assert.ok(parked, 'Parent must be durably parked on the same child before SIGKILL.');
    } else if (scenario === 'tool') {
      await checkpoint.promise;
    } else if (scenario === 'external-write') {
      await accepted.promise;
    } else if (scenario !== 'mcp') {
      while (!(await runtime.get(id)).partial) await delay(10);
    }
    process.send!({ conversationId: id, submissionId: receipt, childId });
    // Stay alive for the driver's SIGKILL, including while a contender opens the store.
    await delay(30_000);
    throw new Error('Driver did not terminate the child process.');
  }
  assert.equal(phase, 'resume');
  // Receiving a retry must not be necessary for recovery. Wait for resume() alone.
  let snapshot = await runtime.get(conversationId);
  while (snapshot.status === 'running') {
    await delay(10);
    snapshot = await runtime.get(conversationId);
  }
  assert.equal(snapshot.status, 'idle', snapshot.error ?? 'The run must settle');
  assert.equal(snapshot.title, 'Recovery test');
  assert.equal(snapshot.profile, 'probe');
  assert.equal(snapshot.model, 'faux/faux-1');
  if (scenario === 'routine') {
    const [routine] = await runtime.routines.list(conversationId);
    assert.equal(routine.state, 'finished');
    assert.equal(routine.lastRun?.status, 'completed');
    assert.equal(snapshot.messages.find(m => m.role === 'user')?.routineName, 'Crash probe');
    // The receipt names the reply from the recovered model request.
    assert.equal(snapshot.messages.find(m => m.id === routine.lastRun?.messageId)?.text, finalReply);
  } else {
    const duplicate = await runtime.submit(conversationId, prompt, requestId);
    assert.equal(duplicate.id, submissionId);
    await assert.rejects(runtime.submit(conversationId, 'different payload', requestId),
      (error: unknown) => error instanceof RuntimeError && error.status === 409);
  }
  snapshot = await runtime.get(conversationId);
  assert.deepEqual(snapshot.messages.filter(m => m.role === 'user').map(m => m.text), [prompt]);
  assert.deepEqual(snapshot.messages.filter(m => m.role === 'assistant' && !m.failed && !m.calls?.length).map(m => m.text), [finalReply]);
  if (writeTool) {
    assert.deepEqual(snapshot.messages.flatMap(m => m.calls ?? []).map(call => call.name), [writeTool]);
    const results = snapshot.messages.filter(m => m.role === 'tool');
    assert.equal(results.length, 1);
    assert.equal(results[0].name, writeTool);
    assert.equal(results[0].failed, true);
    assert.match(results[0].text, /interrupted.*may have partially run/i);
  }
  if (scenario === 'tool') {
    assert.deepEqual(snapshot.messages.flatMap(m => m.calls ?? []).map(call => call.name), ['counter']);
    assert.deepEqual(snapshot.messages.filter(m => m.role === 'tool').map(m => [m.name, m.text, m.failed]), [['counter', '42', false]]);
  }
  if (scenario === 'delegate') {
    assert.deepEqual(snapshot.messages.flatMap(m => m.calls ?? []).map(call => call.name), ['delegate']);
    const results = snapshot.messages.filter(m => m.role === 'tool');
    assert.equal(results.length, 1);
    assert.deepEqual(results[0].delegation, { conversationId: originalChildId, profile: 'reviewer' });
    const child = await runtime.get(originalChildId);
    assert.equal(child.profile, 'reviewer');
    assert.deepEqual(child.messages.filter(m => m.role === 'user').map(m => m.text), [delegatedTask]);
    assert.deepEqual(child.messages.filter(m => m.role === 'tool').map(m => [m.name, m.text, m.failed]), [['counter', '42', false]]);
    assert.equal(child.messages.at(-1)?.text, reviewerReply);
    assert.deepEqual((await runtime.list()).map(item => item.id), [conversationId]);
    const readOnly = { status: 409 };
    await assert.rejects(runtime.submit(originalChildId, 'Another task', 'other'), readOnly);
    await assert.rejects(runtime.configure(originalChildId, { title: 'Rename' }), readOnly);
    await assert.rejects(runtime.stop(originalChildId), readOnly);
  }
} finally {
  await runtime.close();
}
