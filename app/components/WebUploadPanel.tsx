'use client';

import { useRef, useState } from 'react';
import { getBrowserSupabase } from '@/lib/supabase/client';
import { WEB_UPLOAD_MAX_MB, WEB_UPLOAD_BUCKET } from '@/lib/web-upload/config';
import { safeUploadRelativePath, shouldAcceptUploadPath } from '@/lib/web-upload/filter';

interface UploadSessionResponse {
  uploadId: string;
  bucket: string;
  workspaceName: string;
  maxBytes: number;
  files: Array<{
    relativePath: string;
    objectPath: string;
    size: number;
    token: string;
  }>;
  error?: string;
}

interface ProcessResponse {
  workspace?: { id: string; name: string };
  error?: string;
}

interface SelectedUploadFile {
  file: File;
  relativePath: string;
  size: number;
}

interface FilteredUploadFiles {
  accepted: SelectedUploadFile[];
  total: number;
  skipped: number;
  acceptedPdfs: number;
}

export function WebUploadPanel({ onOpenWorkspace }: { onOpenWorkspace: (workspaceId: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const selectionTimer = useRef<number | null>(null);

  function startSelectionWait(kind: 'folder' | 'files') {
    if (busy) return;
    if (selectionTimer.current != null) window.clearTimeout(selectionTimer.current);
    setMessage(`Waiting for ${kind} selection...`);
    selectionTimer.current = window.setTimeout(() => {
      setMessage(
        kind === 'folder'
          ? 'Still waiting. If this is iPad/iPhone Safari, use “choose files” below instead of folder upload.'
          : 'Still waiting for file selection. If nothing opened, try a different browser or reload the page.'
      );
    }, 8000);
  }

  function clearSelectionWait() {
    if (selectionTimer.current != null) {
      window.clearTimeout(selectionTimer.current);
      selectionTimer.current = null;
    }
  }

  async function upload(selectedFiles: File[]) {
    if (selectedFiles.length === 0) {
      setMessage('No files were selected. If your browser blocks folder upload, try Chrome or Edge.');
      return;
    }

    setBusy(true);
    setMessage(`Selected ${selectedFiles.length} file${selectedFiles.length === 1 ? '' : 's'}. Filtering readable files...`);
    await waitForPaint();

    const filtered = getReadableFolderFiles(selectedFiles);
    const files = filtered.accepted;
    if (files.length === 0) {
      setBusy(false);
      const examples = selectedFiles
        .slice(0, 4)
        .map((file) => `${file.name || '(unnamed)'}${file.type ? ` · ${file.type}` : ''}`)
        .join('; ');
      setMessage(
        `Selected ${filtered.total} file${filtered.total === 1 ? '' : 's'}, but none looked readable to this browser. ` +
          (examples ? `Examples: ${examples}` : 'No file names were reported.')
      );
      return;
    }

    const totalBytes = files.reduce((sum, item) => sum + item.size, 0);
    if (totalBytes > WEB_UPLOAD_MAX_MB * 1024 * 1024) {
      setBusy(false);
      setMessage(`Folder is too large for this demo server. Limit: ${WEB_UPLOAD_MAX_MB} MB of readable files.`);
      return;
    }

    const workspaceName = getFolderName(files);
    const pdfBit = filtered.acceptedPdfs > 0 ? `, including ${filtered.acceptedPdfs} PDF${filtered.acceptedPdfs === 1 ? '' : 's'}` : '';
    setMessage(
      `Preparing ${files.length} readable file${files.length === 1 ? '' : 's'}${pdfBit} (${formatBytes(totalBytes)}). ` +
        `${filtered.skipped} skipped.`
    );
    try {
      const sessionRes = await fetch('/api/web-upload/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspaceName,
          files: files.map((file) => ({ relativePath: file.relativePath, size: file.size })),
        }),
      });
      const session = (await sessionRes.json()) as UploadSessionResponse;
      if (!sessionRes.ok) throw new Error(session.error || 'Could not create upload session.');

      setMessage(`Uploading ${session.files.length} file${session.files.length === 1 ? '' : 's'}...`);
      await uploadSignedFiles({
        bucket: session.bucket || WEB_UPLOAD_BUCKET,
        selectedFiles: files,
        signedFiles: session.files,
        onProgress: (done, total) => setMessage(`Uploading files... ${done}/${total}`),
      });

      setMessage('Building temporary workspace...');
      const processRes = await fetch('/api/web-upload/process', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          uploadId: session.uploadId,
          bucket: session.bucket,
          workspaceName: session.workspaceName,
          files: session.files.map(({ relativePath, objectPath, size }) => ({ relativePath, objectPath, size })),
        }),
      });
      const processed = (await processRes.json()) as ProcessResponse;
      if (!processRes.ok || !processed.workspace) {
        throw new Error(processed.error || 'Could not process uploaded workspace.');
      }

      setMessage('Workspace ready.');
      onOpenWorkspace(processed.workspace.id);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setBusy(false);
    }
  }

  const folderInputProps: React.InputHTMLAttributes<HTMLInputElement> & {
    webkitdirectory?: string;
    directory?: string;
  } = {
    type: 'file',
    multiple: true,
    webkitdirectory: '',
    directory: '',
    disabled: busy,
    onClick: () => startSelectionWait('folder'),
    onChange: (event) => {
      clearSelectionWait();
      const selectedFiles = Array.from(event.currentTarget.files ?? []);
      event.target.value = '';
      void upload(selectedFiles);
    },
    style: { display: 'none' },
  };

  return (
    <div className="metro-surface" style={{ padding: 14, marginTop: 16 }}>
      <div style={{ fontSize: '0.62rem', color: 'var(--accent)', letterSpacing: '0.18em', textTransform: 'uppercase', fontWeight: 700 }}>
        hosted browser upload
      </div>
      <p style={{ margin: '8px 0 12px', color: 'var(--text-dim)', fontSize: 12, lineHeight: 1.45 }}>
        Choose a project folder. Bird Brain uploads readable notes, docs, and source files while
        skipping media, binaries, dependencies, and build folders.
      </p>
      <label style={{ ...uploadButtonStyle(busy), display: 'inline-block' }}>
        {busy ? 'working...' : `choose folder (max ${WEB_UPLOAD_MAX_MB} MB)`}
        <input {...folderInputProps} />
      </label>
      {message && (
        <div
          style={{
            marginTop: 10,
            color: message.toLowerCase().includes('fail') || message.toLowerCase().includes('error') ? '#e74c9b' : 'var(--text)',
            fontSize: 12,
            lineHeight: 1.45,
          }}
        >
          {message}
        </div>
      )}
    </div>
  );
}

