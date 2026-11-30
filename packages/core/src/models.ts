import type { AuthInteraction } from '@earendil-works/pi-ai';
import { ChatGPTStore, type PlanModel } from './credentials.ts';
import { createModels, getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { fauxAssistantMessage, fauxProvider, type FauxResponseFactory } from '@earendil-works/pi-ai/providers/faux';
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { withHostedSearch } from './hosted-search.ts';
import type { ModelInfo } from './contracts.ts';

export class NoEligibleModels extends Error {}

const echo: FauxResponseFactory = (context) => {
  const user = context.messages.findLast(message => message.role === 'user');
  return fauxAssistantMessage(`Local echo: ${contentText(user?.content ?? '')}`);
};

async function discoverModels(access: string, supported: ReadonlyMap<string, unknown>, signal: AbortSignal): Promise<PlanModel[]> {
  const response = await fetch('https://api.openai.com/v1/models', {
    headers: { Authorization: 'Bearer ' + access }, redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)])
  });
  if (!response.ok) throw new Error('ChatGPT could not list models available to this account.');
  const payload: unknown = await response.json();
  const visible = new Map<string, PlanModel>();
  if (payload && typeof payload === 'object' && 'models' in payload && Array.isArray(payload.models)) {
    for (const item of payload.models) {
      if (item?.visibility !== 'list' || !supported.has(item.slug) || visible.has(item.slug)) continue;
      const name = typeof item.display_name === 'string' && item.display_name.trim() ? item.display_name : item.slug;
      const plan: PlanModel = { id: item.slug, name };
      if (Array.isArray(item.supported_reasoning_levels)) {
        plan.efforts = item.supported_reasoning_levels.flatMap((preset: unknown) => {
          const effort = typeof preset === 'object' && preset !== null && 'effort' in preset ? preset.effort : preset;
          return typeof effort === 'string' ? [effort === 'off' ? 'none' : effort] : [];
        });
      }
      visible.set(plan.id, plan);
    }
  }
  if (!visible.size) throw new NoEligibleModels('No ChatGPT models available to this account match the installed Pi catalog.');
  return [...visible.values()];
}

export interface ModelRegistryOptions {
  dataDir: string;
  openaiModel?: string;
  deepseekModel?: string;
  hostedSearchEnabled?: boolean;
  mockResponse?: FauxResponseFactory;
}

