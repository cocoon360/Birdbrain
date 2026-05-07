import { NextRequest, NextResponse } from 'next/server';
import { withWorkspaceRoute } from '@/lib/workspaces/route';
import {
  hasSecretSource,
  listLocalSecretKeys,
  setLocalSecret,
  setSessionSecret,
} from '@/lib/engine/secrets';
import { setHostedSecretCookie } from '@/lib/engine/request-secrets';
import { readWorkspaceSessionId } from '@/lib/workspaces/session';

// Lets the UI report which secrets exist and lets the user store one into
// the local data/secrets.json fallback. In the desktop build the
// registered resolver will intercept before we hit local storage so the
// OS keychain wins. This route never returns the secret value itself.

export async function GET(req: Request) {
  return withWorkspaceRoute(req, async () => {
    const keys = listLocalSecretKeys();
    const statuses = keys.map((key) => ({ env_var: key, ...hasSecretSource(key) }));
    return NextResponse.json({ secrets: statuses });
  });
}

interface PutBody {
  env_var: string;
  value?: string | null;
}

function hostedEngineLockMessage(workspaceId: string) {
  return workspaceId === 'demo_mode'
    ? 'Everything is pre-configured for this web-based demo. Demo Mode is fixed here and AI is disabled.'
    : 'Everything is pre-configured for this web-based demo. No need to change the engine or provide your own key.';
}

export async function PUT(req: NextRequest) {
  return withWorkspaceRoute(req, async (ctx) => {
    if (process.env.VERCEL === '1') {
      return NextResponse.json({ error: hostedEngineLockMessage(ctx.id) }, { status: 403 });
    }
    let body: PutBody;
    try {
      body = (await req.json()) as PutBody;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }
    if (!body.env_var || typeof body.env_var !== 'string') {
      return NextResponse.json({ error: 'env_var is required' }, { status: 400 });
    }
    try {
      const sessionId = readWorkspaceSessionId(req);
      if (process.env.VERCEL === '1') {
        if (!sessionId || sessionId !== ctx.owner_session_id) {
          return NextResponse.json({ error: 'Session-owned workspace is required to store a hosted key.' }, { status: 403 });
        }
        setSessionSecret(sessionId, body.env_var, body.value ?? null);
      } else {
        setLocalSecret(body.env_var, body.value ?? null);
      }
    } catch (err) {
      return NextResponse.json(
        {
          error:
            err instanceof Error ? err.message : 'Failed to write local secret',
        },
        { status: 500 }
      );
    }
    const status = hasSecretSource(body.env_var);
    const res = NextResponse.json({ env_var: body.env_var, ...status, session: status.session || process.env.VERCEL === '1' });
    if (process.env.VERCEL === '1') {
      setHostedSecretCookie(res, body.env_var, body.value ?? null);
    }
    return res;
  });
}

export async function DELETE(req: NextRequest) {
  return withWorkspaceRoute(req, async (ctx) => {
    if (process.env.VERCEL === '1') {
      return NextResponse.json({ error: hostedEngineLockMessage(ctx.id) }, { status: 403 });
    }
    const url = new URL(req.url);
    const envVar = url.searchParams.get('env_var');
    if (!envVar) {
      return NextResponse.json({ error: 'env_var is required' }, { status: 400 });
    }
    const sessionId = readWorkspaceSessionId(req);
    if (process.env.VERCEL === '1') {
      if (!sessionId || sessionId !== ctx.owner_session_id) {
        return NextResponse.json({ error: 'Session-owned workspace is required to clear a hosted key.' }, { status: 403 });
      }
      setSessionSecret(sessionId, envVar, null);
    } else {
      setLocalSecret(envVar, null);
    }
    const status = hasSecretSource(envVar);
    const res = NextResponse.json({ env_var: envVar, ...status, session: false });
    if (process.env.VERCEL === '1') {
      setHostedSecretCookie(res, envVar, null);
    }
    return res;
  });
}

// POST check/status for a specific env var — single-lookup helper used by
// the settings panel to show a green check when the key is reachable.
export async function POST(req: NextRequest) {
  return withWorkspaceRoute(req, async (ctx) => {
    let body: { env_var?: string } = {};
    try {
      body = await req.json();
    } catch {
      // empty body
    }
    if (!body.env_var) {
      return NextResponse.json({ error: 'env_var is required' }, { status: 400 });
    }
    if (process.env.VERCEL === '1') {
      return NextResponse.json(
        { error: hostedEngineLockMessage(ctx.id) },
        { status: 403 }
      );
    }
    return NextResponse.json({ env_var: body.env_var, ...hasSecretSource(body.env_var) });
  });
}