function getReadableFolderFiles(files: File[]): FilteredUploadFiles {
  const hasFolderPaths = files.some((file) => Boolean(file.webkitRelativePath));
  const seen = new Map<string, number>();
  const accepted = files
    .map((file) => {
      const browserRelativePath = file.webkitRelativePath || `Selected files/${file.name}`;
      const relativePath = safeUploadRelativePath(
        safeStorageRelativePath(browserRelativePath, !hasFolderPaths, seen, file.type, file.size)
      );
      if (!relativePath || !browserUploadPathLooksReadable(relativePath)) return null;
      return { file, relativePath, size: file.size };
    })
    .filter((file): file is SelectedUploadFile => Boolean(file));

  return {
    accepted,
    total: files.length,
    skipped: files.length - accepted.length,
    acceptedPdfs: accepted.filter((file) => file.relativePath.toLowerCase().endsWith('.pdf')).length,
  };
}

function getFolderName(files: SelectedUploadFile[]) {
  const firstPath = files[0]?.relativePath ?? '';
  const root = firstPath.split('/').filter(Boolean)[0];
  return root === 'Selected files' ? 'Uploaded files' : root || 'Uploaded folder';
}

function safeStorageRelativePath(
  input: string,
  flatFileSelection: boolean,
  seen: Map<string, number>,
  mimeType: string,
  size: number
) {
  const rawParts = input.replace(/\\/g, '/').split('/').filter(Boolean);
  const parts = (flatFileSelection ? ['Selected files', rawParts[rawParts.length - 1] || 'file'] : rawParts)
    .map(safeStoragePart)
    .filter(Boolean);
  const normalized = appendExtensionFromMime(parts.join('/'), mimeType, size);
  const deduped = dedupeLastPathPart(normalized, seen);
  return deduped;
}

