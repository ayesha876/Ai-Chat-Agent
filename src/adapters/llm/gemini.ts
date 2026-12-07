/**
 * Gemini ("free" provider) via the Generative Language REST API.
 *  - The API key goes in the x-goog-api-key header, never in the URL, so it
 *    cannot leak through logged URLs or error messages.
 *  - JSON mode (responseMimeType) asks Gemini for a bare JSON object; the
 *    reply is still validated in core/agentOutput.ts.
 *  - Generating text has no side effects, so temporary errors (429/5xx,
 *    network, timeout) are retried with backoff. "High demand" 503s are common
 *    on the free tier.
 */
import { logger } from '../../logger.js';
import type { ChatTurn, Completion, CompletionInput, LLMProvider } from './types.js';

export const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';

const RETRY_HTTP = new Set([429, 500, 502, 503, 504]);
/** Generous: on Gemini 3 thinking tokens can count toward this, and a cut-off JSON is unusable. */
const MAX_OUTPUT_TOKENS = 2048;

export interface GeminiOptions {
  apiKey: string;
  model: string;
  thinkingLevel?: '' | 'low' | 'medium' | 'high';
  baseUrl?: string;
  maxAttempts?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export class GeminiError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'GeminiError';
  }
}

interface GeminiContent {
  role: 'user' | 'model';
  parts: { text: string }[];
}

interface GeminiResponse {
  candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    cachedContentTokenCount?: number;
    thoughtsTokenCount?: number;
  };
  modelVersion?: string;
  error?: { message?: string; status?: string; details?: { violations?: { quotaId?: string }[] }[] };
}

/** "daily quota" when Google says the per-day limit is used up (retrying cannot help until reset). */
function quotaKind(data: GeminiResponse): 'daily quota' | 'rate limit' | undefined {
  const ids = (data.error?.details ?? []).flatMap((d) => d.violations ?? []).map((v) => v.quotaId ?? '');
  if (ids.some((id) => /PerDay/i.test(id))) return 'daily quota';
  return ids.length ? 'rate limit' : undefined;
}

/**
 * Customer turns become "user"; AI and owner turns are both the shop speaking, so "model".
 * Consecutive turns from the same side are merged into one content block.
 * Leading shop turns are dropped (a cut 20-message window can start mid-chat), so the
 * conversation always starts with the customer, as Gemini expects.
 */
export function toGeminiContents(history: readonly ChatTurn[]): GeminiContent[] {
  const firstCustomer = history.findIndex((t) => t.sender === 'customer');
  const turns = firstCustomer === -1 ? [] : history.slice(firstCustomer);
  return turns.reduce<GeminiContent[]>((acc, turn) => {
    const role = turn.sender === 'customer' ? 'user' : 'model';
    const last = acc[acc.length - 1];
    if (last && last.role === role) {
      return [...acc.slice(0, -1), { role, parts: [...last.parts, { text: turn.text }] }];
    }
    return [...acc, { role, parts: [{ text: turn.text }] }];
  }, []);
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class GeminiProvider implements LLMProvider {
  private readonly opts: Required<Omit<GeminiOptions, 'fetchImpl' | 'sleep'>> &
    Pick<GeminiOptions, 'fetchImpl' | 'sleep'>;

  constructor(opts: GeminiOptions) {
    if (!opts.apiKey) throw new Error('GeminiProvider needs an API key (GEMINI_API_KEY)');
    this.opts = {
      thinkingLevel: 'low',
      baseUrl: GEMINI_BASE_URL,
      maxAttempts: 3,
      baseDelayMs: 1000,
      // Per call. Worst case (3 attempts x 2 tries in core/agent.ts) stays a couple of minutes, then handoff.
      timeoutMs: 20_000,
      ...opts,
    };
  }

  async complete(input: CompletionInput): Promise<Completion> {
    // Without the price calculator it could only guess prices: the chat goes to the owner instead.
    if (input.tool) throw new GeminiError('Gemini backup has no tool support', 0, false);
    const sleep = this.opts.sleep ?? defaultSleep;
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.opts.maxAttempts; attempt++) {
      try {
        return await this.callOnce(input);
      } catch (err) {
        lastError = err;
        const retryable = err instanceof GeminiError ? err.retryable : true; // network/timeout
        if (!retryable || attempt === this.opts.maxAttempts) break;
        const backoff = this.opts.baseDelayMs * 2 ** (attempt - 1);
        await sleep(backoff + Math.floor(Math.random() * this.opts.baseDelayMs));
      }
    }
    throw lastError;
  }

  private requestBody(input: CompletionInput): object {
    const generationConfig: Record<string, unknown> = {
      responseMimeType: 'application/json',
      maxOutputTokens: MAX_OUTPUT_TOKENS,
    };
    if (this.opts.thinkingLevel) generationConfig.thinkingConfig = { thinkingLevel: this.opts.thinkingLevel };
    return {
      systemInstruction: { parts: [{ text: input.systemPrompt }] },
      contents: toGeminiContents(input.history),
      generationConfig,
    };
  }

  private async callOnce(input: CompletionInput): Promise<Completion> {
    const doFetch = this.opts.fetchImpl ?? fetch;
    const url = `${this.opts.baseUrl}/v1beta/models/${this.opts.model}:generateContent`;
    const res = await doFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': this.opts.apiKey },
      body: JSON.stringify(this.requestBody(input)),
      signal: AbortSignal.timeout(this.opts.timeoutMs),
    });
    const data = (await res.json().catch(() => ({}))) as GeminiResponse;

    if (!res.ok) {
      const detail = data.error?.status ?? 'error';
      const quota = res.status === 429 ? quotaKind(data) : undefined;
      const retryable = RETRY_HTTP.has(res.status) && quota !== 'daily quota';
      throw new GeminiError(`Gemini HTTP ${res.status} ${detail}${quota ? ` (${quota})` : ''}`, res.status, retryable);
    }

    const candidate = data.candidates?.[0];
    if (candidate?.finishReason && candidate.finishReason !== 'STOP') {
      // e.g. MAX_TOKENS (cut-off JSON) or SAFETY; the text is then validated and usually rejected.
      logger.warn({ finishReason: candidate.finishReason, model: this.opts.model }, 'gemini reply did not finish normally');
    }
    const text = (candidate?.content?.parts ?? [])
      .filter((p) => !p.thought && typeof p.text === 'string')
      .map((p) => p.text)
      .join('');
    const usage = data.usageMetadata ?? {};
    return {
      // Empty text (e.g. finishReason SAFETY) is passed on; validation treats it as invalid output.
      text,
      usage: {
        inputTokens: usage.promptTokenCount ?? 0,
        outputTokens: usage.candidatesTokenCount ?? 0,
        cachedTokens: usage.cachedContentTokenCount ?? 0,
        thinkingTokens: usage.thoughtsTokenCount ?? 0,
        model: data.modelVersion ?? this.opts.model,
      },
    };
  }
}
