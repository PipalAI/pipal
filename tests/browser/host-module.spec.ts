import { resolve } from 'node:path';
import { expect } from '@playwright/test';
import { test } from './harness.ts';

test.use({ extensions: 'add = ["probe"]\nmodules.probe = ' + JSON.stringify(resolve('tests/browser/fixtures/shared-runtime.ts')) });

test('the production launcher shares Pi with configured host modules', async ({ request, harness }) => {
  const api = harness.url + '/api/v1';
  const headers = { Origin: harness.origin };
  await expect(await request.post(api + '/session', { headers, data: { token: harness.token } })).toBeOK();
  const response = await request.get(api + '/extensions/probe/count', { headers });
  await expect(response).toBeOK();
  expect(await response.json()).toBe(1);
});
