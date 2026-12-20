import type { Hono } from 'hono';
import { nextOccurrence, type PipalRuntime } from '@pipal/core';
import { messageLimit, serviceNamePattern, type RoutineSchedule } from '@pipal/core/contracts';
import { bool, int, lit, obj, oneOf, opt, str, union } from '@earendil-works/pi-schema';
import { body, boundedText, compileRequest, uuid, workspaceRevision } from './request.ts';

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
const createRoutine = compileRequest(obj({ ...routine, id: opt(uuid), workspaceRevision }));
// The revision the editor loaded. Core refuses the change with 409 when the routine has changed since.
const replaceRoutine = compileRequest(obj({ ...routine, revision: opt(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })) }));
const pause = compileRequest(obj({ paused: bool() }));

function trimSchedule(input: RoutineSchedule): RoutineSchedule {
  const timezone = input.timezone.trim();
  return input.kind === 'cron' ? { ...input, timezone, expression: input.expression.trim() } : { ...input, timezone };
}

export function mountRoutines(api: Hono, runtime: PipalRuntime) {
  api.get('/routines', async c => c.json(await runtime.routines.listAll(c.req.raw.signal)));
  api.post('/routines/preview', async c =>
    c.json({ nextRunAt: nextOccurrence(trimSchedule(await body(c, schedule)), Date.now()) }));
  const routines = api.basePath('/conversations/:id/routines');
  routines.get('/', async c => c.json(await runtime.routines.list(c.req.param('id'))));
  routines.post('/', async c => {
    const { id, schedule, workspaceRevision, ...input } = await body(c, createRoutine);
    return c.json(await runtime.routines.create(c.req.param('id'), { ...input, schedule: trimSchedule(schedule) }, id, workspaceRevision), 201);
  });
  routines.put('/:routine', async c => {
    const { revision, schedule, ...input } = await body(c, replaceRoutine);
    return c.json(await runtime.routines.edit(c.req.param('id'), c.req.param('routine'), { ...input, schedule: trimSchedule(schedule) }, revision));
  });
  routines.patch('/:routine', async c => {
    const { paused } = await body(c, pause);
    return c.json(await runtime.routines.setPaused(c.req.param('id'), c.req.param('routine'), paused));
  });
  routines.delete('/:routine', async c => {
    await runtime.routines.remove(c.req.param('id'), c.req.param('routine'));
    return c.json({ ok: true });
  });
}
