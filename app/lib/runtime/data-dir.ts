import os from 'os';
import path from 'path';

function repoLocalDataDir() {
  return path.resolve(process.cwd(), path.basename(process.cwd()) === 'app' ? '..' : '.', 'data');
}

export function resolveAppDataDir() {
  const explicit = process.env.BIRDBRAIN_DATA_DIR?.trim();
  if (process.env.VERCEL === '1') {
    const fallback = path.join(os.tmpdir(), 'birdbrain-data');
    if (!explicit) return fallback;
    const resolved = path.resolve(explicit);
    // Vercel functions can write to /tmp, but not the bundled /var/task tree.
    return resolved.startsWith(path.resolve(os.tmpdir())) ? resolved : fallback;
  }
  return explicit ? path.resolve(explicit) : repoLocalDataDir();
}
