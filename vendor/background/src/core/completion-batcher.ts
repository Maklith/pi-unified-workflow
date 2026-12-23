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
  options: CompletionNotificationOptions;
  receipt: PromiseWithResolvers<boolean>;
  timer?: ReturnType<typeof setTimeout>;
};

/** One activation owns its queue. Only messages with the same wake policy share a receipt. */
export class CompletionBatcher {
  private readonly pending = new Map<boolean, PendingBatch>();
  private closed = false;
  private readonly send: (
    message: CompletionNotificationMessage | BatchMessage,
    options: CompletionNotificationOptions,
  ) => void;

  constructor(send: CompletionBatcher['send']) {
    this.send = send;
  }

  agentEnded(): void {
    this.flush(true);
  }

  enqueue(message: CompletionNotificationMessage, options: CompletionNotificationOptions): Promise<boolean> {
    const { triggerTurn } = options;
    if (this.closed) return Promise.resolve(false);
    let batch = this.pending.get(triggerTurn);
    if (!batch) {
      batch = { messages: [], options, receipt: Promise.withResolvers<boolean>() };
      this.pending.set(triggerTurn, batch);
      // A busy run must not hold steer messages until agent_end. Pi queues them at a tool boundary.
      batch.timer = setTimeout(() => this.flush(triggerTurn), WINDOW_MS);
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
      }, batch.options);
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