export function modelRegistry({ dataDir, openaiModel, deepseekModel, hostedSearchEnabled, mockResponse = echo }: ModelRegistryOptions) {
  // Explicit API-key mode uses its own Pi credential context. A stored ChatGPT grant
  // takes precedence over ambient keys in Pi, so only OAuth mode opens that store.
  const credentials = openaiModel ? undefined : new ChatGPTStore(dataDir);
  const models = createModels({ credentials });
  const faux = fauxProvider({ tokensPerSecond: 160, tokenSize: { min: 4, max: 4 } });
  models.setProvider({
    ...faux.provider,
    streamSimple(model, context, options) {
      faux.appendResponses([mockResponse]);
      return faux.provider.streamSimple(model, context, options);
    }
  });
  const provider = openaiProvider();
  const supported = new Map(provider.getModels().map(model => [model.id, model]));
  const configured = openaiModel ? supported.get(openaiModel) : undefined;
  const selected = configured ? () => [configured] : () => (credentials?.catalog ?? []).flatMap(plan => {
    const model = supported.get(plan.id);
    if (!model) return [];
    if (!plan.efforts || !model.reasoning) return [{ ...model, name: plan.name }];
    // Match Pi levels by the native effort Pi would actually send. For
    // example OpenAI calls the disabled level "none" and Pi calls it "off".
    const thinkingLevelMap = { ...model.thinkingLevelMap };
    for (const level of getSupportedThinkingLevels(model)) {
      const native = thinkingLevelMap[level] ?? (level === 'off' ? 'none' : level);
      if (!plan.efforts.includes(native)) thinkingLevelMap[level] = null;
    }
    return [{ ...model, name: plan.name, thinkingLevelMap }];
  });
  let auth = provider.auth;
  if (openaiModel) {
    if (!process.env.OPENAI_API_KEY?.trim()) throw new Error('Set OPENAI_API_KEY to enable the configured OpenAI model.');
    if (!configured) throw new Error(`Unknown OpenAI model in the pinned Pi AI catalog: ${openaiModel}`);
    auth = { apiKey: provider.auth.apiKey };
  } else {
    const oauth = provider.auth.oauth!;
    auth = { oauth: {
      ...oauth,
      async login(interaction, options) {
        const credential = await oauth.login(interaction, options);
        const pipalModels = await discoverModels(credential.access, supported, interaction.signal);
        return { ...credential, pipalModels };
      },
      async refresh(credential, signal) {
        const refreshed = await oauth.refresh(credential, signal);
        return { ...refreshed, pipalModels: credential.pipalModels };
      }
    } };
  }
  const selectedOpenAI = { ...provider, auth, getModels: selected, getAllModels: selected };
  models.setProvider(hostedSearchEnabled ? withHostedSearch(selectedOpenAI) : selectedOpenAI);

  const deepseek = deepseekProvider();
  const deepseekModels = new Map(deepseek.getModels().map(model => [model.id, model]));
  if (deepseekModel) {
    if (!process.env.DEEPSEEK_API_KEY?.trim()) throw new Error('Set DEEPSEEK_API_KEY to enable the configured DeepSeek model.');
    const model = deepseekModels.get(deepseekModel);
    if (!model) throw new Error(`Unknown DeepSeek model in the pinned Pi AI catalog: ${deepseekModel}`);
    const selectedDeepSeek = { ...deepseek, getModels: () => [model], getAllModels: () => [model] };
    models.setProvider(hostedSearchEnabled ? withHostedSearch(selectedDeepSeek) : selectedDeepSeek);
  }
  function catalog(): ModelInfo[] {
    return models.getModels().map(model => ({
      id: `${model.provider}/${model.id}`, provider: model.provider,
      name: model.provider === 'faux' ? 'Local echo' : model.name,
      reasoning: model.reasoning, supportsImages: model.input.includes('image'), thinkingLevels: getSupportedThinkingLevels(model)
    }));
  }
  const lifetime = new AbortController();
  let loginAbort: AbortController | undefined;
  const chatgpt = {
    status() {
      const model = credentials?.catalog.find(plan => supported.has(plan.id));
      return { enabled: !!credentials, connected: !!model, model: model ? 'openai/' + model.id : '' };
    },
    async login(interaction: AuthInteraction) {
      if (!credentials) throw new Error('ChatGPT sign-in is disabled while an API-key model is configured.');
      if (loginAbort) throw new Error('Another ChatGPT sign-in is in progress.');
      if (process.env.PI_OAUTH_CALLBACK_HOST && process.env.PI_OAUTH_CALLBACK_HOST !== '127.0.0.1') {
        throw new Error('ChatGPT sign-in requires PI_OAUTH_CALLBACK_HOST to be unset or 127.0.0.1.');
      }
      loginAbort = new AbortController();
      const signals = [lifetime.signal, loginAbort.signal];
      if (interaction.signal) signals.push(interaction.signal);
      try {
        await models.login('openai', 'oauth', { ...interaction, signal: AbortSignal.any(signals) }, {
          agentName: 'Pipal', getDeviceId: () => credentials.deviceId()
        });
      } finally { loginAbort = undefined; }
    },
    async logout() {
      if (!credentials) throw new Error('ChatGPT is disabled while an API-key model is configured.');
      lifetime.signal.throwIfAborted();
      loginAbort?.abort();
      await models.logout('openai');
    }
  };
  async function close() {
    lifetime.abort();
    await credentials?.drain();
  }
  // Saved conversations can still reference a model after its credential is removed.
  function recordedModel(provider: string, id: string) {
    if (provider === 'deepseek') return deepseekModels.get(id);
    return provider === 'openai' ? supported.get(id) : models.getModel(provider, id);
  }
  function defaultModel() {
    const account = chatgpt.status().model;
    if (account) return account;
    if (openaiModel) return 'openai/' + openaiModel;
    if (deepseekModel) return 'deepseek/' + deepseekModel;
    return 'faux/faux-1';
  }
  return { models, catalog, defaultModel, recordedModel, chatgpt, close };
}
