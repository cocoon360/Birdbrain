import { AsyncLocalStorage } from 'async_hooks';
import {
  adoptLegacyWorkspace,
  ensureDemoModeWorkspace,
  getWorkspace,
  getWorkspaceForSession,
  listWorkspacesForSession,
  touchWorkspace,
} from './registry';
import { readWorkspaceSessionId } from './session';
import {
  hydrateSessionWorkspaces,
  hydrateWorkspaceDb,
  persistSessionWorkspaces,
  persistWorkspaceDb,
} from './persistence';
import { runWithSecretRequest } from '../engine/request-secrets';

// Request-scoped workspace context. Every HTTP request that touches the DB
// must run inside runWithWorkspace so getDb() in lib/db/database.ts can
// resolve the right per-workspace SQLite file. This keeps the (many) query
// call sites unchanged — they just read the current workspace id out of the
// async-local store.

export interface WorkspaceContext {
  id: string;
  name: string;
  folder_path: string;
  db_path: string;
  owner_session_id: string | null;
  source_kind?: 'demo' | 'local' | 'web-upload';
  storage_bucket?: string | null;
  db_storage_path?: string | null;
}

const als = new AsyncLocalStorage<WorkspaceContext>();

export function getCurrentWorkspace(): WorkspaceContext | null {
  return als.getStore() ?? null;
}

export function runWithWorkspace<T>(ctx: WorkspaceContext, fn: () => T): T {
  return als.run(ctx, fn);
}

// Resolve a workspace id from common request transports: ?ws=… query param,
// x-birdbrain-workspace header, or as a fallback the most recently opened
// workspace. If nothing is registered yet, adopt the legacy single-DB as a
// starter workspace so existing data keeps working.
export function resolveWorkspaceContext(req: Request): WorkspaceContext | null {
  adoptLegacyWorkspace();
  ensureDemoModeWorkspace();

  const url = new URL(req.url);
  const sessionId = readWorkspaceSessionId(req);
  const headerId = req.headers.get('x-birdbrain-workspace');
  const queryId = url.searchParams.get('ws');
  const candidate = (queryId || headerId || '').trim();

  if (candidate) {
    const record = getWorkspaceForSession(candidate, sessionId);
    if (record) return toContext(record);
  }

  // For API calls that arrive before the client fetch patch adds `ws`,
  // recover workspace identity from the referring workspace page URL.
  // This avoids cross-workspace bleed while still keeping API routes usable.
  if (url.pathname.startsWith('/api/')) {
    const refererId = workspaceIdFromReferer(req.headers.get('referer'));
    if (refererId) {
      const record = getWorkspaceForSession(refererId, sessionId);
      if (record) return toContext(record);
    }
    return null;
  }

  const all = listWorkspacesForSession(sessionId);
  if (all.length === 0) return null;

  // No explicit id on the request → fall back to the most recently opened
  // workspace (or first-added if none have been opened yet). This keeps
  // legacy URLs that don't know about workspaces still working during the
  // migration window.
  const sorted = [...all].sort(
    (a, b) => (b.last_opened_at ?? b.created_at) - (a.last_opened_at ?? a.created_at)
  );
  return toContext(sorted[0]);
}

function workspaceIdFromReferer(referer: string | null): string | null {
  if (!referer) return null;
  try {
    const url = new URL(referer);
    const match = url.pathname.match(/^\/w\/([^/]+)/);
    if (!match?.[1]) return null;
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

function toContext(record: {
  id: string;
  name: string;
  folder_path: string;
  db_path: string;
  owner_session_id?: string | null;
  source_kind?: 'demo' | 'local' | 'web-upload';
  storage_bucket?: string | null;
  db_storage_path?: string | null;
}): WorkspaceContext {
  return {
    id: record.id,
    name: record.name,
    folder_path: record.folder_path,
    db_path: record.db_path,
    owner_session_id: record.owner_session_id ?? null,
    source_kind: record.source_kind,
    storage_bucket: record.storage_bucket ?? null,
    db_storage_path: record.db_storage_path ?? null,
  };
}

// Convenience wrapper for API route handlers. Pulls the workspace off the
// request, installs it in async-local storage for the duration of `fn`, and
// returns the response. If no workspace exists yet, fn still runs but
// getDb() will throw — callers should check and surface a helpful UI error.
export async function withWorkspace<T>(
  req: Request,
  fn: (ctx: WorkspaceContext | null) => Promise<T> | T
): Promise<T> {
  const sessionId = readWorkspaceSessionId(req);
  await hydrateSessionWorkspaces(sessionId);
  const ctx = resolveWorkspaceContext(req);
  if (!ctx) return fn(null);
  const shouldPersist = shouldPersistWorkspaceDb(req);
  await hydrateWorkspaceDb(ctx, { force: shouldPersist });
  touchWorkspace(ctx.id);
  const result = await als.run(ctx, () => runWithSecretRequest(req, () => Promise.resolve(fn(ctx))));
  if (shouldPersist) {
    await persistWorkspaceDb(ctx);
  }
  await persistSessionWorkspaces(ctx.owner_session_id);
  return result;
}

function shouldPersistWorkspaceDb(req: Request) {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD') return false;
  return true;
}

// Variant used by long-running tasks (ingestion, ontology rebuild) that have
// an explicit workspace id and don't get it from a request.
export async function withWorkspaceId<T>(
  workspaceId: string,
  fn: (ctx: WorkspaceContext) => Promise<T> | T
): Promise<T> {
  adoptLegacyWorkspace();
  ensureDemoModeWorkspace();
  const record = getWorkspace(workspaceId);
  if (!record) throw new Error(`Unknown workspace: ${workspaceId}`);
  await hydrateWorkspaceDb(record, { force: true });
  const ctx = toContext(record);
  const result = await als.run(ctx, () => Promise.resolve(fn(ctx)));
  await persistWorkspaceDb(ctx);
  await persistSessionWorkspaces(ctx.owner_session_id);
  return result;
}
