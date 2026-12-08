import type { ChatEvent, ChatMessage } from '../../shared/ai';
import type { ChatOutput } from '../services/chatService';

/** Captures a single chat run without keeping the HTTP response attached to it. */
export interface ChatCollector {
  output: ChatOutput;
  start?: ChatMessage;
  done?: ChatMessage;
  error?: string;
  approvalId?: string;
  delta: string;
  detach(): void;
}

export function collectChat(): ChatCollector {
  let disconnect: (() => void) | undefined;
  let ended = false;
  const collector: ChatCollector = {
    delta: '',
    detach() {
      disconnect?.();
      disconnect = undefined;
    },
    output: {
      start() {},
      emit(event: ChatEvent) {
        if (ended) return;
        if (event.type === 'start') collector.start = event.assistant;
        else if (event.type === 'delta') collector.delta += event.text;
        else if (event.type === 'approval') collector.approvalId = event.id;
        else if (event.type === 'done' || event.type === 'error') {
          collector.done = event.message;
          if (event.type === 'error')
            collector.error = event.message.error || 'The response did not complete.';
          ended = true;
        }
      },
      onDisconnect(callback) {
        disconnect = callback;
        return () => {
          if (disconnect === callback) disconnect = undefined;
        };
      },
      end() {
        ended = true;
      },
    },
  };
  return collector;
}
