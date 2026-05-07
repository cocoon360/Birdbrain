import { NextRequest, NextResponse } from 'next/server';
import { withWorkspaceRoute } from '@/lib/workspaces/route';
import { getProjectMeta } from '@/lib/db/queries';
import {
  buildEngine,
  getEngineForWorkspace,
  isEngineProvider,
  resolveWorkspaceEngineConfig,
  updateWorkspaceEngineConfig,
  type EngineProvider,
} from '@/lib/engine';

// Reads / writes the engine config for the active workspace. Lives here
// because engine config is a workspace-scoped value stored in project_meta.

function isHostedWeb() {
  return process.env.VERCEL === '1';
}

function hostedEngineLockMessage(workspaceId: string) {
  return workspaceId === 'demo_mode'
    ? 'Everything is pre-configured for this web-based demo. Demo Mode is fixed here and AI is disabled.'
    : 'Everything is pre-configured for this web-based demo. No need to change the engine or provide your own key.';
}

function allowedProvidersForWorkspace(workspaceId: string): EngineProvider[] {
  if (!isHostedWeb()) {
    return workspaceId === 'demo_mode'
      ? ['local', 'cursor-cli', 'openai', 'anthropic', 'ollama']
      : ['cursor-cli', 'openai', 'anthropic', 'ollama'];
  }
  return workspaceId === 'demo_mode' ? ['local'] : ['openai'];
}

export async function GET(req: Request) {
  return withWorkspaceRoute(req, async (ctx) => {
    const meta = getProjectMeta();
    const engine = getEngineForWorkspace();
    const effective = resolveWorkspaceEngineConfig(meta);
    const provider = (isEngineProvider(meta.engine_provider) ? meta.engine_provider : 'local') as EngineProvider;
    const effectiveProvider = effective.provider;
    const effectiveEngine =
      effectiveProvider === provider
        ? engine
        : buildEngine({
            provider: effectiveProvider,
            model: effective.model,
            endpoint: effective.endpoint,
            apiKeyEnvVar: effective.apiKeyEnvVar,
          });
    return NextResponse.json({
      provider: effectiveProvider,
      model: meta.engine_model || effectiveEngine.defaultModel,
      endpoint: meta.engine_endpoint,
      api_key_env: meta.engine_api_key_env,
      default_model: effectiveEngine.defaultModel,
      hosted: isHostedWeb(),
      locked: isHostedWeb(),
      lock_message: hostedEngineLockMessage(ctx.id),
      allowed_providers: allowedProvidersForWorkspace(ctx.id),
    });
  });
}

interface PutBody {
  provider: string;
  model?: string;
  endpoint?: string;
  api_key_env?: string;
}

function cleanProviderModel(provider: EngineProvider, model: string | undefined): string | null {
  const trimmed = model?.trim();
  if (!trimmed || trimmed === 'no-ai') return null;
  if (provider === 'local') return null;
  return trimmed;
}

export async function PUT(req: NextRequest) {
  return withWorkspaceRoute(req, async (ctx) => {
    if (isHostedWeb()) {
      return NextResponse.json({ error: hostedEngineLockMessage(ctx.id) }, { status: 403 });
    }
    let body: PutBody;
    try {
      body = (await req.json()) as PutBody;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }
    if (!isEngineProvider(body.provider)) {
      return NextResponse.json(
        { error: `Unknown provider: ${body.provider}` },
        { status: 400 }
      );
    }
    const allowedProviders = allowedProvidersForWorkspace(ctx.id);
    if (!allowedProviders.includes(body.provider)) {
      return NextResponse.json(
        { error: isHostedWeb() ? 'Hosted demo supports Demo Mode and OpenAI only.' : 'Demo mode is only available for the bundled Demo Mode workspace.' },
        { status: 403 }
      );
    }
    const next = updateWorkspaceEngineConfig({
      provider: body.provider,
      model: cleanProviderModel(body.provider, body.model),
      endpoint: body.provider === 'local' ? null : body.endpoint ?? null,
      apiKeyEnvVar: body.provider === 'local' ? null : body.api_key_env ?? null,
    });
    const engine = buildEngine(next);
    return NextResponse.json({
      provider: next.provider,
      model: next.model ?? engine.defaultModel,
      endpoint: next.endpoint ?? '',
      api_key_env: next.apiKeyEnvVar ?? '',
      default_model: engine.defaultModel,
      hosted: isHostedWeb(),
      locked: isHostedWeb(),
      lock_message: hostedEngineLockMessage(ctx.id),
      allowed_providers: allowedProviders,
    });
  });
}
