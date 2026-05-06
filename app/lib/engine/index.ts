import { getProjectMeta, setProjectEngineConfig, type ProjectMeta } from '../db/queries';
import type { Engine, EngineConfig, EngineProvider } from './types';
import { CursorCliEngine } from './cursor-cli';
import { OpenAIEngine } from './openai';
import { AnthropicEngine } from './anthropic';
import { OllamaEngine } from './ollama';
import { LocalEngine } from './local';
import { getCurrentWorkspace } from '../workspaces/context';

// Engine factory + cached resolver. The active engine is stored in
// project_meta (per workspace) and built on demand. Cache is keyed by the
// full config so switching providers at runtime produces a fresh adapter.

export * from './types';
export { CursorCliEngine, OpenAIEngine, AnthropicEngine, OllamaEngine, LocalEngine };

const VALID_PROVIDERS: EngineProvider[] = ['local', 'cursor-cli', 'openai', 'anthropic', 'ollama'];

export function isEngineProvider(value: string): value is EngineProvider {
  return (VALID_PROVIDERS as string[]).includes(value);
}

export function isDemoWorkspaceActive(): boolean {
  return getCurrentWorkspace()?.id === 'demo_mode';
}

function hostedDefaultProvider(): EngineProvider {
  const configured = process.env.BIRDBRAIN_HOSTED_ENGINE_PROVIDER?.trim();
  if (configured === 'openai') return 'openai';
  return 'openai';
}

function defaultProviderForWorkspace(): EngineProvider {
  return process.env.VERCEL === '1' ? hostedDefaultProvider() : 'cursor-cli';
}

function hostedProviderForWorkspace(rawProvider: EngineProvider): EngineProvider {
  if (isDemoWorkspaceActive() && rawProvider === 'local') return 'local';
  return 'openai';
}

function hostedOpenAIModel() {
  const configured = (process.env.BIRDBRAIN_HOSTED_ENGINE_MODEL || process.env.OPENAI_MODEL || '').trim();
  if (/^gpt-[\w.-]+$/i.test(configured)) return configured;
  return 'gpt-4.1-mini';
}

function envDefaultForProvider(provider: EngineProvider): Partial<EngineConfig> {
  if (provider === 'anthropic') {
    return {
      model: process.env.BIRDBRAIN_HOSTED_ENGINE_MODEL || process.env.ANTHROPIC_MODEL || null,
      apiKeyEnvVar: process.env.BIRDBRAIN_HOSTED_ENGINE_API_KEY_ENV || 'ANTHROPIC_API_KEY',
      endpoint: process.env.BIRDBRAIN_HOSTED_ENGINE_ENDPOINT || null,
    };
  }
  if (provider === 'openai') {
    return {
      model: process.env.VERCEL === '1'
        ? hostedOpenAIModel()
        : process.env.BIRDBRAIN_HOSTED_ENGINE_MODEL || process.env.OPENAI_MODEL || null,
      apiKeyEnvVar: process.env.BIRDBRAIN_HOSTED_ENGINE_API_KEY_ENV || 'OPENAI_API_KEY',
      endpoint: process.env.BIRDBRAIN_HOSTED_ENGINE_ENDPOINT || null,
    };
  }
  return {};
}

export function resolveWorkspaceEngineConfig(meta: ProjectMeta = getProjectMeta()): EngineConfig {
  const rawProvider = isEngineProvider(meta.engine_provider) ? meta.engine_provider : 'local';
  const provider: EngineProvider =
    process.env.VERCEL === '1'
      ? hostedProviderForWorkspace(rawProvider)
      : rawProvider === 'local' && !isDemoWorkspaceActive() ? defaultProviderForWorkspace() : rawProvider;
  const envDefaults = envDefaultForProvider(provider);

  return {
    provider,
    model: provider === 'local' ? null : meta.engine_model || envDefaults.model || null,
    endpoint: provider === 'local' ? null : meta.engine_endpoint || envDefaults.endpoint || null,
    apiKeyEnvVar: provider === 'local' ? null : meta.engine_api_key_env || envDefaults.apiKeyEnvVar || null,
  };
}

export function isLocalDemoEngineActive(meta: ProjectMeta = getProjectMeta()): boolean {
  return resolveWorkspaceEngineConfig(meta).provider === 'local';
}

export function buildEngine(config: EngineConfig): Engine {
  switch (config.provider) {
    case 'local':
      return new LocalEngine();
    case 'cursor-cli':
      return new CursorCliEngine(config);
    case 'openai':
      return new OpenAIEngine(config);
    case 'anthropic':
      return new AnthropicEngine(config);
    case 'ollama':
      return new OllamaEngine(config);
    default:
      throw new Error(`Unknown engine provider: ${config.provider}`);
  }
}

// Cache is per-workspace because getDb() is workspace-scoped via
// AsyncLocalStorage. Keeping the cache at module scope is fine: we key on
// the config signature, and the adapter objects are cheap to hold.
const cache = new Map<string, Engine>();

function cacheKey(config: EngineConfig): string {
  return JSON.stringify([config.provider, config.model, config.endpoint, config.apiKeyEnvVar]);
}

export function getEngineForWorkspace(): Engine {
  const config = resolveWorkspaceEngineConfig();
  const key = cacheKey(config);
  const hit = cache.get(key);
  if (hit) return hit;
  const engine = buildEngine(config);
  cache.set(key, engine);
  return engine;
}

export function updateWorkspaceEngineConfig(partial: Partial<EngineConfig>) {
  const meta = getProjectMeta();
  const nextProvider: EngineProvider = partial.provider && isEngineProvider(partial.provider)
    ? partial.provider
    : (isEngineProvider(meta.engine_provider) ? meta.engine_provider : 'local');
  const next: EngineConfig = {
    provider: nextProvider,
    model: partial.model ?? meta.engine_model ?? null,
    endpoint: partial.endpoint ?? meta.engine_endpoint ?? null,
    apiKeyEnvVar: partial.apiKeyEnvVar ?? meta.engine_api_key_env ?? null,
  };
  setProjectEngineConfig(next);
  cache.clear();
  return next;
}

export function clearEngineCache() {
  cache.clear();
}
