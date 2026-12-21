import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createRuntime, RuntimeError } from '@pipal/core';
import { loadAgent } from '@pipal/core/agent';
import { fauxAssistantMessage, fauxToolCall, type FauxResponseFactory } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { modelTool, writeMcpConfig } from './mcp-fixture.ts';
import { withoutRequestTime } from '../packages/core/src/request-time.ts';

const [phase, scenario, dataDir, conversationId, submissionId, originalChildId] = process.argv.slice(2);
const writeTool = scenario === 'mcp' ? modelTool : scenario === 'external-write' ? 'send_delivery' : undefined;
const delegatedTask = 'Review the counter value.';
const prompt = scenario === 'parallel' ? 'Delegate two counter checks and keep working.'
  : scenario === 'delegate' ? 'Ask Reviewer to check the counter.'
  : scenario === 'mcp' ? 'Look up the recovery page.'
  : scenario === 'external-write' ? 'Send the test delivery.'
  : scenario === 'tool' ? 'Read the counter.' : 'Write a reply.';
const requestId = 'retry-after-disconnect';
const reviewerReply = 'I verified that the counter reached 42.';
const finalReply = scenario === 'parallel' ? 'Both checks launched; parent work finished.'
  : scenario === 'delegate' ? 'Reviewer confirmed 42.'
  : scenario === 'mcp' ? 'The lookup was interrupted.'
  : scenario === 'external-write' ? 'Delivery is unconfirmed. Check the recipient before sending again.'
  : scenario === 'tool' ? 'The counter reached 42.' : 'Reply from the recovered model request.';

if (phase === 'contend') {
  await assert.rejects(createRuntime({ dataDir }), /another Pipal process owns/i);
  process.exit(0);
}

if (scenario === 'background') {
  const { loadWorkspaceLocations } = await import('../packages/server/src/workspace-locations.ts');
  const runtime = await createRuntime({ dataDir, mockResponse(ctx) {
    if (ctx.messages.at(-1)?.role === 'toolResult') return fauxAssistantMessage('Finished.');
    const user = ctx.messages.findLast(message => message.role === 'user');
    const { name, args } = JSON.parse(contentText(user ? withoutRequestTime(user) : ''));
    return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
  } }, () => loadWorkspaceLocations({ dataDir, enabledExtensions: ['pipal.bash'] }));
  try {
    if (phase === 'start') {
      await runtime.setWorkspaceSettings({ revision: runtime.workspaceSettings!.revision, enabled: ['local'], defaultLocation: 'local' });
    }
    const chat = await runtime.create({ location: 'local', project: 'Background recovery', yolo: true });
    async function call(name: string, args: Record<string, string | number>) {
      await runtime.submit(chat.id, JSON.stringify({ name, args }), randomUUID());
      for await (const snapshot of runtime.watch(chat.id, AbortSignal.timeout(5_000))) {
        if (snapshot.status === 'running') continue;
        assert.equal(snapshot.status, 'idle', snapshot.error);
        const result = snapshot.messages.findLast(message => message.role === 'tool');
        assert.equal(result?.name, name);
        assert.equal(result.failed, false, result.text);
        return JSON.parse(result.text);
      }
      throw new Error(`Timed out checking ${name}.`);
    }
    async function waitForJob(id: string, state: string) {
      const deadline = Date.now() + 5_000;
      do {
        const job = await call('background_jobs', { id });
        if (job.state === state && job.outputTail === 'still building\n') return;
        await delay(100);
      } while (Date.now() < deadline);
      assert.fail(`Job ${id} never reported ${state} with its output.`);
    }
    if (phase === 'start') {
      const job = await call('bash_background', { command: 'printf "still building\\n"; exec sleep 40', timeout: 40 });
      await waitForJob(job.id, 'running');
      process.send!({ conversationId: chat.id, submissionId: job.id });
      await delay(30_000);
      assert.fail('Driver did not terminate the child process.');
    }
    assert.equal(phase, 'resume');
    assert.notEqual(chat.id, conversationId);
    await waitForJob(submissionId, 'running');
    const stop = await call('stop_background_job', { id: submissionId });
    assert.equal(stop.id, submissionId);
    if (stop.stopRequested) assert.equal(stop.final, false);
    else assert.equal(stop.state, 'stopped');
    await waitForJob(submissionId, 'stopped');
  } finally {
    await runtime.close();
  }
  process.exit(0);
}

