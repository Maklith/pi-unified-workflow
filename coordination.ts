import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

/**
 * Tracks session-owned work that temporarily suspends autonomous Goal
 * continuation. Providers are live predicates so queued/settling work remains
 * visible without mirroring its private record format here.
 */
export class ExternalWork {
  private sessionId: string | undefined;
  private sources = new Map<string, Map<string, () => boolean>>();
  private questions = new Set<symbol>();
  private blockedSessions = new Set<string>();
  private wakes = new Map<string, symbol>();
  private listeners = new Set<(sessionId: string) => void>();

  constructor(pi: ExtensionAPI) {
    const reset = (id?: string) => {
      this.wakes.clear();
      this.sources.clear();
      this.questions.clear();
      this.blockedSessions.clear();
      this.sessionId = id;
    };
    pi.on('session_start', (_event, ctx) => reset(ctx.sessionManager.getSessionId()));
    pi.on('session_shutdown', () => reset());
  }

  register(source: string, sessionId: string, pending: () => boolean): void {
    if (sessionId !== this.sessionId) return;
    let sessions = this.sources.get(source);
    if (!sessions) this.sources.set(source, sessions = new Map());
    sessions.set(sessionId, pending);
    this.changed(sessionId);
  }

  holdQuestion(sessionId: string): () => void {
    if (sessionId !== this.sessionId) return () => {};
    const token = Symbol();
    this.questions.add(token);
    this.changed(sessionId);
    return () => { if (this.questions.delete(token)) this.changed(sessionId); };
  }

  pending(sessionId: string): boolean {
    if (sessionId !== this.sessionId) return false;
    if (this.questions.size > 0) {
      this.blockedSessions.add(sessionId);
      return true;
    }
    for (const sessions of this.sources.values()) {
      const check = sessions.get(sessionId);
      if (!check) continue;
      try {
        if (check()) {
          this.blockedSessions.add(sessionId);
          return true;
        }
      } catch {
        this.blockedSessions.add(sessionId);
        return true; // fail closed while ownership/activity cannot be established
      }
    }
    return false;
  }

  onUnblocked(listener: (sessionId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Call after a source's live predicate changes. Releases are edge-triggered. */
  changed(sessionId: string): void {
    if (sessionId !== this.sessionId) return;
    if (this.pending(sessionId)) {
      this.blockedSessions.add(sessionId);
      this.wakes.delete(sessionId);
      return;
    }
    if (!this.blockedSessions.delete(sessionId) || this.wakes.has(sessionId) || !this.listeners.size) return;
    const wake = Symbol();
    this.wakes.set(sessionId, wake);
    queueMicrotask(() => {
      if (this.wakes.get(sessionId) !== wake) return;
      this.wakes.delete(sessionId);
      if (sessionId !== this.sessionId || this.pending(sessionId)) return;
      for (const listener of this.listeners) listener(sessionId);
    });
  }
}

/**
 * Atomically checks the external-work gate immediately before a continuation
 * authorization is committed. If blocked, the release edge schedules a retry.
 */
export function runIfExternalWorkClear<T>(
  externalWork: ExternalWork | undefined,
  sessionId: string,
  action: () => T,
): { ran: true; value: T } | { ran: false } {
  if (externalWork?.pending(sessionId)) return { ran: false };
  return { ran: true, value: action() };
}
