import { compile, str, type JsonSchema, type Validator } from '@earendil-works/pi-schema';
import { formats } from '@earendil-works/pi-schema/formats';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';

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

export function compileRequest<S extends JsonSchema>(schema: S) {
  return compile(schema, { formats: requestFormats });
}

export async function body<T>(c: Context, schema: Validator<T>): Promise<T> {
  if (c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new HTTPException(415, { message: 'Use application/json.' });
  }
  const value: unknown = await c.req.json().catch(() => { throw new HTTPException(400, { message: 'Invalid JSON.' }); });
  if (!schema.check(value)) throw new HTTPException(400, { message: 'Invalid request fields.' });
  return value;
}
