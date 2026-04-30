import { NextRequest, NextResponse } from 'next/server';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Local-only folder browser. This is safe because Bird Brain runs on the
// user's own machine (dev server or Tauri sidecar on 127.0.0.1). We only
// list directory entries — never file contents — so the worst a rogue
// request can do is enumerate folder names, which any local user process
// could already do. The workspace picker uses this for the in-app browse UI.

interface Entry {
  name: string;
  path: string;
  is_dir: boolean;
}

export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  if (!isLocalhost(getRequestHostname(req)) && process.env.BIRDBRAIN_ALLOW_REMOTE_FS_BROWSE !== '1') {
    return NextResponse.json(
      { error: 'Server filesystem browsing is only available from localhost.' },
      { status: 403 }
    );
  }

  const requested = url.searchParams.get('path');
  const home = os.homedir();
  const defaultRoot = process.env.BIRDBRAIN_BROWSE_ROOT || process.cwd();
  let target = requested && requested.trim() ? requested : defaultRoot;
  if (target === '~') target = home;
  else if (target.startsWith('~/')) target = path.join(home, target.slice(2));

  target = path.resolve(target);

  try {
    const stat = await fs.stat(target);
    if (!stat.isDirectory()) {
      return NextResponse.json({ error: `Not a directory: ${target}` }, { status: 400 });
    }

    const entries = await fs.readdir(target, { withFileTypes: true });
    const folders: Entry[] = entries
      .filter((entry) => {
        if (entry.name.startsWith('.')) return false;
        try {
          return entry.isDirectory();
        } catch {
          return false;
        }
      })
      .map((entry) => ({
        name: entry.name,
        path: path.join(target, entry.name),
        is_dir: true,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const parent = path.dirname(target);
    const quick: Entry[] = [];
    const pushQuick = (label: string, dir: string) => {
      if (dir && dir !== target) {
        quick.push({ name: label, path: dir, is_dir: true });
      }
    };
    pushQuick('Project', process.cwd());
    pushQuick('Demo data', path.resolve(process.cwd(), 'demo'));
    pushQuick('App data', process.env.BIRDBRAIN_DATA_DIR || path.resolve(process.cwd(), '..', 'data'));

    return NextResponse.json({
      path: target,
      parent: parent !== target ? parent : null,
      folders,
      quick,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const hint = /EPERM|operation not permitted/i.test(message)
      ? ' On macOS: System Settings → Privacy & Security → Files and Folders → turn on access for Bird Brain, or for Terminal/Cursor if you start the dev server from there. Then quit and reopen.'
      : '';
    return NextResponse.json(
      { error: `Could not read directory ${target}: ${message}${hint}` },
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
