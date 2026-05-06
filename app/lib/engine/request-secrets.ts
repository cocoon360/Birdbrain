import { AsyncLocalStorage } from 'async_hooks';
import { NextResponse } from 'next/server';

const requestSecrets = new AsyncLocalStorage<{ cookieHeader: string }>();

const HOSTED_SECRET_COOKIE_PREFIX = 'bb_secret_';
const HOSTED_SECRET_TTL_SECONDS = 60 * 60 * 24;

function secretCookieName(envVarName: string) {
  return `${HOSTED_SECRET_COOKIE_PREFIX}${envVarName.replace(/[^A-Z0-9_]/gi, '_')}`;
}

function readCookieValue(cookieHeader: string, name: string): string | null {
  const prefix = `${name}=`;
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(prefix)) continue;
    try {
      return decodeURIComponent(trimmed.slice(prefix.length));
    } catch {
      return null;
    }
  }
  return null;
}

export function readRequestSecret(envVarName: string): string | null {
  const store = requestSecrets.getStore();
  if (!store) return null;
  const value = readCookieValue(store.cookieHeader, secretCookieName(envVarName));
  return value && value.trim().length > 0 ? value.trim() : null;
}

export function runWithSecretRequest<T>(req: Request, fn: () => Promise<T> | T): Promise<T> | T {
  return requestSecrets.run({ cookieHeader: req.headers.get('cookie') || '' }, fn);
}

export function setHostedSecretCookie(res: NextResponse, envVarName: string, value: string | null) {
  const trimmed = value?.trim() || '';
  res.cookies.set({
    name: secretCookieName(envVarName),
    value: trimmed ? encodeURIComponent(trimmed) : '',
    httpOnly: true,
    secure: process.env.VERCEL === '1' || process.env.BIRDBRAIN_SECURE_COOKIES === '1',
    sameSite: 'lax',
    path: '/',
    maxAge: trimmed ? HOSTED_SECRET_TTL_SECONDS : 0,
  });
}
