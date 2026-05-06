import { NextRequest, NextResponse } from 'next/server';
import { ensureOntologyReady, rebuildOntology } from '@/lib/ontology/startup';
import { getStartupStatus, setProjectMetaValue } from '@/lib/db/queries';
import { rebuildErrorBody } from '@/lib/engine/rebuild-errors';
import { withWorkspaceRoute } from '@/lib/workspaces/route';

export const maxDuration = 180;

export async function POST(req: NextRequest) {
  return withWorkspaceRoute(req, async () => {
    let body: { mode?: 'automatic-cached' | 'always-fresh' | 'manual'; force?: boolean; guidance_notes?: string } = {};
    try {
      body = (await req.json()) as typeof body;
    } catch {
      // allow empty body
    }
    const mode = body.mode ?? 'automatic-cached';
    if (typeof body.guidance_notes === 'string') {
      setProjectMetaValue('guidance_notes', body.guidance_notes.trim());
    }
    try {
      if (body.force || mode === 'manual') {
        const result = await rebuildOntology(mode, { clearGenerated: Boolean(body.force) });
        return NextResponse.json({ ok: true, rebuilt: true, result, status: getStartupStatus() });
      }
      const status = await ensureOntologyReady(mode);
      return NextResponse.json({ ok: true, rebuilt: status.ready, status });
    } catch (error) {
      const bodyJson = { ok: false as const, status: getStartupStatus(), ...rebuildErrorBody(error) };
      return NextResponse.json(bodyJson, { status: 500 });
    }
  });
}
