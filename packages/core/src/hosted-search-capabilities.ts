import type { Api, Model } from '@earendil-works/pi-ai';
import { DeepSeekSearch } from './deepseek-search.ts';
import { ResponsesSearch } from './responses-search.ts';

// Pi's catalog identifies the transport but doesn't list hosted tools. Match
// the pinned catalog to the Responses "Supported tools" on each OpenAI model
// page (https://developers.openai.com/api/docs/models). New IDs opt in here.
const openaiWebSearchModels = new Set([
  'chat-latest',
  'gpt-4.1', 'gpt-4.1-mini',
  'gpt-4o', 'gpt-4o-2024-08-06', 'gpt-4o-2024-11-20', 'gpt-4o-mini',
  'gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-5-pro',
  'gpt-5.1', 'gpt-5.2', 'gpt-5.2-pro', 'gpt-5.3-codex',
  'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5.4-pro',
  'gpt-5.5', 'gpt-5.5-pro',
  'gpt-5.6-cyber', 'gpt-5.6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra',
  'gpt-6-astra', 'gpt-6-cyber', 'gpt-6-luna', 'gpt-6-sol',
  'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra',
  'gpt-daybreak-blue-latest', 'gpt-daybreak-red-latest',
  'o3', 'o3-pro'
]);

export function hostedSearchAdapter(model: Pick<Model<Api>, 'provider' | 'api' | 'id'>) {
  if (model.provider === 'openai' && model.api === 'openai-responses' && openaiWebSearchModels.has(model.id)) {
    return ResponsesSearch;
  }
  // https://api-docs.deepseek.com/guides/web_tools/
  if (model.provider === 'deepseek' && model.api === 'openai-completions' && model.id === 'deepseek-flash') {
    return DeepSeekSearch;
  }
}
