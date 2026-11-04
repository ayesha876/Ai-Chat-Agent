/**
 * LLM adapter contract. A provider only turns (system prompt + chat history)
 * into raw model text. Parsing and validating the JSON reply is provider-agnostic
 * and lives in core/agentOutput.ts, so every provider gets the same checks.
 * Phase 2: mock + Gemini ("free"). Phase 9 adds Claude. Same prompt file for all.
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
  cachedTokens: number;
  thinkingTokens: number;
  model: string;
}

export interface CompletionInput {
  systemPrompt: string;
  /** Oldest first. Customer turns are "user"; AI and owner turns are the business side. */
  history: ChatTurn[];
}

export interface Completion {
  /** Raw model output, expected to be a JSON object as text. */
  text: string;
  usage: LLMUsage;
}

export interface LLMProvider {
  complete(input: CompletionInput): Promise<Completion>;
}
