import fs from 'fs';
import path from 'path';
import { NextRequest, NextResponse } from 'next/server';
import { getServerSupabase, WEB_UPLOAD_BUCKET, WEB_UPLOAD_MAX_BYTES, WEB_UPLOAD_MAX_FILE_BYTES } from '@/lib/supabase/server';
import { safeUploadRelativePath, shouldAcceptUploadPath } from '@/lib/web-upload/filter';
import { webUploadRoot } from '@/lib/web-upload/workspace';
import {
  addWorkspace,
  cleanupExpiredWorkspaces,
  removeWorkspace,
  removeWorkspaceFiles,
  type WorkspaceRecord,
} from '@/lib/workspaces/registry';
import { withWorkspaceId } from '@/lib/workspaces/context';
import { runIngestion } from '@/lib/ingest/ingest';
import {
  cleanupSupabaseUploadsForWorkspaces,
  removeSupabaseUploadPrefix,
} from '@/lib/web-upload/cleanup';
import { ensureWorkspaceSessionId, setWorkspaceSessionCookie } from '@/lib/workspaces/session';
import {
  hydrateSessionWorkspaces,
  persistSessionWorkspaces,
  persistWorkspaceDb,
  workspaceDbStoragePath,
} from '@/lib/workspaces/persistence';

export const maxDuration = 300;

interface ProcessBody {
  uploadId?: string;
  bucket?: string;
  workspaceName?: string;
  files?: Array<{
    relativePath?: string;
    objectPath?: string;
    size?: number;
  }>;
}

interface MaterializeStats {
  accepted: number;
  skipped: number;
  bytes: number;
  outputDir: string;
}

const DEFAULT_MAX_ACCEPTED_BYTES = Number(process.env.BIRDBRAIN_WEB_ACCEPTED_TEXT_MAX_BYTES || WEB_UPLOAD_MAX_BYTES);
const DEFAULT_MAX_FILES = Number(process.env.BIRDBRAIN_WEB_ACCEPTED_FILE_MAX || 400);
const DOWNLOAD_CONCURRENCY = Number(process.env.BIRDBRAIN_WEB_DOWNLOAD_CONCURRENCY || 6);
const WEB_WORKSPACE_TTL_SECONDS = Number(process.env.BIRDBRAIN_WEB_WORKSPACE_TTL_SECONDS || 60 * 60 * 24);

export async function POST(req: NextRequest) {
  const expired = cleanupExpiredWorkspaces();
  void cleanupSupabaseUploadsForWorkspaces(expired);
  const { sessionId } = ensureWorkspaceSessionId(req);
  await hydrateSessionWorkspaces(sessionId);

  let body: ProcessBody = {};
  try {
    body = (await req.json()) as ProcessBody;
  } catch {
    const res = NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    setWorkspaceSessionCookie(res, sessionId);
    return res;
  }

  const uploadId = (body.uploadId || '').trim();
  const bucket = (body.bucket || WEB_UPLOAD_BUCKET).trim();
  const workspaceName = safeWorkspaceName(body.workspaceName) || `Upload ${uploadId.slice(0, 6)}`;
  const files = normalizeManifest(uploadId, body.files || []);
  if (!uploadId || files.length === 0) {
    const res = NextResponse.json({ error: 'uploadId and uploaded files are required' }, { status: 400 });
    setWorkspaceSessionCookie(res, sessionId);
    return res;
  }
  const storagePrefix = `uploads/${uploadId}`;
  const pdfCount = files.filter((file) => /\.pdf$/i.test(file.relativePath)).length;
  if (pdfCount > 0) {
    console.log(`[pdf-ocr-fork] Upload contains ${pdfCount} PDF${pdfCount === 1 ? '' : 's'}; ingest will use GPT OCR only for PDF parsing.`);
  }

  try {
    const supabase = getServerSupabase();
    const materialized = await materializeUploadedFiles(supabase, bucket, uploadId, workspaceName, files);
    if (materialized.accepted === 0) {
      await removeSupabaseUploadPrefix(bucket, storagePrefix).catch(() => {
        // best-effort cleanup
      });
      const res = NextResponse.json(
        { error: 'No readable text/code files were found in that folder.' },
        { status: 400 }
      );
      setWorkspaceSessionCookie(res, sessionId);
      return res;
    }

    const workspace = addWorkspace({
      folderPath: materialized.outputDir,
      name: workspaceName,
      ownerSessionId: sessionId,
      expiresAt: Math.floor(Date.now() / 1000) + WEB_WORKSPACE_TTL_SECONDS,
      sourceKind: 'web-upload',
      uploadId,
      storageBucket: bucket,
      storagePrefix,
      dbStoragePath: workspaceDbStoragePath(uploadId),
      retainedBytes: materialized.bytes,
    });
    const stats = await withWorkspaceId(workspace.id, async () => {
      const result = await runIngestion(materialized.outputDir, { includeCode: false });
      return result;
    });

    if (stats.total === 0 || stats.entities_seeded === 0) {
      await cleanupBrokenWorkspace(workspace, sessionId);
      const res = NextResponse.json(
        {
          error:
            'This folder uploaded, but Bird Brain could not find enough readable project text to build concepts from it. Try a folder with Markdown, TXT, HTML, DOCX, or code files.',
        },
        { status: 400 }
      );
      setWorkspaceSessionCookie(res, sessionId);
      return res;
    }

    await removeSupabaseUploadPrefix(bucket, storagePrefix);
    await persistWorkspaceDb(workspace);
    await persistSessionWorkspaces(sessionId);

    const res = NextResponse.json({
      ok: true,
      workspace,
      extraction: materialized,
      stats,
    });
    setWorkspaceSessionCookie(res, sessionId);
    return res;
  } catch (err) {
    await removeSupabaseUploadPrefix(bucket, storagePrefix).catch(() => {
      // best-effort cleanup
    });
    const res = NextResponse.json(
      { error: err instanceof Error ? err.message : 'Could not process uploaded folder.' },
      { status: 500 }
    );
    setWorkspaceSessionCookie(res, sessionId);
    return res;
  }
}

