import { expect, it } from 'vitest';
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { DeepSeekSearch } from '../src/deepseek-search.ts';
import { ResponsesSearch } from '../src/responses-search.ts';
import { hostedSearchAdapter } from '../src/hosted-search-capabilities.ts';

it('tracks the pinned models that need external search so catalog upgrades get reviewed', () => {
  const models = [...openaiProvider().getModels(), ...deepseekProvider().getModels()];
  expect(models.filter(model => !hostedSearchAdapter(model)).map(model => model.id).sort()).toEqual([
    'deepseek-v4-pro', 'gpt-6-astra-healthcare', 'gpt-6.1-sol-healthcare',
    'gpt-6.2-astra-healthcare', 'gpt-6.2-sol-healthcare'
  ]);
});

it('selects a protocol for models with a matching hosted tool and transport', () => {
  const deepseek = deepseekProvider().getModels();
  expect(hostedSearchAdapter(deepseek.find(model => model.id === 'deepseek-flash')!)).toBe(DeepSeekSearch);

  const openai = openaiProvider().getModels();
  const gpt = openai.find(model => model.id === 'gpt-5.5')!;
  expect(hostedSearchAdapter(gpt)).toBe(ResponsesSearch);
  expect(hostedSearchAdapter(openai.find(model => model.id === 'gpt-6.3-astra')!)).toBe(ResponsesSearch);
  expect(hostedSearchAdapter({ ...gpt, api: 'openai-completions' })).toBeUndefined();
  expect(hostedSearchAdapter({ ...gpt, provider: 'faux' })).toBeUndefined();
  expect(hostedSearchAdapter({ ...gpt, id: 'future-model' })).toBeUndefined();
});
