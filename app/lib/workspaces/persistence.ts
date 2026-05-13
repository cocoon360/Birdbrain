import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { getServerSupabase, WEB_UPLOAD_BUCKET } from '@/lib/supabase/server';
import { checkpointWorkspace, closeWorkspace } from '@/lib/db/database';
import {
  getWorkspace,
  listWorkspacesForSession,
  replaceSessionWorkspaces,
  type WorkspaceRecord,
} from './registry';
import type { WorkspaceContext } from './context';

const PERSIST_PREFIX = process.env.BIRDBRAIN_WORKSPACE_PERSIST_PREFIX || 'workspace-state';

function isHostedPersistenceEnabled() {
  return process.env.VERCEL === '1' || process.env.BIRDBRAIN_FORCE_SUPABASE_WORKSPACES === '1';
}

function sessionRegistryPath(sessionId: string) {
  return `${PERSIST_PREFIX}/sessions/${sessionId}/workspaces.json`;
}

export function workspaceDbStoragePath(workspaceId: string) {
  return `${PERSIST_PREFIX}/workspaces/${workspaceId}/app.db`;
}

function isPersistableWorkspace(workspace: Pick<WorkspaceRecord | WorkspaceContext, 'source_kind' | 'owner_session_id'>) {
  return isHostedPersistenceEnabled() && workspace.source_kind === 'web-upload' && Boolean(workspace.owner_session_id);
}

function tempDbPath(dbPath: string, label: string) {
  return `${dbPath}.${label}.${process.pid}.${Date.now()}.tmp`;
}

function sqliteFileIsValid(dbPath: string) {
  if (!fs.existsSync(dbPath)) return false;
  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const result = db.pragma('quick_check', { simple: true });
    return result === 'ok';
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      // best-effort validation cleanup
    }
  }
}

function checkpointSqliteFile(dbPath: string) {
  if (!fs.existsSync(dbPath)) return;
  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath);
    db.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    try {
      db?.close();
    } catch {
      // best-effort checkpoint cleanup
    }
  }
}

export async function hydrateSessionWorkspaces(sessionId: string | null) {
  if (!isHostedPersistenceEnabled() || !sessionId) return;

  const supabase = getServerSupabase();
  const { data, error } = await supabase.storage.from(WEB_UPLOAD_BUCKET).download(sessionRegistryPath(sessionId));
  if (error || !data) return;

  try {
    const parsed = JSON.parse(await data.text()) as { workspaces?: WorkspaceRecord[] };
    if (Array.isArray(parsed.workspaces)) {
      replaceSessionWorkspaces(sessionId, parsed.workspaces);
    }
  } catch {
    // Ignore malformed persisted registry; the local registry remains authoritative for this request.
  }
}

export async function persistSessionWorkspaces(sessionId: string | null) {
  if (!isHostedPersistenceEnabled() || !sessionId) return;

  const workspaces = listWorkspacesForSession(sessionId).filter((workspace) => workspace.owner_session_id === sessionId);
  const body = JSON.stringify({ schemaVersion: 1, workspaces }, null, 2);
  const supabase = getServerSupabase();
  await supabase.storage.from(WEB_UPLOAD_BUCKET).upload(sessionRegistryPath(sessionId), body, {
    contentType: 'application/json',
    upsert: true,
  });
}

export async function hydrateWorkspaceDb(
  workspace: WorkspaceRecord | WorkspaceContext,
  options: { force?: boolean } = {}
) {
  if (!isPersistableWorkspace(workspace)) return;
  if (!options.force && sqliteFileIsValid(workspace.db_path)) return;

  const dbStoragePath = workspace.db_storage_path || workspaceDbStoragePath(workspace.id);
  const supabase = getServerSupabase();
  const { data, error } = await supabase.storage.from(WEB_UPLOAD_BUCKET).download(dbStoragePath);
  if (error || !data) return;

  fs.mkdirSync(path.dirname(workspace.db_path), { recursive: true });
  const tmp = tempDbPath(workspace.db_path, 'hydrate');
  try {
    fs.writeFileSync(tmp, Buffer.from(await data.arrayBuffer()));
    if (!sqliteFileIsValid(tmp)) {
      throw new Error(`Persisted workspace database failed integrity check: ${workspace.id}`);
    }
    closeWorkspace(workspace.id);
    fs.renameSync(tmp, workspace.db_path);
  } finally {
    if (fs.existsSync(tmp)) {
      fs.rmSync(tmp, { force: true });
    }
  }
}

export async function persistWorkspaceDb(workspace: WorkspaceRecord | WorkspaceContext | string) {
  const record = typeof workspace === 'string' ? getWorkspace(workspace) : workspace;
  if (!record || !isPersistableWorkspace(record)) return;
  if (!fs.existsSync(record.db_path)) return;

  checkpointWorkspace(record.id);
  checkpointSqliteFile(record.db_path);
  if (!sqliteFileIsValid(record.db_path)) {
    throw new Error(`Workspace database failed integrity check before upload: ${record.id}`);
  }
  const tmp = tempDbPath(record.db_path, 'persist');
  const dbStoragePath = record.db_storage_path || workspaceDbStoragePath(record.id);
  const supabase = getServerSupabase();
  try {
    fs.copyFileSync(record.db_path, tmp);
    if (!sqliteFileIsValid(tmp)) {
      throw new Error(`Workspace database snapshot failed integrity check before upload: ${record.id}`);
    }
    await supabase.storage.from(WEB_UPLOAD_BUCKET).upload(dbStoragePath, fs.readFileSync(tmp), {
      contentType: 'application/vnd.sqlite3',
      upsert: true,
    });
  } finally {
    if (fs.existsSync(tmp)) {
      fs.rmSync(tmp, { force: true });
    }
  }
}