async function cleanupBrokenWorkspace(workspace: WorkspaceRecord, sessionId: string | null) {
  removeWorkspace(workspace.id);
  removeWorkspaceFiles(workspace);
  await cleanupSupabaseUploadsForWorkspaces([workspace]);
  await persistSessionWorkspaces(sessionId);
}

function safeWorkspaceName(name?: string) {
  const normalized = (name || '').replace(/[^\w .()'&-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return normalized.slice(0, 80);
}

function normalizeManifest(uploadId: string, files: NonNullable<ProcessBody['files']>) {
  const prefix = `uploads/${uploadId}/files/`;
  return files
    .map((file) => {
      const relativePath = safeUploadRelativePath((file.relativePath || '').trim());
      const objectPath = (file.objectPath || '').trim();
      const size = Number(file.size || 0);
      return { relativePath, objectPath, size };
    })
    .filter((file): file is { relativePath: string; objectPath: string; size: number } =>
      Boolean(
        file.relativePath &&
          shouldAcceptUploadPath(file.relativePath) &&
          file.objectPath.startsWith(prefix) &&
          file.objectPath.endsWith(file.relativePath) &&
          Number.isFinite(file.size) &&
          file.size > 0 &&
          file.size <= WEB_UPLOAD_MAX_FILE_BYTES
      )
    );
}

async function materializeUploadedFiles(
  supabase: ReturnType<typeof getServerSupabase>,
  bucket: string,
  uploadId: string,
  workspaceName: string,
  files: Array<{ relativePath: string; objectPath: string; size: number }>
): Promise<MaterializeStats> {
  const root = path.join(
    webUploadRoot(),
    uploadId,
    safeWorkspaceDirName(workspaceName) || 'uploaded-folder'
  );
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });

  const stats: MaterializeStats = { accepted: 0, skipped: 0, bytes: 0, outputDir: root };
  const folderPrefix = commonFolderPrefix(files.map((file) => file.relativePath));
  const planned: Array<{ relativePath: string; objectPath: string; size: number; dest: string }> = [];

  for (const file of files) {
    if (stats.accepted >= DEFAULT_MAX_FILES || stats.bytes + file.size > DEFAULT_MAX_ACCEPTED_BYTES) {
      stats.skipped++;
      continue;
    }

    const workspaceRelative = stripFolderPrefix(file.relativePath, folderPrefix);
    if (!workspaceRelative) {
      stats.skipped++;
      continue;
    }

    const dest = path.join(root, workspaceRelative);
    if (!dest.startsWith(root + path.sep)) {
      stats.skipped++;
      continue;
    }
    planned.push({ ...file, dest });
    stats.accepted++;
    stats.bytes += file.size;
  }

  let next = 0;
  const workerCount = Math.max(1, Math.min(DOWNLOAD_CONCURRENCY, planned.length));
  const failed = new Set<string>();

  async function worker() {
    while (true) {
      const idx = next++;
      if (idx >= planned.length) return;
      const item = planned[idx];
      const { data, error } = await supabase.storage.from(bucket).download(item.objectPath);
      if (error || !data) {
        failed.add(item.relativePath);
        continue;
      }
      const bytes = Buffer.from(await data.arrayBuffer());
      fs.mkdirSync(path.dirname(item.dest), { recursive: true });
      fs.writeFileSync(item.dest, bytes);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (failed.size > 0) {
    stats.accepted -= failed.size;
    for (const relativePath of failed) {
      const item = planned.find((entry) => entry.relativePath === relativePath);
      if (item) stats.bytes -= item.size;
    }
    stats.skipped += failed.size;
  }

  return stats;
}

function safeWorkspaceDirName(name: string) {
  return name.replace(/[^a-zA-Z0-9 .()'&_-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}

function commonFolderPrefix(paths: string[]) {
  const firstParts = paths[0]?.split('/').filter(Boolean) || [];
  if (firstParts.length < 2) return null;

  const candidate = firstParts[0];
  return paths.every((entryPath) => entryPath.split('/').filter(Boolean)[0] === candidate)
    ? candidate
    : null;
}

function stripFolderPrefix(relativePath: string, folderPrefix: string | null) {
  if (!folderPrefix) return relativePath;
  const parts = relativePath.split('/').filter(Boolean);
  if (parts[0] !== folderPrefix) return relativePath;
  return parts.slice(1).join('/');
}
