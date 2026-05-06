import fs from 'fs';
import os from 'os';
import path from 'path';
import { getCurrentWorkspace } from '../workspaces/context';
import { readRequestSecret } from './request-secrets';

// Secret resolution order for API keys (OpenAI, Anthropic, etc.):
//   1. Registered resolver — used by the Tauri wrapper to proxy to the
//      OS keychain via IPC. Registered at boot from the desktop host.
//   2. Process env vars — covers `npm run dev`, CI, and any sidecar
//      started with the env already set.
//   3. Local fallback file at repo data/secrets.json — convenience for
//      editing shell profiles. In hosted web, pasted keys are scoped to
//      the anonymous workspace owner session so one tester's key cannot
//      become the shared default for everyone else.
//
// All values are trimmed. Empty strings are treated as "not set".

export type SecretResolver = (envVarName: string) => Promise<string | null> | string | null;

let registered: SecretResolver | null = null;

export function registerSecretResolver(resolver: SecretResolver | null) {
  registered = resolver;
}

const LOCAL_SECRETS_DIR = process.env.BIRDBRAIN_DATA_DIR
  ? path.resolve(process.env.BIRDBRAIN_DATA_DIR)
  : path.resolve(process.cwd(), path.basename(process.cwd()) === 'app' ? '..' : '.', 'data');
const LOCAL_SECRETS_PATH = path.join(LOCAL_SECRETS_DIR, 'secrets.json');
const LEGACY_LOCAL_SECRETS_PATH = path.join(os.homedir(), '.birdbrain', 'secrets.json');
const SESSION_SECRETS_DIR = path.join(LOCAL_SECRETS_DIR, 'session-secrets');

interface LocalSecretFile {
  [envVarName: string]: string;
}

function readLocalSecrets(): LocalSecretFile {
  try {
    if (!fs.existsSync(LOCAL_SECRETS_PATH) && fs.existsSync(LEGACY_LOCAL_SECRETS_PATH)) {
      fs.mkdirSync(LOCAL_SECRETS_DIR, { recursive: true });
      fs.copyFileSync(LEGACY_LOCAL_SECRETS_PATH, LOCAL_SECRETS_PATH);
      try {
        fs.chmodSync(LOCAL_SECRETS_PATH, 0o600);
      } catch {
        // chmod is best-effort on platforms that ignore it
      }
    }
    if (!fs.existsSync(LOCAL_SECRETS_PATH)) return {};
    const text = fs.readFileSync(LOCAL_SECRETS_PATH, 'utf8');
    const parsed = JSON.parse(text) as LocalSecretFile;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

function writeLocalSecrets(next: LocalSecretFile) {
  fs.mkdirSync(LOCAL_SECRETS_DIR, { recursive: true });
  fs.writeFileSync(LOCAL_SECRETS_PATH, JSON.stringify(next, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(LOCAL_SECRETS_PATH, 0o600);
  } catch {
    // chmod is best-effort on platforms that ignore it
  }
}

function safeSessionId(sessionId: string | null | undefined): string | null {
  return sessionId && /^[a-f0-9]{32,64}$/i.test(sessionId) ? sessionId : null;
}

function sessionSecretPath(sessionId: string) {
  return path.join(SESSION_SECRETS_DIR, `${sessionId}.json`);
}

function readSessionSecrets(sessionId: string | null | undefined): LocalSecretFile {
  const safe = safeSessionId(sessionId);
  if (!safe) return {};
  try {
    const filePath = sessionSecretPath(safe);
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as LocalSecretFile;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

function writeSessionSecrets(sessionId: string, next: LocalSecretFile) {
  fs.mkdirSync(SESSION_SECRETS_DIR, { recursive: true });
  fs.writeFileSync(sessionSecretPath(sessionId), JSON.stringify(next, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(sessionSecretPath(sessionId), 0o600);
  } catch {
    // chmod is best-effort on platforms that ignore it
  }
}

function currentOwnerSessionId() {
  return getCurrentWorkspace()?.owner_session_id ?? null;
}

export async function resolveSecret(envVarName: string): Promise<string | null> {
  if (!envVarName) return null;

  if (registered) {
    try {
      const external = await registered(envVarName);
      if (external && external.trim().length > 0) return external.trim();
    } catch {
      // fall through to env + local
    }
  }

  const fromEnv = process.env[envVarName];
  if (fromEnv && fromEnv.trim().length > 0) return fromEnv.trim();

  const fromRequest = readRequestSecret(envVarName);
  if (fromRequest) return fromRequest;

  const session = readSessionSecrets(currentOwnerSessionId());
  const fromSession = session[envVarName];
  if (fromSession && fromSession.trim().length > 0) return fromSession.trim();

  const local = readLocalSecrets();
  const fromLocal = local[envVarName];
  if (fromLocal && fromLocal.trim().length > 0) return fromLocal.trim();

  return null;
}

export function setSessionSecret(sessionId: string, envVarName: string, value: string | null) {
  const safe = safeSessionId(sessionId);
  if (!safe) throw new Error('Invalid session id');
  const current = readSessionSecrets(safe);
  if (value && value.trim().length > 0) {
    current[envVarName] = value.trim();
  } else {
    delete current[envVarName];
  }
  writeSessionSecrets(safe, current);
}

export function setLocalSecret(envVarName: string, value: string | null) {
  const current = readLocalSecrets();
  if (value && value.trim().length > 0) {
    current[envVarName] = value.trim();
  } else {
    delete current[envVarName];
  }
  writeLocalSecrets(current);
}

export function listLocalSecretKeys(): string[] {
  return Object.keys(readLocalSecrets());
}

export function hasSecretSource(envVarName: string): {
  env: boolean;
  session: boolean;
  local: boolean;
  registered: boolean;
} {
  return {
    env: Boolean(process.env[envVarName] && process.env[envVarName]!.trim().length > 0),
    session: Boolean(readRequestSecret(envVarName) || readSessionSecrets(currentOwnerSessionId())[envVarName]),
    local: Boolean(readLocalSecrets()[envVarName]),
    registered: Boolean(registered),
  };
}
