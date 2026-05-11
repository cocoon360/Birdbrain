import { NextRequest, NextResponse } from 'next/server';
import { getEntities, getOntologyConceptRows, getStartupStatus } from '@/lib/db/queries';
import { GENERIC_ONTOLOGY_NOISE_SLUGS } from '@/lib/ontology/noise';
import { statusNeedsRequiredAiRebuild } from '@/lib/ontology/startup';
import { withWorkspaceRoute } from '@/lib/workspaces/route';

export async function GET(req: NextRequest) {
  return withWorkspaceRoute(req, async (ctx) => {
    const url = new URL(req.url);
    const type = url.searchParams.get('type') ?? undefined;
    const limit = Number(url.searchParams.get('limit') ?? 40);
    const startup = getStartupStatus();
    const requiresAiRebuild = statusNeedsRequiredAiRebuild(startup);
    const ontologyConcepts = startup.ready && !requiresAiRebuild ? getOntologyConceptRows(type || undefined, limit) : [];
    const localConcepts = getEntities(type || undefined, limit).filter(
      (concept) => !GENERIC_ONTOLOGY_NOISE_SLUGS.has(concept.slug)
    );
    const allowLocalConcepts = !(process.env.VERCEL === '1' && ctx.source_kind === 'web-upload');
    const concepts = ontologyConcepts.length > 0 ? ontologyConcepts : allowLocalConcepts ? localConcepts : [];
    return NextResponse.json({
      concepts,
      startup: requiresAiRebuild ? { ...startup, ready: false, stale: true } : startup,
      concept_surface: {
        ready: concepts.length > 0,
        source: ontologyConcepts.length > 0 ? 'ontology' : allowLocalConcepts ? 'local' : 'none',
        ontology_ready: ontologyConcepts.length > 0,
        fallback_ready: allowLocalConcepts && localConcepts.length > 0,
      },
    });
  });
}
