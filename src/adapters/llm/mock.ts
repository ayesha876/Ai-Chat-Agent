/** Mock LLM: always returns the same fixed, valid JSON reply. Used in fast tests (no API calls). */
import type { Completion, LLMProvider } from './types.js';

export const FIXED_TEST_REPLY = 'Test reply: aap ka message mil gaya.';

export class MockLLMProvider implements LLMProvider {
  async complete(): Promise<Completion> {
    return {
      text: JSON.stringify({ reply: FIXED_TEST_REPLY, action: 'reply', handoff_reason: '', order: null }),
      usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, thinkingTokens: 0, model: 'mock' },
    };
  }
}
