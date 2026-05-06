import { NextRequest, NextResponse } from 'next/server';
import {
  addWorkspace,
  adoptLegacyWorkspace,
  cleanupExpiredWorkspaces,
  ensureDemoModeWorkspace,
  getWorkspaceForSession,
  listWorkspacesForSession,
  removeWorkspaceFiles,
  removeWorkspaceForSession,
  renameWorkspace,
} from '@/lib/workspaces/registry';
import { cleanupSupabaseUploadsForWorkspaces } from '@/lib/web-upload/cleanup';
import { ensureWorkspaceSessionId, setWorkspaceSessionCookie } from '@/lib/workspaces/session';
import { hydrateSessionWorkspaces, persistSessionWorkspaces } from '@/lib/workspaces/persistence';

// Workspace CRUD does not need a workspace context — it operates on the
// global registry. Legacy adoption runs on every call so the first time a
// user opens the UI after upgrading, their existing DB becomes a workspace.
export async function GET(req: NextRequest) {
  adoptLegacyWorkspace();
  ensureDemoModeWorkspace();
  const { sessionId } = ensureWorkspaceSessionId(req);
  await hydrateSessionWorkspaces(sessionId);
  const expired = cleanupExpiredWorkspaces();
  void cleanupSupabaseUploadsForWorkspaces(expired);
  await persistSessionWorkspaces(sessionId);
  const res = NextResponse.json({
    workspaces: listWorkspacesForSession(sessionId),
    deployment: deploymentInfo(),
  });
  setWorkspaceSessionCookie(res, sessionId);
  return res;
}

function deploymentInfo() {
  const deploymentName = (process.env.VERCEL_URL || '').split('.')[0] || '';
  const commitSha = process.env.VERCEL_GIT_COMMIT_SHA || '';
  return {
    name: deploymentName,
    short_name: deploymentName.slice(0, 9),
    commit: commitSha.slice(0, 9),
    message: process.env.VERCEL_GIT_COMMIT_MESSAGE || '',
    branch: process.env.VERCEL_GIT_COMMIT_REF || '',
  };
}

interface AddBody {
  folder_path: string;
  name?: string;
  db_path?: string;
}

export async function POST(req: NextRequest) {
  if (!isLocalhost(getRequestHostname(req)) && process.env.BIRDBRAIN_ALLOW_REMOTE_LOCAL_INGEST !== '1') {
    return NextResponse.json(
      { error: 'Local path ingest is only available from localhost.' },
      { status: 403 }
    );
  }
  const { sessionId } = ensureWorkspaceSessionId(req);
  await hydrateSessionWorkspaces(sessionId);

  let body: AddBody;
  try {
    body = (await req.json()) as AddBody;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  if (!body.folder_path || typeof body.folder_path !== 'string') {
    return NextResponse.json(
      { error: 'folder_path is required' },
      { status: 400 }
    );
  }
  try {
    const record = addWorkspace({
      folderPath: body.folder_path,
      name: body.name,
      dbPath: body.db_path,
      ownerSessionId: sessionId,
      sourceKind: 'local',
    });
    await persistSessionWorkspaces(sessionId);
    const res = NextResponse.json({ workspace: record });
    setWorkspaceSessionCookie(res, sessionId);
    return res;
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Failed to add workspace' },
      { status: 400 }
    );
  }
}

function isLocalhost(hostname: string) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

function getRequestHostname(req: NextRequest) {
  const host = req.headers.get('host') || '';
  return host.replace(/^\[/, '').replace(/\]$/, '').split(':')[0];
}

interface PatchBody {
  id: string;
  name?: string;
}

export async function PATCH(req: NextRequest) {
  const { sessionId } = ensureWorkspaceSessionId(req);
  await hydrateSessionWorkspaces(sessionId);
  let body: PatchBody;
  try {
    body = (await req.json()) as PatchBody;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  if (!body.id) return NextResponse.json({ error: 'id is required' }, { status: 400 });
  if (body.name) {
    if (!getWorkspaceForSession(body.id, sessionId)) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    }
    const updated = renameWorkspace(body.id, body.name);
    if (!updated) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    await persistSessionWorkspaces(sessionId);
    const res = NextResponse.json({ workspace: updated });
    setWorkspaceSessionCookie(res, sessionId);
    return res;
  }
  return NextResponse.json({ error: 'No changes supplied' }, { status: 400 });
}

export async function DELETE(req: NextRequest) {
  const { sessionId } = ensureWorkspaceSessionId(req);
  await hydrateSessionWorkspaces(sessionId);
  const url = new URL(req.url);
  const id = url.searchParams.get('id');
  if (!id) return NextResponse.json({ error: 'id is required' }, { status: 400 });
  if (id === 'demo_mode') {
    return NextResponse.json(
      { error: 'Demo Mode is pinned and cannot be removed.' },
      { status: 403 }
    );
  }
  const workspace = getWorkspaceForSession(id, sessionId);
  const ok = removeWorkspaceForSession(id, sessionId);
  if (!ok) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  if (workspace) {
    removeWorkspaceFiles(workspace);
    void cleanupSupabaseUploadsForWorkspaces([workspace]);
  }
  await persistSessionWorkspaces(sessionId);
  const res = NextResponse.json({ ok: true });
  setWorkspaceSessionCookie(res, sessionId);
  return res;
}
