import { WorkspacePicker } from '@/components/WorkspacePicker';
import {
  adoptLegacyWorkspace,
  ensureDemoModeWorkspace,
  listWorkspacesForSession,
} from '@/lib/workspaces/registry';
import { WORKSPACE_SESSION_COOKIE } from '@/lib/workspaces/session';
import { hydrateSessionWorkspaces } from '@/lib/workspaces/persistence';
import { cookies } from 'next/headers';

// Root route is the workspace picker. It lists known workspaces, lets the
// user add a new folder, and sends them to /w/[workspaceId] once they open
// one. We also adopt any legacy single-DB install as a workspace so users
// upgrading from pre-workspace builds don't lose their corpus.
export const dynamic = 'force-dynamic';

export default async function Home() {
  adoptLegacyWorkspace();
  ensureDemoModeWorkspace();
  const sessionId = (await cookies()).get(WORKSPACE_SESSION_COOKIE)?.value ?? null;
  await hydrateSessionWorkspaces(sessionId);
  const workspaces = listWorkspacesForSession(sessionId);
  return <WorkspacePicker initialWorkspaces={workspaces} />;
}
