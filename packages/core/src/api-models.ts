import type { Api, Model, ProviderHeaders } from '@earendil-works/pi-ai';
import type { Models, Provider } from '@earendil-works/pi-ai/models';
import type { GoUsage } from './contracts.ts';
import { RuntimeError } from './errors.ts';

// Keep optional catalogs off the startup path. Configuration can select an ID, never a module or endpoint.
const sources = new Map<string, [string, () => Promise<Provider>]>([
  ['anthropic', ['ANTHROPIC_API_KEY', async () => (await import('@earendil-works/pi-ai/providers/anthropic')).anthropicProvider()]],
  ['google', ['GEMINI_API_KEY', async () => (await import('@earendil-works/pi-ai/providers/google')).googleProvider()]],
  ['opencode-go', ['OPENCODE_API_KEY', async () => (await import('@earendil-works/pi-ai/providers/opencode-go')).opencodeGoProvider()]],
  ['openrouter', ['OPENROUTER_API_KEY', async () => (await import('@earendil-works/pi-ai/providers/openrouter')).openrouterProvider()]]
]);

function select(model: Model<Api> | undefined, id: string) {
  // Deep Research needs the Interactions API. OpenCode restricts free chat models to its own app.
  if (!model || (model.provider === 'google' && model.id.startsWith('deep-research-')) ||
    (model.provider === 'opencode-go' && (/-(free|contributor)(-|$)/.test(model.id) || !model.cost.input || !model.cost.output))) {
    throw new Error(`Unknown or unsupported chat model in runtime.api_models: ${id}`);
  }
  // A Go request must use the current tools, even when earlier turns allowed background work.
  if (model.provider === 'opencode-go' && model.compat && 'supportsMidConvoSystemMessages' in model.compat) {
    model = { ...model, compat: { ...model.compat, supportsMidConvoSystemMessages: false } };
  }
  // Some Claude entries otherwise request a different model automatically.
  if (model.compat && 'allowedFallbackModels' in model.compat) {
    return { ...model, compat: { ...model.compat, allowedFallbackModels: undefined } };
  }
  return model;
}

export async function apiProviders(ids: readonly string[]) {
  const providers: Provider[] = [];
  for (const [name, requests] of Map.groupBy(ids, id => id.split('/', 1)[0])) {
    const source = sources.get(name);
    if (!source) throw new Error(`Unsupported provider in runtime.api_models: ${name}`);
    const [env, load] = source;
    const apiKey = process.env[env]?.trim();
    if (!apiKey || apiKey.includes('sk-ant-oat')) throw new Error(`Set ${env} to a provider API key.`);
    const provider = await load();
    const catalog = new Map(provider.getModels().map(model => [name + '/' + model.id, model]));
    const selected = requests.map(id => select(catalog.get(id), id));
    const headers: ProviderHeaders | undefined = name === 'openrouter' || name === 'opencode-go'
      ? { 'OpenAI-Organization': null, 'OpenAI-Project': null } : undefined;
    // The SDKs read these overrides at request time, even with an explicit key and endpoint.
    const apis = new Set(selected.map(model => model.api.startsWith('openai-') ? 'openai' : model.api));
    const resolve = async () => {
      if (apis.has('anthropic-messages') && process.env.ANTHROPIC_CUSTOM_HEADERS?.trim()) {
        throw new Error('Unset ANTHROPIC_CUSTOM_HEADERS to use ' + name + '.');
      }
      if (apis.has('openai') && process.env.OPENAI_CUSTOM_HEADERS?.trim()) {
        throw new Error('Unset OPENAI_CUSTOM_HEADERS to use ' + name + '.');
      }
      if (apis.has('google-generative-ai') &&
        (process.env.GOOGLE_GENAI_USE_ENTERPRISE ?? process.env.GOOGLE_GENAI_USE_VERTEXAI)?.trim().toLowerCase() === 'true') {
        throw new Error('Disable Google Enterprise and Vertex AI routing to use ' + name + '.');
      }
      return { source: env, auth: { apiKey, headers } };
    };
    await resolve();
    providers.push({
      ...provider, auth: { apiKey: { name: env, resolve } },
      getModels: () => selected, getAllModels: () => selected, refreshModels: undefined
    });
  }
  return providers;
}

export async function readGoUsage(models: Models, userAgent: string, signal: AbortSignal): Promise<GoUsage> {
  try {
    const key = (await models.getAuth('opencode-go', { signal }))?.auth.apiKey;
    if (!key) throw new RuntimeError(404, 'OpenCode Go is not configured.');
    const response = await fetch('https://opencode.ai/inference/go/v1/usage', {
      headers: { Authorization: 'Bearer ' + key, 'User-Agent': userAgent }, redirect: 'error', signal
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) throw new RuntimeError(503, 'Check the OpenCode API key on the server.');
      if (response.status === 403) throw new RuntimeError(503, 'This key has no access to an OpenCode Go plan.');
      throw new Error();
    }
    const { usage } = await response.json();
    function meter(name: keyof GoUsage) {
      const { percent, status, resetsAt } = usage[name];
      if (!Number.isInteger(percent) || percent < 0 || percent > 100 || typeof resetsAt !== 'string'
        || (status !== 'ok' && status !== 'rate-limited')) throw new Error();
      return { percent, limited: status === 'rate-limited', resetsAt: Temporal.Instant.from(resetsAt).epochMilliseconds };
    }
    return { rolling: meter('rolling'), weekly: meter('weekly'), monthly: meter('monthly') };
  } catch (error) {
    if (error instanceof RuntimeError) throw error;
    throw new RuntimeError(503, 'Could not check OpenCode Go usage. Try again.');
  }
}
