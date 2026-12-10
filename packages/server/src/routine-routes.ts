import type { Hono } from 'hono';
import { nextOccurrence, type PipalRuntime } from '@pipal/core';
import { messageLimit, serviceNamePattern, type RoutineSchedule } from '@pipal/core/contracts';
import { bool, int, lit, obj, oneOf, opt, str, union } from '@earendil-works/pi-schema';
import { boundedText, compileRequest, uuid, validatedBody } from './request.ts';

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
const createRoutine = compileRequest(obj({ ...routine, id: opt(uuid) }));
// The revision the editor loaded. Core refuses the change with 409 when the routine has changed since.
const replaceRoutine = compileRequest(obj({ ...routine, revision: opt(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })) }));
const pause = compileRequest(obj({ paused: bool() }));

function trimSchedule(input: RoutineSchedule): RoutineSchedule {
  const timezone = input.timezone.trim();
  return input.kind === 'cron' ? { ...input, timezone, expression: input.expression.trim() } : { ...input, timezone };
}

export function mountRoutines(api: Hono, runtime: PipalRuntime) {
  api.get('/routines', async c => c.json(await runtime.routines.listAll()));
  api.post('/routines/preview', validatedBody(schedule), c =>
    c.json({ nextRunAt: nextOccurrence(trimSchedule(c.var.body), Date.now()) }));
  const routines = api.basePath('/conversations/:id/routines');
  routines.get('/', async c => c.json(await runtime.routines.list(c.req.param('id'))));
  routines.post('/', validatedBody(createRoutine), async c => {
    const { id, schedule, ...input } = c.var.body;
    return c.json(await runtime.routines.create(c.req.param('id'), { ...input, schedule: trimSchedule(schedule) }, id), 201);
  });
  routines.put('/:routine', validatedBody(replaceRoutine), async c => {
    const { revision, schedule, ...input } = c.var.body;
    return c.json(await runtime.routines.edit(c.req.param('id'), c.req.param('routine'), { ...input, schedule: trimSchedule(schedule) }, revision));
  });
  routines.patch('/:routine', validatedBody(pause), async c => {
    const { paused } = c.var.body;
    return c.json(await runtime.routines.setPaused(c.req.param('id'), c.req.param('routine'), paused));
  });
  routines.delete('/:routine', async c => {
    await runtime.routines.remove(c.req.param('id'), c.req.param('routine'));
    return c.json({ ok: true });
  });
}
