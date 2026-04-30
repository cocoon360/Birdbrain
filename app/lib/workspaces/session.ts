import crypto from 'crypto';
import type { NextRequest, NextResponse } from 'next/server';

export const WORKSPACE_SESSION_COOKIE = 'bb_session';

const SESSION_TTL_SECONDS = Number(process.env.BIRDBRAIN_SESSION_TTL_SECONDS || 60 * 60 * 24 * 30);

function isSessionId(value: string | undefined | null): value is string {
  return Boolean(value && /^[a-f0-9]{32,64}$/i.test(value));
}

export function readWorkspaceSessionId(req: Request): string | null {
  const cookie = req.headers
    .get('cookie')
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${WORKSPACE_SESSION_COOKIE}=`));
  const value = cookie ? decodeURIComponent(cookie.split('=').slice(1).join('=')) : null;
  return isSessionId(value) ? value : null;
}

export function ensureWorkspaceSessionId(req: NextRequest): { sessionId: string; isNew: boolean } {
  const existing = req.cookies.get(WORKSPACE_SESSION_COOKIE)?.value;
  if (isSessionId(existing)) return { sessionId: existing, isNew: false };
  return { sessionId: crypto.randomBytes(24).toString('hex'), isNew: true };
}

export function setWorkspaceSessionCookie(res: NextResponse, sessionId: string) {
  res.cookies.set(WORKSPACE_SESSION_COOKIE, sessionId, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.VERCEL === '1' || process.env.BIRDBRAIN_SECURE_COOKIES === '1',
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  });
}