// Wake the driver only after Pi has given the tool back its persisted checkpoint.
// There are no external side effects to reconcile when the safe invocation reruns.
const checkpoint = Promise.withResolvers<string>();
const parallelCheckpoint = Promise.withResolvers<string>();
const checkpointChildren = new Set<string>();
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
      checkpointChildren.add(String(api.conversationId));
      if (checkpointChildren.size === 2) parallelCheckpoint.resolve([...checkpointChildren].join(','));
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
  if (scenario === 'delegate' || scenario === 'parallel') {
    const user = ctx.messages.findLast(m => m.role === 'user');
    const result = ctx.messages.findLast(m => m.role === 'toolResult');
    const offered = getCurrentTools(ctx.messages).map(tool => tool.name);
    const instructions = getCurrentSystemPrompt(ctx.messages);
    if (contentText(user ? withoutRequestTime(user) : '').startsWith(delegatedTask)) {
      assert.ok(instructions.includes('Run the recovery test.'));
      assert.ok(offered.includes('counter') && !offered.includes('delegate'));
      assert.equal(ctx.messages.filter(m => m.role === 'user').length, 1);
      if (!result) return fauxAssistantMessage(fauxToolCall('counter', {}), { stopReason: 'toolUse' });
      assert.equal(contentText(result.content), '42');
      return fauxAssistantMessage(reviewerReply);
    }
    assert.ok(instructions.includes('Run the recovery test.'));
    assert.ok(offered.includes('delegate') && offered.includes('counter'));
    if (scenario === 'parallel') {
      const launched = ctx.messages.filter(m => m.role === 'toolResult').length;
      if (launched < 2) return fauxAssistantMessage(fauxToolCall('delegate', { task: delegatedTask + ' Check ' + (launched + 1) }), { stopReason: 'toolUse' });
      return fauxAssistantMessage(finalReply);
    }
    if (!result) return fauxAssistantMessage(fauxToolCall('delegate', { task: delegatedTask }), { stopReason: 'toolUse' });
    assert.equal(result.isError, false);
    if (result.toolName === 'delegate') {
      const id = String((result.details as { conversationId: number }).conversationId);
      return fauxAssistantMessage(fauxToolCall('wait_delegate', { id }), { stopReason: 'toolUse' });
    }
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

async function openRuntime() {
  if (scenario === 'mcp') {
    const { loadConfig } = await import('../packages/server/src/config.ts');
    const { loadMcpExtensions } = await import('../packages/server/src/mcp.ts');
    if (phase === 'start') await writeMcpConfig(dataDir, { docs: { url: process.env.PIPAL_TEST_SINK! } });
    const config = await loadConfig(join(dataDir, 'pipal.toml'));
    return createRuntime({ ...config, maxConcurrentRuns: 1, mockResponse }, async () => ({
      agent: { ...await loadAgent(config.agentInstructions), model: 'faux/faux-1' },
      extensions: await loadMcpExtensions(config.mcpServers)
    }));
  }
  return createRuntime({
    dataDir, agent: { instructions: 'Run the recovery test.', model: 'faux/faux-1' }, delegationEnabled: scenario === 'delegate' || scenario === 'parallel', maxConcurrentRuns: scenario === 'parallel' ? 2 : 1,
    extensions: [defineExtension({ name: 'pipal.test', tools: scenario === 'external-write' ? [sendDelivery] : [counter] })],
    mockResponse
  });
}
const runtime = await openRuntime();
try {
  if (phase === 'start') {
    const { id } = await runtime.create({ title: 'Recovery test' });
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
        if (state.liveTools.some(tool => tool.name === 'wait_delegate' && tool.status === 'sleeping')) {
          parked = true;
          break;
        }
      }
      assert.ok(parked, 'Parent must be durably parked on the same child before SIGKILL.');
    } else if (scenario === 'parallel') {
      childId = await parallelCheckpoint.promise;
      while ((await runtime.get(id)).status === 'running') await delay(10);
      assert.equal((await runtime.get(id)).messages.at(-1)?.text, finalReply);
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
  if (scenario === 'parallel') {
    assert.deepEqual(snapshot.messages.flatMap(m => m.calls ?? []).map(call => call.name), ['delegate', 'delegate']);
    const children = originalChildId.split(',').sort();
    assert.deepEqual(snapshot.delegations?.map(task => task.conversationId).sort(), children);
    for (const id of children) {
      let child = await runtime.get(id);
      while (child.status === 'running') { await delay(10); child = await runtime.get(id); }
      assert.equal(child.status, 'idle', child.error);
      assert.equal(child.messages.filter(m => m.role === 'user').length, 1);
      assert.deepEqual(child.messages.filter(m => m.role === 'tool').map(m => [m.name, m.text, m.failed]), [['counter', '42', false]]);
      assert.equal(child.messages.at(-1)?.text, reviewerReply);
    }
    assert.deepEqual((await runtime.list()).map(item => item.id), [conversationId]);
  }
  if (scenario === 'delegate') {
    assert.deepEqual(snapshot.messages.flatMap(m => m.calls ?? []).map(call => call.name), ['delegate', 'wait_delegate']);
    const results = snapshot.messages.filter(m => m.role === 'tool');
    assert.equal(results.length, 2);
    assert.equal(snapshot.delegations?.length, 1);
    assert.equal(snapshot.delegations[0].conversationId, originalChildId);
    assert.equal(snapshot.delegations[0].status, 'completed');
    const child = await runtime.get(originalChildId);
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
