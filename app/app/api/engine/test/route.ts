import { NextRequest, NextResponse } from 'next/server';
import { withWorkspaceRoute } from '@/lib/workspaces/route';
import { getProjectMeta } from '@/lib/db/queries';
import {
  buildEngine,
  isEngineProvider,
  resolveWorkspaceEngineConfig,
  type EngineProvider,
} from '@/lib/engine';

// Runs a tiny connectivity check against the provided engine config without
// persisting it. Merges the request body with saved workspace meta so an
// omitted `model` field (JSON drops `undefined`) still tests the saved model.

interface TestBody {
  provider?: string;
  model?: string;
  endpoint?: string;
  api_key_env?: string;
}

function resolveEngineConfigForTest(body: TestBody) {
  const meta = getProjectMeta();
  const saved = resolveWorkspaceEngineConfig(meta);
  const rawProvider = body.provider?.trim();
  const provider: EngineProvider = rawProvider
    ? isEngineProvider(rawProvider) ? rawProvider : 'local'
    : saved.provider;

  const hasExplicitModel = typeof body.model === 'string' && body.model.trim().length > 0;
  const rawModel = hasExplicitModel ? body.model!.trim() : saved.model?.trim() || null;
  const model = !rawModel || rawModel === 'no-ai' || provider === 'local' ? null : rawModel;

  const hasExplicitEndpoint = typeof body.endpoint === 'string' && body.endpoint.trim().length > 0;
  const endpoint = hasExplicitEndpoint ? body.endpoint!.trim() : saved.endpoint?.trim() || null;

  const hasExplicitKeyEnv =
    typeof body.api_key_env === 'string' && body.api_key_env.trim().length > 0;
  const apiKeyEnvVar = hasExplicitKeyEnv
    ? body.api_key_env!.trim()
    : saved.apiKeyEnvVar?.trim() || null;

  return { provider, model, endpoint, apiKeyEnvVar };
}

function isHostedWeb() {
  return process.env.VERCEL === '1';
}

function hostedEngineLockMessage(workspaceId: string) {
  return workspaceId === 'demo_mode'
    ? 'Everything is pre-configured for this web-based demo. Demo Mode is fixed here and AI is disabled.'
    : 'Everything is pre-configured for this web-based demo. No need to change the engine or provide your own key.';
}

function providerAllowedForHostedDemo(provider: EngineProvider, workspaceId: string) {
  if (!isHostedWeb()) return true;
  return provider === 'openai' || (workspaceId === 'demo_mode' && provider === 'local');
}

export async function POST(req: NextRequest) {
  return withWorkspaceRoute(req, async (ctx) => {
    if (isHostedWeb()) {
      return NextResponse.json(
        {
          ok: false,
          message: hostedEngineLockMessage(ctx.id),
        },
        { status: 403 }
      );
    }
    let body: TestBody = {};
    try {
      body = (await req.json()) as TestBody;
    } catch {
      /* empty body — use saved meta only */
    }

    const merged = resolveEngineConfigForTest(body);
    if (!providerAllowedForHostedDemo(merged.provider, ctx.id)) {
      return NextResponse.json(
        {
          ok: false,
          provider: merged.provider,
          message: isHostedWeb()
            ? 'Hosted demo supports Demo Mode and OpenAI only.'
            : 'Demo mode is only available for the bundled Demo Mode workspace.',
        },
        { status: 403 }
      );
    }
    const engine = buildEngine(merged);

    if (!engine.test) {
      return NextResponse.json({
        ok: false,
        provider: engine.provider,
        message: `${engine.provider} does not expose a test method.`,
      });
    }

    const result = await engine.test();
    return NextResponse.json({
      ok: result.ok,
      provider: engine.provider,
      model: result.model ?? engine.defaultModel,
      message: result.message,
    });
  });
}
