import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { getServerSupabase, WEB_UPLOAD_BUCKET, WEB_UPLOAD_MAX_BYTES, WEB_UPLOAD_MAX_FILE_BYTES } from '@/lib/supabase/server';
import { safeUploadRelativePath, shouldAcceptUploadPath } from '@/lib/web-upload/filter';
import {
  cleanupExpiredWorkspaces,
  getWorkspaceUsageForSession,
} from '@/lib/workspaces/registry';
import { cleanupSupabaseUploadsForWorkspaces } from '@/lib/web-upload/cleanup';
import { ensureWorkspaceSessionId, setWorkspaceSessionCookie } from '@/lib/workspaces/session';
import { hydrateSessionWorkspaces } from '@/lib/workspaces/persistence';

export const maxDuration = 30;

const MAX_ACTIVE_WORKSPACES_PER_SESSION = Number(process.env.BIRDBRAIN_MAX_ACTIVE_WORKSPACES_PER_SESSION || 3);
const MAX_RETAINED_BYTES_PER_SESSION = Number(
  process.env.BIRDBRAIN_MAX_RETAINED_BYTES_PER_SESSION || 500 * 1024 * 1024
);

interface SessionBody {
  workspaceName?: string;
  files?: Array<{
    relativePath?: string;
    size?: number;
  }>;
}

export async function POST(req: NextRequest) {
  const expired = cleanupExpiredWorkspaces();
  void cleanupSupabaseUploadsForWorkspaces(expired);
  const { sessionId } = ensureWorkspaceSessionId(req);
  await hydrateSessionWorkspaces(sessionId);

  let body: SessionBody = {};
  try {
    body = (await req.json()) as SessionBody;
  } catch {
    const res = NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    setWorkspaceSessionCookie(res, sessionId);
    return res;
  }

  const rawFiles = (body.files || [])
    .map((file) => ({
      relativePath: safeUploadRelativePath((file.relativePath || '').trim()),
      size: Number(file.size || 0),
    }))
    .filter((file): file is { relativePath: string; size: number } =>
      Boolean(file.relativePath && shouldAcceptUploadPath(file.relativePath) && Number.isFinite(file.size) && file.size > 0)
    );

  const oversizedCount = rawFiles.filter((file) => file.size > WEB_UPLOAD_MAX_FILE_BYTES).length;
  const files = rawFiles.filter((file) => file.size <= WEB_UPLOAD_MAX_FILE_BYTES);

  if (files.length === 0) {
    const perFileMb = Math.floor(WEB_UPLOAD_MAX_FILE_BYTES / 1024 / 1024);
    const message =
      oversizedCount > 0
        ? `All readable files exceeded the per-file limit of ${perFileMb} MB.`
        : 'Choose a folder with readable text or code files.';
    const res = NextResponse.json({ error: message }, { status: 400 });
    setWorkspaceSessionCookie(res, sessionId);
    return res;
  }

  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  if (totalBytes > WEB_UPLOAD_MAX_BYTES) {
    const res = NextResponse.json(
      { error: `Selected readable files must be smaller than ${Math.floor(WEB_UPLOAD_MAX_BYTES / 1024 / 1024)} MB.` },
      { status: 400 }
    );
    setWorkspaceSessionCookie(res, sessionId);
    return res;
  }

  const usage = getWorkspaceUsageForSession(sessionId);
  if (usage.workspaces >= MAX_ACTIVE_WORKSPACES_PER_SESSION) {
    const res = NextResponse.json(
      { error: `This browser already has ${MAX_ACTIVE_WORKSPACES_PER_SESSION} active uploaded workspaces. Remove one before uploading another.` },
      { status: 429 }
    );
    setWorkspaceSessionCookie(res, sessionId);
    return res;
  }
  if (usage.bytes + totalBytes > MAX_RETAINED_BYTES_PER_SESSION) {
    const res = NextResponse.json(
      { error: `This upload would exceed the browser workspace storage limit of ${Math.floor(MAX_RETAINED_BYTES_PER_SESSION / 1024 / 1024)} MB.` },
      { status: 429 }
    );
    setWorkspaceSessionCookie(res, sessionId);
    return res;
  }

  try {
    const supabase = getServerSupabase();
    const uploadId = crypto.randomBytes(10).toString('hex');
    const workspaceName = safeWorkspaceName(body.workspaceName) || inferWorkspaceName(files) || `Upload ${uploadId.slice(0, 6)}`;
    const signedFiles = await Promise.all(files.map(async (file) => {
      const objectPath = `uploads/${uploadId}/files/${file.relativePath}`;
      const { data, error } = await supabase.storage
        .from(WEB_UPLOAD_BUCKET)
        .createSignedUploadUrl(objectPath);
      if (error || !data?.token) {
        throw new Error(error?.message || `Could not create upload URL for ${file.relativePath}.`);
      }
      return {
        relativePath: file.relativePath,
        objectPath,
        size: file.size,
        token: data.token,
      };
    }));

    const res = NextResponse.json({
      uploadId,
      bucket: WEB_UPLOAD_BUCKET,
      workspaceName,
      files: signedFiles,
      maxBytes: WEB_UPLOAD_MAX_BYTES,
      maxFileBytes: WEB_UPLOAD_MAX_FILE_BYTES,
      skippedOversizedFiles: oversizedCount,
    });
    setWorkspaceSessionCookie(res, sessionId);
    return res;
  } catch (err) {
    const res = NextResponse.json(
      { error: err instanceof Error ? err.message : 'Supabase upload is not configured.' },
      { status: 500 }
    );
    setWorkspaceSessionCookie(res, sessionId);
    return res;
  }
}

function safeWorkspaceName(name?: string) {
  const normalized = (name || '').replace(/[^\w .()'&-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return normalized.slice(0, 80);
}

function inferWorkspaceName(files: Array<{ relativePath: string }>) {
  const root = files[0]?.relativePath.split('/').filter(Boolean)[0];
  return safeWorkspaceName(root);
}
