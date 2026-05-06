import type { Engine, EngineConfig, EngineTestResult, GenerateOptions } from './types';
import { EngineError } from './types';
import { resolveSecret } from './secrets';

// Minimal OpenAI Chat Completions adapter. We intentionally keep the HTTP
// surface narrow (one endpoint, one response shape) so this stays easy to
// reason about and swap out. The OpenAI SDK is not required.

const DEFAULT_MODEL = 'gpt-5.5';
const DEFAULT_ENDPOINT = 'https://api.openai.com/v1/chat/completions';
const DEFAULT_ENV = 'OPENAI_API_KEY';
const REASONING_EFFORTS = new Set(['minimal', 'low', 'medium', 'high']);

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: string | null } }>;
  error?: { message?: string };
}

const TRANSIENT_STATUS_CODES = new Set([408, 409, 429, 500, 502, 503, 504]);

export class OpenAIEngine implements Engine {
  readonly provider = 'openai' as const;
  readonly defaultModel: string;
  private readonly endpoint: string;
  private readonly apiKeyEnv: string;

  constructor(config: EngineConfig) {
    this.defaultModel = config.model || DEFAULT_MODEL;
    this.endpoint = config.endpoint || DEFAULT_ENDPOINT;
    this.apiKeyEnv = config.apiKeyEnvVar || DEFAULT_ENV;
  }

  async generate(options: GenerateOptions): Promise<string> {
    const key = await resolveSecret(this.apiKeyEnv);
    if (!key) {
      throw new EngineError(
        this.provider,
        'not-authenticated',
        `OpenAI API key missing. Set ${this.apiKeyEnv} or store it in the desktop keychain.`
      );
    }
    const model = options.model || this.defaultModel;
    const timeout = options.timeoutMs ?? 120_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    const requestBody: Record<string, unknown> = {
      model,
      messages: [{ role: 'user', content: options.prompt }],
    };
    if (/^gpt-5/i.test(model)) {
      requestBody.reasoning_effort = hostedReasoningEffort();
    } else {
      requestBody.temperature = 0.2;
    }

    let res: Response | null = null;
    let text = '';
    let lastError: unknown = null;
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          res = await fetch(this.endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${key}`,
            },
            body: JSON.stringify(requestBody),
            signal: controller.signal,
          });
          text = await res.text();
          if (res.ok || !TRANSIENT_STATUS_CODES.has(res.status) || attempt === 2) break;
        } catch (err) {
          lastError = err;
          if ((err as Error).name === 'AbortError' || attempt === 2) throw err;
        }
        await delay(600 * (attempt + 1));
      }
    } catch (err) {
      clearTimeout(timer);
      if ((err as Error).name === 'AbortError') {
        throw new EngineError(this.provider, 'timeout', `OpenAI request timed out after ${timeout}ms`);
      }
      throw new EngineError(
        this.provider,
        'network',
        `OpenAI request failed: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      clearTimeout(timer);
    }
    if (!res) {
      throw new EngineError(
        this.provider,
        'network',
        `OpenAI request failed: ${lastError instanceof Error ? lastError.message : 'No response'}`
      );
    }

    let body: ChatCompletionResponse | null = null;
    try {
      body = JSON.parse(text) as ChatCompletionResponse;
    } catch {
      // non-JSON response — treated below
    }

    if (!res.ok) {
      const msg = body?.error?.message || `HTTP ${res.status}`;
      const code = res.status === 401 ? 'not-authenticated' : 'nonzero-exit';
      throw new EngineError(this.provider, code, `OpenAI API error: ${msg}`, text.slice(0, 500));
    }

    const content = body?.choices?.[0]?.message?.content?.trim();
    if (!content) {
      throw new EngineError(this.provider, 'empty-output', 'OpenAI returned empty content', text.slice(0, 500));
    }
    return content;
  }

  async test(): Promise<EngineTestResult> {
    try {
      const text = await this.generate({
        prompt: 'Reply with only the word "ok".',
        timeoutMs: 30_000,
      });
      const ok = /\bok\b/i.test(text.trim());
      return {
        ok,
        message: ok
          ? `OpenAI responded with ${this.defaultModel}.`
          : `OpenAI responded but the answer was unexpected: ${text.slice(0, 80)}`,
        model: this.defaultModel,
      };
    } catch (err) {
      if (err instanceof EngineError) {
        return { ok: false, message: err.message, model: this.defaultModel };
      }
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
        model: this.defaultModel,
      };
    }
  }
}

function hostedReasoningEffort() {
  const configured = (
    process.env.BIRDBRAIN_HOSTED_ENGINE_REASONING_EFFORT ||
    process.env.BIRDBRAIN_OPENAI_REASONING_EFFORT ||
    'medium'
  ).trim().toLowerCase();
  return REASONING_EFFORTS.has(configured) ? configured : 'medium';
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
