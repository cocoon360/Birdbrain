import { NextRequest, NextResponse } from 'next/server';
import {
  claimPendingQueue,
  claimPendingQueueForSlug,
  markQueueDone,
  markQueuePending,
  getEntityBySlug,
  getQueueStats,
  getStartupStatus,
  getProjectMeta,
} from '@/lib/db/queries';
import { synthesizeForSlug } from '@/lib/ai/synthesize';
import { withWorkspaceRoute } from '@/lib/workspaces/route';
import { isLocalDemoEngineActive } from '@/lib/engine';

export const maxDuration = 180;

export async function POST(req: NextRequest) {
  return withWorkspaceRoute(req, async () => {
    if (!getStartupStatus().ready && !isLocalDemoEngineActive(getProjectMeta())) {
      return NextResponse.json(
        { processed: 0, claimed: 0, queue: getQueueStats('queued'), blocked: true },
        { status: 409 }
      );
    }
    const search = req.nextUrl.searchParams;
    const limit = Math.max(1, Math.min(3, Number(search.get('limit') ?? '1')));
    const profile = search.get('mode') === 'live' ? 'live' : 'queued';
    const slug = search.get('slug')?.trim();
    const fromSlug = search.get('from');
    const rootSlug = search.get('root');
    const claimed = slug ? claimPendingQueueForSlug(slug, profile) : claimPendingQueue(limit, profile);

    if (!claimed.length) {
      if (slug) {
        const entity = getEntityBySlug(slug);
        if (!entity) {
          return NextResponse.json(
            {
              processed: 0,
              claimed: 0,
              errors: [{ slug, message: 'Concept not found' }],
              queue: getQueueStats(profile),
            },
            { status: 404 }
          );
        }
        try {
          await synthesizeForSlug(slug, {
            profile: profile as 'live' | 'queued',
            fromSlug,
            rootSlug,
          });
          markQueueDone(entity.id, profile);
          return NextResponse.json({
            processed: 1,
            claimed: 0,
            direct: true,
            queue: getQueueStats(profile),
          });
        } catch (err) {
          markQueuePending(entity.id, profile);
          return NextResponse.json(
            {
              processed: 0,
              claimed: 0,
              errors: [
                {
                  slug,
                  message: err instanceof Error ? err.message : 'Unknown queue processing error',
                },
              ],
              queue: getQueueStats(profile),
            },
            { status: 500 }
          );
        }
      }
      return NextResponse.json({
        processed: 0,
        claimed: 0,
        queue: getQueueStats(profile),
      });
    }

    let processed = 0;
    const errors: Array<{ slug: string; message: string }> = [];

    for (const item of claimed) {
      try {
        await synthesizeForSlug(item.slug, {
          profile: item.profile as 'live' | 'queued',
          fromSlug: item.context_slug,
          rootSlug: item.root_slug,
        });
        markQueueDone(item.entity_id, item.profile);
        processed += 1;
      } catch (err) {
        markQueuePending(item.entity_id, item.profile);
        errors.push({
          slug: item.slug,
          message: err instanceof Error ? err.message : 'Unknown queue processing error',
        });
      }
    }

    return NextResponse.json({
      processed,
      claimed: claimed.length,
      errors,
      queue: getQueueStats(profile),
    });
  });
}
