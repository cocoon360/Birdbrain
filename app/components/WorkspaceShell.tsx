'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Panorama, type PanoramaPanel } from '@/components/Panorama';
import { DossierProvider } from '@/components/DossierContext';
import { ConceptDossier } from '@/components/ConceptDossier';
import { DocDrawer } from '@/components/DocDrawer';
import { HubPanel } from '@/components/panels/HubPanel';
import { WorkbenchPanel } from '@/components/panels/WorkbenchPanel';
import { TimelinePanel } from '@/components/panels/TimelinePanel';
import { JournalPanel } from '@/components/panels/JournalPanel';
import { StartupShell } from '@/components/StartupShell';
import { WorkspaceProvider, type WorkspaceShape } from '@/components/WorkspaceProvider';

const AUTO_BUILD_WORKSPACE_KEY = 'birdbrain:auto-build-workspace';

export function WorkspaceShell({ workspace }: { workspace: WorkspaceShape }) {
  const router = useRouter();
  const [entered, setEntered] = useState(false);
  const [autoRepairStartup, setAutoRepairStartup] = useState(false);

  useEffect(() => {
    setEntered(false);
    setAutoRepairStartup(false);
    try {
      if (sessionStorage.getItem(AUTO_BUILD_WORKSPACE_KEY) === workspace.id) {
        sessionStorage.removeItem(AUTO_BUILD_WORKSPACE_KEY);
        setAutoRepairStartup(true);
      }
    } catch {
      // Session storage is best-effort; manual build remains available.
    }
  }, [workspace.id]);

  const panels = useMemo<PanoramaPanel[]>(
    () => [
      {
        id: 'hub',
        label: 'hub',
        content: (
          <HubPanel
            onProjectMapUnavailable={() => {
              setAutoRepairStartup(true);
              setEntered(false);
            }}
          />
        ),
      },
      { id: 'workbench', label: 'workbench', content: <WorkbenchPanel /> },
      { id: 'journal', label: 'journal', content: <JournalPanel /> },
      { id: 'timeline', label: 'timeline', content: <TimelinePanel /> },
    ],
    []
  );

  return (
    <WorkspaceProvider workspace={workspace}>
      <DossierProvider key={workspace.id}>
        {entered ? (
          <>
            <Panorama
              panels={panels}
              workspaceName={workspace.name}
              onSwitchWorkspace={() => router.push('/')}
            />
            <ConceptDossier />
            <DocDrawer />
          </>
        ) : (
          <StartupShell
            autoBegin={autoRepairStartup}
            onEnter={() => {
              setAutoRepairStartup(false);
              setEntered(true);
            }}
            workspaceName={workspace.name}
            onSwitchWorkspace={() => router.push('/')}
          />
        )}
      </DossierProvider>
    </WorkspaceProvider>
  );
}
