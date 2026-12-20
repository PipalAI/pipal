import { randomUUID } from 'node:crypto';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { createRuntime, type ConversationSnapshot, type PipalRuntime } from '@pipal/core';
import { expect } from 'vitest';
import { withoutRequestTime } from '../../../core/src/request-time.ts';
import { loadWorkspaceLocations } from '../../src/workspace-locations.ts';

export type WorkspaceConfig = Pick<Parameters<typeof loadWorkspaceLocations>[0], 'developmentWorkspace' | 'projectShell'>;

export function workspaceTools() {
  let runtime: PipalRuntime;
  const calls = new Map<string, ReturnType<typeof fauxToolCall>>();

  async function open(dataDir: string, config: WorkspaceConfig = {}) {
    calls.clear();
    const enabledExtensions = ['pipal.bash', 'pipal.coding'];
    runtime = await createRuntime({ dataDir, mockResponse: ctx => {
      const user = ctx.messages.findLast(msg => msg.role === 'user');
      const prompt = contentText(user ? withoutRequestTime(user) : '');
      if (prompt === 'list tools') return fauxAssistantMessage(JSON.stringify(getCurrentTools(ctx.messages).map(tool => tool.name)));
      const call = calls.get(prompt);
      return call && ctx.messages.at(-1)?.role !== 'toolResult'
        ? fauxAssistantMessage(call, { stopReason: 'toolUse' }) : fauxAssistantMessage('Finished.');
    } }, () => loadWorkspaceLocations({ dataDir, enabledExtensions, ...config }));
    return runtime;
  }

  async function until(id: string, predicate: (state: ConversationSnapshot) => boolean) {
    for await (const state of runtime.watch(id, AbortSignal.timeout(20_000))) if (predicate(state)) return state;
    throw new Error('Expected conversation state was never reached.');
  }
  const settled = (id: string) => until(id, state => state.status !== 'running');
  function promptFor(name: string, args: Parameters<typeof fauxToolCall>[1]) {
    const prompt = randomUUID();
    calls.set(prompt, fauxToolCall(name, args, { id: prompt }));
    return prompt;
  }
  async function start(id: string, name: string, args: Parameters<typeof fauxToolCall>[1]) {
    const prompt = promptFor(name, args);
    await runtime.submit(id, prompt, randomUUID());
    return prompt;
  }
  async function run(id: string, name: string, args: Parameters<typeof fauxToolCall>[1], { failed = false } = {}) {
    const callId = await start(id, name, args);
    const state = await settled(id);
    const result = state.messages.find(msg => msg.role === 'tool' && msg.callId === callId);
    expect(result, result?.text ?? state.error).toMatchObject({ name, failed });
    return result!.text;
  }
  async function approval(id: string) {
    const state = await until(id, s => s.liveTools.some(tool => tool.approval));
    return state.liveTools.find(tool => tool.approval)!.approval!;
  }
  async function toolNames(id: string): Promise<string[]> {
    await runtime.submit(id, 'list tools', randomUUID());
    return JSON.parse((await settled(id)).messages.at(-1)!.text);
  }

  // The fixture puts a distinct marker in the selected directory or volume.
  async function checkCommands({ id, location, project }: ConversationSnapshot, marker: string) {
    const tools = await toolNames(id);
    for (const name of ['bash_background', 'background_jobs', 'stop_background_job']) {
      expect(tools.includes(name), name).toBe(location === 'local');
    }

    // Bash can produce the same status and text as the development runner's identity check.
    const failure = await run(id, 'bash', {
      command: 'cat marker; echo "The development account or directory changed." >&2; exit 254'
    }, { failed: true });
    expect(failure).toContain(marker);
    expect(failure).toContain('The development account or directory changed.');
    expect(failure).toContain('Project command exited with code 254.');
    expect((await runtime.get(id)).workspaceUnavailable).toBeUndefined();

    await start(id, 'bash', { command: 'echo started; exec sleep 60' });
    await until(id, state => state.liveTools.some(tool => tool.output.includes('started')));
    await runtime.stop(id);
    const stopped = await settled(id);
    expect(stopped.status).toBe('stopped');
    expect(stopped.messages.findLast(msg => msg.role === 'tool')).toMatchObject({
      name: 'bash', failed: true, text: expect.stringContaining('started')
    });

    const output = await run(id, 'bash', { command: 'cat marker' });
    expect(output).toContain(marker);
    expect(output).toContain('Project command exited with code 0.');
    const current = await runtime.get(id);
    expect(current.location).toBe(location);
    expect(current.project).toBe(project);
    expect(current.workspaceUnavailable).toBeUndefined();
  }

  return { open, until, settled, promptFor, start, run, approval, toolNames, checkCommands };
}
