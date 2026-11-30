import { expect, it } from 'vitest';
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { DeepSeekSearch } from '../src/deepseek-search.ts';
import { ResponsesSearch } from '../src/responses-search.ts';
import { hostedSearchAdapter } from '../src/hosted-search-capabilities.ts';

it('selects a protocol for models with a matching hosted tool and transport', () => {
  const deepseek = deepseekProvider().getModels();
  expect(hostedSearchAdapter(deepseek.find(model => model.id === 'deepseek-flash')!)).toBe(DeepSeekSearch);
  expect(hostedSearchAdapter(deepseek.find(model => model.id === 'deepseek-v4-pro')!)).toBeUndefined();

  const openai = openaiProvider().getModels();
  const gpt = openai.find(model => model.id === 'gpt-5.5')!;
  expect(hostedSearchAdapter(gpt)).toBe(ResponsesSearch);
  expect(hostedSearchAdapter(openai.find(model => model.id === 'gpt-6.1-sol-healthcare')!)).toBeUndefined();
  expect(hostedSearchAdapter({ ...gpt, api: 'openai-completions' })).toBeUndefined();
  expect(hostedSearchAdapter({ ...gpt, provider: 'faux' })).toBeUndefined();
  expect(hostedSearchAdapter({ ...gpt, id: 'future-model' })).toBeUndefined();
});
