import { compile, int, obj, opt, str, type JsonSchema, type Validator } from '@earendil-works/pi-schema';
import { formats } from '@earendil-works/pi-schema/formats';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';

// The shared UUID format checks the shape. Keep the RFC variants and special values accepted by the API.
export const uuid = str({
  format: 'uuid',
  pattern: '^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$'
});

export const workspaceRevision = opt(int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));

const requestFormats: Record<string, (value: string) => boolean> = {
  ...formats,
  base64url: value => value.length % 4 !== 1 && /^[A-Za-z0-9_-]*$/.test(value)
};

// HTTP field limits count UTF-16 code units, after trimming where the route uses a trimmed value.
export function boundedText(min: number, max: number, trim = false) {
  const format = `text:${min}:${max}:${trim}`;
  requestFormats[format] ??= value => {
    const { length } = trim ? value.trim() : value;
    return length >= min && length <= max;
  };
  return str({ format });
}

export const expectedModel = opt(boundedText(1, 160, true));

export function compileRequest<S extends JsonSchema>(schema: S) {
  return compile(schema, { formats: requestFormats });
}

export const emptyBody = compileRequest(obj({}));

export async function body<T>(c: Context, schema: Validator<T>): Promise<T> {
  if (c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new HTTPException(415, { message: 'Use application/json.' });
  }
  const value: unknown = await c.req.json().catch(() => { throw new HTTPException(400, { message: 'Invalid JSON.' }); });
  if (!schema.check(value)) throw new HTTPException(400, { message: 'Invalid request fields.' });
  return value;
}
