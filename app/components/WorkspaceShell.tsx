'use client';

import { useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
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

const PANELS: PanoramaPanel[] = [
  { id: 'hub', label: 'hub', content: <HubPanel /> },
  { id: 'workbench', label: 'workbench', content: <WorkbenchPanel /> },
  { id: 'journal', label: 'journal', content: <JournalPanel /> },
  { id: 'timeline', label: 'timeline', content: <TimelinePanel /> },
];

export function WorkspaceShell({ workspace }: { workspace: WorkspaceShape }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const resumeRequested = searchParams.get('resume') === '1';
  const [entered, setEntered] = useState(false);

  useEffect(() => {
    setEntered(false);
  }, [workspace.id]);

  return (
    <WorkspaceProvider workspace={workspace}>
      <DossierProvider key={workspace.id}>
        {entered ? (
          <>
            <Panorama
              panels={PANELS}
              workspaceName={workspace.name}
              onSwitchWorkspace={() => router.push('/')}
            />
            <ConceptDossier />
            <DocDrawer />
          </>
        ) : (
          <StartupShell
            autoBegin={resumeRequested}
            onEnter={() => {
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
