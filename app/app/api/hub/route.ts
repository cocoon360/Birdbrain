import { NextResponse } from 'next/server';
import {
  getCorpusStats,
  getEntities,
  getProjectMeta,
  getEmergedEntities,
  getOntologyConceptRows,
  getStarterLensConcepts,
  getStartupStatus,
} from '@/lib/db/queries';
import { withWorkspaceRoute } from '@/lib/workspaces/route';

export async function GET(req: Request) {
  return withWorkspaceRoute(req, async (ctx) => {
    const startup = getStartupStatus();
    const localConcepts = getEntities(undefined, 500);
    const ontologyConcepts = startup.ready ? getOntologyConceptRows(undefined, 500) : [];
    const useGroundedTopConcepts = process.env.VERCEL === '1' && ctx.id !== 'demo_mode';
    return NextResponse.json({
      workspace: { id: ctx.id, name: ctx.name, folder_path: ctx.folder_path },
      startup: {
        ready: startup.ready,
        stale: startup.stale,
        missing: startup.missing,
        failed: startup.failed,
        summary_text: startup.latest_run?.summary_text ?? null,
      },
      meta: getProjectMeta(),
      stats: getCorpusStats(),
      concepts: startup.ready
        ? useGroundedTopConcepts
          ? ontologyConcepts.slice(0, 9)
          : getStarterLensConcepts(9)
        : localConcepts.slice(0, 9),
      all_concepts: startup.ready ? ontologyConcepts : localConcepts,
      emerged: startup.ready ? getEmergedEntities(8) : [],
    });
  });
}
