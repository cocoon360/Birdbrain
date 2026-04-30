import os from 'os';
import path from 'path';

export function webUploadRoot() {
  return path.resolve(process.env.BIRDBRAIN_WEB_UPLOAD_DIR || path.join(os.tmpdir(), 'birdbrain-web-uploads'));
}

export function isWebUploadFolder(folderPath: string) {
  const root = webUploadRoot();
  const candidate = path.resolve(folderPath);
  return candidate === root || candidate.startsWith(root + path.sep);
}
