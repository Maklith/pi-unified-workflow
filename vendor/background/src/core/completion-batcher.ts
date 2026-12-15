import type {
  CompletionNotificationMessage,
  CompletionNotificationOptions,
} from './registry.js';

const WINDOW_MS = 300;

type BatchMessage = Omit<CompletionNotificationMessage, 'details'> & {
  details: { tasks: CompletionNotificationMessage['details'][] };
};

type PendingBatch = {
  messages: CompletionNotificationMessage[];
  receipt: PromiseWithResolvers<boolean>;
  timer?: ReturnType<typeof setTimeout>;
};

/** One activation owns its queue. Only messages with the same wake policy share a receipt. */
export class CompletionBatcher {
  private readonly pending = new Map<boolean, PendingBatch>();
  private busy = false;
  private closed = false;
  private readonly send: (
    message: CompletionNotificationMessage | BatchMessage,
    options: CompletionNotificationOptions,
  ) => void;

  constructor(send: CompletionBatcher['send']) {
    this.send = send;
  }

  agentStarted(): void {
    this.busy = true;
    // An idle window can overlap the start of a user prompt.
    clearTimeout(this.pending.get(true)?.timer);
  }

  agentEnded(): void {
    this.busy = false;
    this.flush(true);
  }

  enqueue(message: CompletionNotificationMessage, { triggerTurn }: CompletionNotificationOptions): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    let batch = this.pending.get(triggerTurn);
    if (!batch) {
      batch = { messages: [], receipt: Promise.withResolvers<boolean>() };
      this.pending.set(triggerTurn, batch);
      if (!triggerTurn || !this.busy) {
        // Fixed window from the first completion, so a steady stream cannot starve delivery.
        batch.timer = setTimeout(() => this.flush(triggerTurn), WINDOW_MS);
      }
    }
    batch.messages.push(message);
    return batch.receipt.promise;
  }

  private flush(triggerTurn: boolean): void {
    const batch = this.pending.get(triggerTurn);
    if (!batch) return;
    this.pending.delete(triggerTurn);
    clearTimeout(batch.timer);
    const { messages, receipt } = batch;
    try {
      const first = messages[0]!;
      this.send(messages.length === 1 ? first : {
        customType: first.customType,
        display: true,
        content: messages.map((message) => message.content).join('\n'),
        details: { tasks: messages.map((message) => message.details) },
      }, { deliverAs: 'followUp', triggerTurn });
      receipt.resolve(true);
    } catch (error) {
      receipt.reject(error);
    }
  }

  close(): void {
    this.closed = true;
    for (const batch of this.pending.values()) {
      clearTimeout(batch.timer);
      batch.receipt.resolve(false);
    }
    this.pending.clear();
  }
}
