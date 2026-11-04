/**
 * Turns stored messages into chat turns for the LLM.
 * Media has no text yet (voice transcription comes later), so it becomes a short
 * placeholder such as "[voice note]" or "[image] caption", which tells the AI what arrived.
 */
import type { ChatTurn } from '../adapters/llm/types.js';
import type { HistoryMessage } from '../db/repos/messages.js';

function placeholder(m: HistoryMessage): string {
  if (m.type === 'audio') return m.media?.voice ? '[voice note]' : '[audio file]';
  return `[${m.type}]`;
}

export function toChatTurns(rows: readonly HistoryMessage[]): ChatTurn[] {
  return rows
    .map((m): ChatTurn => {
      const body = m.body?.trim() ?? '';
      const text = m.type === 'text' ? body : [placeholder(m), body].filter(Boolean).join(' ');
      return { sender: m.sender, text, at: m.sentAt };
    })
    .filter((t) => t.text.length > 0);
}