function appendExtensionFromMime(relativePath: string, mimeType: string, size: number) {
  const filename = relativePath.split('/').pop() || '';
  if (/\.[a-z0-9]+$/i.test(filename)) {
    return shouldAcceptUploadPath(relativePath) ? relativePath : `${relativePath}.txt`;
  }
  const ext = extensionForMimeType(mimeType) || (size > 0 ? '.txt' : '');
  return ext ? `${relativePath}${ext}` : relativePath;
}

function browserUploadPathLooksReadable(relativePath: string) {
  if (shouldAcceptUploadPath(relativePath)) return true;
  return /\.txt$/i.test(relativePath) && safeUploadRelativePath(relativePath);
}

function extensionForMimeType(mimeType: string) {
  const clean = mimeType.toLowerCase().trim();
  if (clean === 'application/pdf') return '.pdf';
  if (clean === 'application/json') return '.json';
  if (clean === 'application/xml') return '.xml';
  if (clean === 'text/plain') return '.txt';
  if (clean === 'text/markdown') return '.md';
  if (clean === 'text/html') return '.html';
  if (clean.startsWith('text/')) return '.txt';
  if (clean === 'image/svg+xml') return '.svg';
  return '';
}

function safeStoragePart(part: string) {
  return part
    .normalize('NFKD')
    .replace(/[^\w .()&'-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^\.+|\.+$/g, '')
    .trim()
    .slice(0, 120) || 'file';
}

function dedupeLastPathPart(relativePath: string, seen: Map<string, number>) {
  const count = seen.get(relativePath) ?? 0;
  seen.set(relativePath, count + 1);
  if (count === 0) return relativePath;
  const parts = relativePath.split('/');
  const filename = parts.pop() || 'file';
  const dot = filename.lastIndexOf('.');
  const nextName =
    dot > 0
      ? `${filename.slice(0, dot)}-${count + 1}${filename.slice(dot)}`
      : `${filename}-${count + 1}`;
  return [...parts, nextName].join('/');
}

async function uploadSignedFiles({
  bucket,
  selectedFiles,
  signedFiles,
  onProgress,
}: {
  bucket: string;
  selectedFiles: SelectedUploadFile[];
  signedFiles: UploadSessionResponse['files'];
  onProgress: (done: number, total: number) => void;
}) {
  const supabase = getBrowserSupabase();
  const byPath = new Map(selectedFiles.map((item) => [item.relativePath, item.file]));
  let nextIndex = 0;
  let completed = 0;
  const workerCount = Math.min(5, signedFiles.length);

  async function worker() {
    while (nextIndex < signedFiles.length) {
      const signedFile = signedFiles[nextIndex++];
      const file = byPath.get(signedFile.relativePath);
      if (!file) throw new Error(`Missing selected file: ${signedFile.relativePath}`);
      const { error: uploadError } = await supabase.storage
        .from(bucket)
        .uploadToSignedUrl(signedFile.objectPath, signedFile.token, file);
      if (uploadError) throw uploadError;
      completed++;
      onProgress(completed, signedFiles.length);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
}

function waitForPaint() {
  return new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function uploadButtonStyle(disabled: boolean): React.CSSProperties {
  return {
    background: 'transparent',
    color: 'var(--text)',
    border: '1px solid var(--border)',
    padding: '10px 14px',
    cursor: disabled ? 'wait' : 'pointer',
    fontSize: '0.68rem',
    letterSpacing: '0.12em',
    textTransform: 'uppercase',
    fontWeight: 700,
    opacity: disabled ? 0.7 : 1,
  };
}
