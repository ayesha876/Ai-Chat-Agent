/**
 * LLM adapter contract. A provider only turns (system prompt + chat history)
 * into raw model text. Parsing and validating the JSON reply is provider-agnostic
 * and lives in core/agentOutput.ts, so every provider gets the same checks.
 * Providers: mock, Gemini ("free") and Claude. Same prompt file for all.
 */
export type ChatSender = 'customer' | 'ai' | 'owner';

export interface ChatTurn {
  sender: ChatSender;
  text: string;
  at: Date;
}

export interface LLMUsage {
  inputTokens: number;
  outputTokens: number;
  /** Prompt tokens read from the cache (included in inputTokens). */
  cachedTokens: number;
  /** Prompt tokens written to the cache (included in inputTokens). Claude only. */
  cacheWriteTokens?: number;
  thinkingTokens: number;
  model: string;
  /** API calls behind these numbers, when a tool was used (the tokens are their sum). */
  calls?: number;
}

/** Tokens of two calls together. */
export function addUsage(a: LLMUsage, b: LLMUsage): LLMUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cachedTokens: a.cachedTokens + b.cachedTokens,
    cacheWriteTokens: (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0),
    thinkingTokens: a.thinkingTokens + b.thinkingTokens,
    model: b.model,
    calls: (a.calls ?? 1) + (b.calls ?? 1),
  };
}

/** A function the model may call while it writes its answer. */
export interface LlmTool {
  definition: {
    name: string;
    description: string;
    strict: true;
    input_schema: { type: 'object'; [key: string]: unknown };
  };
  /** Must not throw: every input gets an answer the model can read. */
  run(input: unknown): string;
}

export interface CompletionInput {
  systemPrompt: string;
  /** Oldest first. Customer turns are "user"; AI and owner turns are the business side. */
  history: ChatTurn[];
  tool?: LlmTool;
  /** What is known about this chat beyond `history` (order, quotes, summary). Data, not instructions. */
  notes?: string;
  /** Why the previous draft of this reply was refused. Written by our own code only. */
  correction?: string;
}

export interface Completion {
  /** Raw model output, expected to be a JSON object as text. */
  text: string;
  usage: LLMUsage;
}

export interface LLMProvider {
  complete(input: CompletionInput): Promise<Completion>;
}
