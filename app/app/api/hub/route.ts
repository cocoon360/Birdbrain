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
import { GENERIC_ONTOLOGY_NOISE_SLUGS } from '@/lib/ontology/noise';
import { statusNeedsRequiredAiRebuild } from '@/lib/ontology/startup';
import { withWorkspaceRoute } from '@/lib/workspaces/route';

export async function GET(req: Request) {
  return withWorkspaceRoute(req, async (ctx) => {
    const startup = getStartupStatus();
    const requiresAiRebuild = statusNeedsRequiredAiRebuild(startup);
    const localConcepts = getEntities(undefined, 500).filter(
      (concept) => !GENERIC_ONTOLOGY_NOISE_SLUGS.has(concept.slug)
    );
    const ontologyConcepts = startup.ready && !requiresAiRebuild ? getOntologyConceptRows(undefined, 500) : [];
    const ontologyReady = ontologyConcepts.length > 0;
    const allowLocalConcepts = !(process.env.VERCEL === '1' && ctx.source_kind === 'web-upload');
    const concepts = ontologyReady ? ontologyConcepts : allowLocalConcepts ? localConcepts : [];
    const useGroundedTopConcepts = process.env.VERCEL === '1' && ctx.id !== 'demo_mode';
    const starterConcepts = ontologyReady
      ? useGroundedTopConcepts
        ? ontologyConcepts.slice(0, 9)
        : getStarterLensConcepts(9)
      : concepts.slice(0, 9);
    return NextResponse.json({
      workspace: { id: ctx.id, name: ctx.name, folder_path: ctx.folder_path },
      startup: {
        ready: startup.ready && !requiresAiRebuild,
        stale: startup.stale || requiresAiRebuild,
        missing: startup.missing,
        failed: startup.failed,
        summary_text: startup.latest_run?.summary_text ?? null,
      },
      concept_surface: {
        ready: concepts.length > 0,
        source: ontologyReady ? 'ontology' : allowLocalConcepts ? 'local' : 'none',
        ontology_ready: ontologyReady,
        fallback_ready: allowLocalConcepts && localConcepts.length > 0,
      },
      meta: getProjectMeta(),
      stats: getCorpusStats(),
      concepts: starterConcepts,
      all_concepts: concepts,
      emerged: ontologyReady ? getEmergedEntities(8) : [],
    });
  });
}
