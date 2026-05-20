'use client';

import { useEffect, useRef, useState } from 'react';
import { getBrowserSupabase } from '@/lib/supabase/client';
import { WEB_UPLOAD_MAX_MB, WEB_UPLOAD_MAX_FILE_MB, WEB_UPLOAD_BUCKET } from '@/lib/web-upload/config';
import { safeUploadRelativePath, shouldAcceptUploadPath } from '@/lib/web-upload/filter';

interface UploadSessionResponse {
  uploadId: string;
  bucket: string;
  workspaceName: string;
  maxBytes: number;
  maxFileBytes?: number;
  skippedOversizedFiles?: number;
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
}

const FOLDER_POPUP_MAX_MB = WEB_UPLOAD_MAX_MB;

export function WebUploadPanel({ onOpenWorkspace }: { onOpenWorkspace: (workspaceId: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const folderWaitTimerRef = useRef<number | null>(null);

  function clearFolderWaitTimer() {
    if (folderWaitTimerRef.current !== null) {
      window.clearTimeout(folderWaitTimerRef.current);
      folderWaitTimerRef.current = null;
    }
  }

  useEffect(() => () => clearFolderWaitTimer(), []);

  async function upload(selectedFiles: File[]) {
    clearFolderWaitTimer();
    if (selectedFiles.length === 0) {
      setMessage('No files were selected. If your browser blocks folder upload, try Chrome or Edge.');
      return;
    }

    setBusy(true);
    const selectedPdfCount = selectedFiles.filter((file) => /\.pdf$/i.test(file.name || file.webkitRelativePath || '')).length;
    setMessage(
      selectedPdfCount > 0
        ? `Selected ${selectedFiles.length} file${selectedFiles.length === 1 ? '' : 's'} including ${selectedPdfCount} PDF${selectedPdfCount === 1 ? '' : 's'}. Green fork will run GPT OCR on every PDF.`
        : `Selected ${selectedFiles.length} file${selectedFiles.length === 1 ? '' : 's'}. Filtering readable files...`
    );
    await waitForPaint();

    const selectedTotalBytes = selectedFiles.reduce((sum, file) => sum + file.size, 0);
    if (selectedTotalBytes > FOLDER_POPUP_MAX_MB * 1024 * 1024) {
      const warning =
        `This folder is too large for the web demo upload right now (${formatBytes(selectedTotalBytes)} selected). ` +
        `Please choose a folder under ${FOLDER_POPUP_MAX_MB} MB.`;
      setBusy(false);
      setMessage(warning);
      return;
    }

    const filtered = getReadableFolderFiles(selectedFiles);
    const oversizedFiles = selectedFiles.filter((file) => file.size > WEB_UPLOAD_MAX_FILE_MB * 1024 * 1024);
    const oversizedSet = new Set(oversizedFiles);
    const files = filtered.accepted.filter((item) => !oversizedSet.has(item.file));
    if (files.length === 0) {
      setBusy(false);
      setMessage(
        oversizedFiles.length > 0
          ? `All readable files exceeded the per-file limit (${WEB_UPLOAD_MAX_FILE_MB} MB).`
          : `Selected ${filtered.total} file${filtered.total === 1 ? '' : 's'}, but none were readable text/code files.`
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
    const acceptedPdfCount = files.filter((item) => /\.pdf$/i.test(item.relativePath)).length;
    setMessage(
      acceptedPdfCount > 0
        ? `Preparing ${files.length} readable file${files.length === 1 ? '' : 's'} (${formatBytes(totalBytes)}). GPT OCR will run on ${acceptedPdfCount} PDF${acceptedPdfCount === 1 ? '' : 's'} after upload. ${filtered.skipped + oversizedFiles.length} skipped.`
        : `Preparing ${files.length} readable file${files.length === 1 ? '' : 's'} (${formatBytes(totalBytes)}). ${filtered.skipped + oversizedFiles.length} skipped.`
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

      if (session.skippedOversizedFiles && session.skippedOversizedFiles > 0) {
        setMessage(
          `Skipping ${session.skippedOversizedFiles} oversized file${session.skippedOversizedFiles === 1 ? '' : 's'} ` +
            `(max ${Math.floor((session.maxFileBytes ?? WEB_UPLOAD_MAX_FILE_MB * 1024 * 1024) / 1024 / 1024)} MB each).`
        );
      }
      setMessage(`Uploading ${session.files.length} file${session.files.length === 1 ? '' : 's'}...`);
      await uploadSignedFiles({
        bucket: session.bucket || WEB_UPLOAD_BUCKET,
        selectedFiles: files,
        signedFiles: session.files,
        onProgress: (done, total) => setMessage(`Uploading files... ${done}/${total}`),
      });

      setMessage(acceptedPdfCount > 0 ? 'Building workspace with GPT OCR for PDFs...' : 'Building temporary workspace...');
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
    onClick: () => {
      if (!busy) {
        clearFolderWaitTimer();
        setMessage('Waiting for folder selection...');
        folderWaitTimerRef.current = window.setTimeout(() => {
          setMessage('Folder picker did not return any files yet. If nothing appears, tap choose folder again.');
          folderWaitTimerRef.current = null;
        }, 15000);
      }
    },
    onChange: (event) => {
      clearFolderWaitTimer();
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
        Choose a project folder. This green OCR fork uploads readable notes, docs, source files,
        and PDFs. Every PDF is sent through the hosted GPT OCR path; the old lightweight PDF parser
        is disabled in this build. Per-file limit: {WEB_UPLOAD_MAX_FILE_MB} MB.
      </p>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <label style={{ ...uploadButtonStyle(busy), display: 'inline-block' }}>
          {busy ? 'working...' : `choose folder (max ${WEB_UPLOAD_MAX_MB} MB)`}
          <input {...folderInputProps} />
        </label>
      </div>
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
  const accepted = files
    .map((file) => {
      const browserRelativePath = file.webkitRelativePath || file.name;
      const relativePath = safeUploadRelativePath(browserRelativePath);
      if (!relativePath || !shouldAcceptUploadPath(relativePath)) return null;
      return { file, relativePath, size: file.size };
    })
    .filter((file): file is SelectedUploadFile => Boolean(file));

  return {
    accepted,
    total: files.length,
    skipped: files.length - accepted.length,
  };
}

function getFolderName(files: SelectedUploadFile[]) {
  const firstPath = files[0]?.relativePath ?? '';
  const root = firstPath.split('/').filter(Boolean)[0];
  return root || 'Uploaded folder';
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
