import type { WorkspaceRecord } from '@/lib/workspaces/registry';
import { getServerSupabase } from '@/lib/supabase/server';

interface StorageListItem {
  id?: string | null;
  name: string;
}

export async function removeSupabaseUploadPrefix(bucket: string, prefix: string) {
  const supabase = getServerSupabase();
  const normalized = prefix.replace(/^\/+|\/+$/g, '');
  if (!normalized) return;

  const paths = await listStoragePaths(bucket, normalized);
  if (paths.length === 0) return;
  await supabase.storage.from(bucket).remove(paths);
}

async function listStoragePaths(bucket: string, prefix: string): Promise<string[]> {
  const supabase = getServerSupabase();
  const { data, error } = await supabase.storage.from(bucket).list(prefix, {
    limit: 1000,
    offset: 0,
  });
  if (error || !data?.length) return [];

  const items = data as StorageListItem[];
  const nested = await Promise.all(
    items.map(async (item) => {
      const itemPath = `${prefix}/${item.name}`;
      if (item.id) return [itemPath];
      return listStoragePaths(bucket, itemPath);
    })
  );
  return nested.flat();
}

export async function cleanupSupabaseUploadsForWorkspaces(workspaces: WorkspaceRecord[]) {
  await Promise.all(
    workspaces.map(async (workspace) => {
      if (workspace.storage_bucket && workspace.storage_prefix) {
        await removeSupabaseUploadPrefix(workspace.storage_bucket, workspace.storage_prefix).catch(() => {
          // best-effort cleanup only
        });
      }
      if (workspace.storage_bucket && workspace.db_storage_path) {
        const supabase = getServerSupabase();
        await supabase.storage.from(workspace.storage_bucket).remove([workspace.db_storage_path]).catch(() => {
          // best-effort cleanup only
        });
      }
    })
  );
}
