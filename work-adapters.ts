import type { ExternalWork } from './coordination.ts';

type SubagentManagerActivity = {
  hasRunning(): boolean;
  listAgents(): Array<{ id: string }>;
  isSettling(id: string): boolean;
};

type BackgroundTask = { id: string; status: string };
type BackgroundTaskRegistryActivity = {
  allTasks(): BackgroundTask[];
  hasPendingNotifications?(): boolean;
  hasPendingAdmissions?(): boolean;
};

/** Lifecycle adapter used by the vendored subagent manager callbacks. */
export class SubagentWorkAdapter {
  private readonly externalWork: ExternalWork | undefined;
  constructor(externalWork?: ExternalWork) { this.externalWork = externalWork; }

  register(sessionId: string, manager: SubagentManagerActivity): void {
    this.externalWork?.register('subagents', sessionId, () =>
      manager.hasRunning() || manager.listAgents().some((record) => manager.isSettling(record.id)),
    );
  }

  started(sessionId: string): void { this.externalWork?.changed(sessionId); }
  settled(sessionId: string): void { this.externalWork?.changed(sessionId); }

  abort(sessionId: string, abort: () => boolean): boolean {
    const aborted = abort();
    if (aborted) this.externalWork?.changed(sessionId);
    return aborted;
  }
}

/** Lifecycle adapter for background registry starts and onChange events. */
export class BackgroundTaskWorkAdapter {
  private readonly externalWork: ExternalWork | undefined;
  constructor(externalWork?: ExternalWork) { this.externalWork = externalWork; }

  register(
    sessionId: string,
    registry: BackgroundTaskRegistryActivity,
    isStartingUp: () => boolean,
  ): void {
    this.externalWork?.register('background-tasks', sessionId, () =>
      // Each activation has its own registry, including any tasks handed off on reload.
      isStartingUp() || registry.hasPendingAdmissions?.() || registry.hasPendingNotifications?.() ||
        registry.allTasks().some(task => task.status === 'running'),
    );
  }

  changed(sessionId: string): void { this.externalWork?.changed(sessionId); }
}

/** Scheduled timers and dispatched prompts both block Goal continuation. */
export class SchedulerDispatchWorkAdapter {
  private readonly activeDispatches = new Map<string, Set<string>>();
  private readonly externalWork: ExternalWork | undefined;

  constructor(externalWork?: ExternalWork) { this.externalWork = externalWork; }

  register(sessionId: string, hasScheduledWork: () => boolean = () => false): void {
    this.externalWork?.register('scheduler', sessionId, () =>
      hasScheduledWork() || (this.activeDispatches.get(sessionId)?.size ?? 0) > 0,
    );
  }

  changed(sessionId: string): void { this.externalWork?.changed(sessionId); }

  dispatch<T>(sessionId: string, taskId: string, send: () => T): T {
    let tasks = this.activeDispatches.get(sessionId);
    if (!tasks) this.activeDispatches.set(sessionId, tasks = new Set());
    tasks.add(taskId);
    this.externalWork?.changed(sessionId);
    try {
      return send();
    } catch (error) {
      this.cancel(sessionId, taskId);
      throw error;
    }
  }

  cancel(sessionId: string, taskId: string): void {
    const tasks = this.activeDispatches.get(sessionId);
    tasks?.delete(taskId);
    if (tasks?.size === 0) this.activeDispatches.delete(sessionId);
    this.externalWork?.changed(sessionId);
  }

  finish(sessionId: string): void {
    this.activeDispatches.delete(sessionId);
    this.externalWork?.changed(sessionId);
  }
}
