import type { Hono } from 'hono';
import { nextOccurrence, RuntimeError, type PipalRuntime } from '@pipal/core';
import { messageLimit, serviceNamePattern, type RoutineSchedule } from '@pipal/core/contracts';
import { bool, int, lit, obj, oneOf, opt, str, union } from '@earendil-works/pi-schema';
import { body, boundedText, compileRequest, expectedModel, uuid, workspaceRevision } from './request.ts';

const timezone = boundedText(1, 128, true);
const scheduleFields = union([
  obj({ kind: lit('once'), localTime: boundedText(0, 32), timezone }),
  obj({ kind: lit('cron'), expression: boundedText(0, 128, true), timezone })
]);
const schedule = compileRequest(scheduleFields);
const routine = {
  name: boundedText(1, 160, true), prompt: boundedText(1, messageLimit), schedule: scheduleFields,
  condition: opt(obj({ kind: lit('service'), name: str({ pattern: serviceNamePattern.source }), scope: opt(oneOf(['system', 'user'])) }))
};
const createRoutine = compileRequest(obj({ ...routine, id: opt(uuid), workspaceRevision, expectedModel }));
const revision = opt(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }));
const replaceRoutine = compileRequest(obj({ ...routine, revision }));
const pause = compileRequest(obj({ paused: bool(), revision }));

function trimSchedule(input: RoutineSchedule): RoutineSchedule {
  const timezone = input.timezone.trim();
  return input.kind === 'cron' ? { ...input, timezone, expression: input.expression.trim() } : { ...input, timezone };
}

export function mountRoutines(api: Hono, runtime: PipalRuntime) {
  api.get('/routines', async c => c.json(await runtime.routines.listAll(c.req.raw.signal)));
  api.post('/routines/preview', async c => {
    const input = trimSchedule(await body(c, schedule));
    const nextRunAt = nextOccurrence(input, Date.now());
    if (input.kind === 'once') return c.json({ nextRunAt });
    // Restart at each timestamp as dispatch does. A continuous iterator can retain a skipped hour.
    const following: number[] = [];
    try {
      while (following.length < 2) following.push(nextOccurrence(input, following.at(-1) ?? nextRunAt));
    } catch (error) {
      // A later clock change can defeat the parser without invalidating the first run.
      if (!(error instanceof RuntimeError && error.status === 400)) throw error;
    }
    return c.json({ nextRunAt, following });
  });
  const routines = api.basePath('/conversations/:id/routines');
  routines.get('/', async c => c.json(await runtime.routines.list(c.req.param('id'))));
  routines.post('/', async c => {
    const { id, schedule, workspaceRevision, expectedModel, ...input } = await body(c, createRoutine);
    return c.json(await runtime.routines.create(c.req.param('id'), { ...input, schedule: trimSchedule(schedule) }, id, workspaceRevision, expectedModel), 201);
  });
  routines.put('/:routine', async c => {
    const { revision, schedule, ...input } = await body(c, replaceRoutine);
    return c.json(await runtime.routines.edit(c.req.param('id'), c.req.param('routine'), { ...input, schedule: trimSchedule(schedule) }, revision));
  });
  routines.patch('/:routine', async c => {
    const { paused, revision } = await body(c, pause);
    return c.json(await runtime.routines.setPaused(c.req.param('id'), c.req.param('routine'), paused, revision));
  });
  routines.delete('/:routine', async c => {
    const value = c.req.query('revision');
    if (value !== undefined && (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))) {
      throw new RuntimeError(400, 'Invalid routine revision.');
    }
    await runtime.routines.remove(c.req.param('id'), c.req.param('routine'), value === undefined ? undefined : Number(value));
    return c.json({ ok: true });
  });
}
