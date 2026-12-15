// Modified by Pi Unified Workflow for scheduler ownership and task execution. See ../../../THIRD_PARTY_NOTICES.md.
import { randomUUID } from 'node:crypto';
import { describeToolError, ValidationError } from '@amaster.ai/pi-shared';
import { Cron } from 'croner';

export type ScheduledTaskType = 'cron' | 'once' | 'interval';
export type ScheduledTaskStatus = 'success' | 'error' | 'running';
export type ScheduledTaskModelConfig = {
  provider: string;
  model: string;
  thinkingLevel?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
  authProfileId?: string;
  reasoning?: boolean;
};
export type ScheduledTaskRunHistoryEntry = {
  id: string;
  status: ScheduledTaskStatus | 'paused' | 'resumed';
  createdAt: string;
  sessionId?: string;
  message?: string;
};

export type ScheduledTaskRunContext = {
  historyEntryId: string;
  sessionId: string;
  startedAt: string;
};

export type ScheduledTask = {
  id: string;
  tenantId?: string;
  userId?: string;
  workspaceId?: string;
  sessionId: string;
  name?: string;
  prompt: string;
  type: ScheduledTaskType;
  schedule: string;
  intervalSeconds: number;
  enabled: boolean;
  model: ScheduledTaskModelConfig;
  toolPolicyProfile: string;
  workspaceDir?: string;
  description?: string;
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string;
  nextRunAt?: string;
  runCount: number;
  timeoutMs?: number;
  lastStatus?: ScheduledTaskStatus;
  lastError?: string;
  runHistory?: ScheduledTaskRunHistoryEntry[];
};

export type ScheduledTaskCreateInput = Omit<
  ScheduledTask,
  | 'id'
  | 'createdAt'
  | 'updatedAt'
  | 'nextRunAt'
  | 'runCount'
  | 'lastStatus'
  | 'lastRunAt'
  | 'lastError'
  | 'runHistory'
>;

export type ScheduledTaskUpdate = Partial<
  Omit<
    ScheduledTask,
    | 'id'
    | 'tenantId'
    | 'userId'
    | 'workspaceId'
    | 'createdAt'
    | 'updatedAt'
    | 'lastRunAt'
    | 'lastError'
    | 'nextRunAt'
    | 'runCount'
    | 'lastStatus'
    | 'runHistory'
    | 'name'
    | 'description'
    | 'workspaceDir'
  >
> & {
  name?: string | undefined;
  description?: string | undefined;
  workspaceDir?: string | undefined;
};

export type TaskSchedulerStatus = {
  active: boolean;
  pid: number;
  taskCount: number;
  scheduledTimerCount: number;
  scheduledCronCount: number;
  runningTaskIds: string[];
  lock: {
    path: string;
    acquired: boolean;
    holderPid?: number;
  };
};

export type TaskSchedulerScope = {
  tenantId?: string;
  userId?: string;
  sessionId?: string;
};

export interface TaskScheduler {
  list(scope?: TaskSchedulerScope): Promise<ScheduledTask[]>;
  get(taskId: string, scope?: TaskSchedulerScope): Promise<ScheduledTask | undefined>;
  status(): Promise<TaskSchedulerStatus>;
  isActive(): boolean;
  create(input: ScheduledTaskCreateInput): Promise<ScheduledTask>;
  update(
    taskId: string,
    input: ScheduledTaskUpdate,
    scope?: TaskSchedulerScope,
  ): Promise<ScheduledTask | undefined>;
  delete(taskId: string, scope?: TaskSchedulerScope): Promise<boolean>;
  runNow(taskId: string, scope?: TaskSchedulerScope): Promise<ScheduledTask | undefined>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface ScheduledTaskStore {
  /** Refresh cached storage. Only the lock holder may initialize or migrate data. */
  refresh?(mode: 'standby' | 'leader'): Promise<void>;
  list(scope?: TaskSchedulerScope): Promise<ScheduledTask[]>;
  get(taskId: string, scope?: TaskSchedulerScope): Promise<ScheduledTask | undefined>;
  create(task: ScheduledTask): Promise<ScheduledTask>;
  update(
    taskId: string,
    task: ScheduledTask,
    scope?: TaskSchedulerScope,
  ): Promise<ScheduledTask | undefined>;
  delete(taskId: string, scope?: TaskSchedulerScope): Promise<boolean>;
}

export interface SchedulerLock {
  readonly path: string;
  acquire(): boolean | Promise<boolean>;
  release(): void | Promise<void>;
  isAcquired(): boolean;
  holderPid(): number | undefined | Promise<number | undefined>;
  extend?(): boolean | Promise<boolean>;
}

export type ScheduledTaskRunner = (
  task: ScheduledTask,
  run: ScheduledTaskRunContext,
) => Promise<void>;

export type TaskSchedulerRunEvent = {
  task: ScheduledTask;
  run: ScheduledTaskRunContext;
  timestamp: string;
};

export type TaskSchedulerFailureEvent = TaskSchedulerRunEvent & {
  error: string;
};

export type TaskSchedulerLifecycleEvent = {
  timestamp: string;
  status: TaskSchedulerStatus;
};

export type TaskSchedulerHooks = {
  onTaskStarted?: (event: TaskSchedulerRunEvent) => void | Promise<void>;
  onTaskCompleted?: (event: TaskSchedulerRunEvent) => void | Promise<void>;
  onTaskFailed?: (event: TaskSchedulerFailureEvent) => void | Promise<void>;
  onSchedulerStarted?: (event: TaskSchedulerLifecycleEvent) => void | Promise<void>;
  onSchedulerStopped?: (event: TaskSchedulerLifecycleEvent) => void | Promise<void>;
};

export type PersistentTaskSchedulerOptions = {
  store: ScheduledTaskStore;
  lock: SchedulerLock;
  runner: ScheduledTaskRunner;
  scope?: TaskSchedulerScope;
  hooks?: TaskSchedulerHooks;
  lockHeartbeatMs?: number;
};

// Node runs a timer whose delay is over this at once, so a longer wait is held in steps.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export class PersistentTaskScheduler implements TaskScheduler {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly crons = new Map<string, Cron>();
  private readonly runningTaskIds = new Set<string>();
  private readonly workListeners = new Set<() => void>();
  private active = false;
  private generation = 0;
  private ownsLock = false;
  private readonly writes = new Set<Promise<unknown>>();
  private starting: Promise<void> | undefined;
  private lockHeartbeat: NodeJS.Timeout | undefined;
  private standbyTimer: NodeJS.Timeout | undefined;
  private readonly scope: TaskSchedulerScope;

  constructor(private readonly options: PersistentTaskSchedulerOptions) {
    this.scope = { ...options.scope };
  }

  async list(scope: TaskSchedulerScope = {}): Promise<ScheduledTask[]> {
    if (!this.active) await this.options.store.refresh?.('standby');
    return await this.options.store.list(this.applyScope(scope));
  }

  async get(taskId: string, scope: TaskSchedulerScope = {}): Promise<ScheduledTask | undefined> {
    if (!this.active) await this.options.store.refresh?.('standby');
    return await this.options.store.get(taskId, this.applyScope(scope));
  }

  async status(): Promise<TaskSchedulerStatus> {
    const tasks = await this.list();
    const holderPid = await this.options.lock.holderPid();
    const lock: TaskSchedulerStatus['lock'] = {
      path: this.options.lock.path,
      acquired: this.options.lock.isAcquired(),
    };
    if (holderPid !== undefined) {
      lock.holderPid = holderPid;
    }
    return {
      active: this.active,
      pid: process.pid,
      taskCount: tasks.length,
      scheduledTimerCount: this.timers.size,
      scheduledCronCount: this.crons.size,
      runningTaskIds: [...this.runningTaskIds],
      lock,
    };
  }

  isActive(): boolean {
    return this.active;
  }

  /** Timers remain work right through their handoff to execution. */
  hasScheduledWork(): boolean {
    return this.timers.size > 0 || this.crons.size > 0 || this.runningTaskIds.size > 0;
  }

  onWorkChanged(listener: () => void): () => void {
    this.workListeners.add(listener);
    return () => { this.workListeners.delete(listener); };
  }

  private notifyWorkChanged(): void {
    for (const listener of this.workListeners) {
      try {
        listener();
      } catch {
        // Observers must not interfere with scheduler state.
      }
    }
  }

  private requireActive(generation = this.generation): void {
    if (!this.active || generation !== this.generation) {
      throw new ValidationError('Scheduler is inactive. Use the active scheduler or wait for takeover.');
    }
  }

  private async persist<T>(write: Promise<T>): Promise<T> {
    this.writes.add(write);
    try {
      return await write;
    } finally {
      this.writes.delete(write);
    }
  }

  async create(input: ScheduledTaskCreateInput): Promise<ScheduledTask> {
    this.requireActive();
    if (!matchesScheduledTaskScope(input, this.scope)) {
      throw new Error('Scheduled task is outside this scheduler scope.');
    }
    const now = new Date().toISOString();
    const task = withNextRun({
      id: randomUUID(),
      ...input,
      createdAt: now,
      updatedAt: now,
      runCount: 0,
      runHistory:
        input.enabled === false ? [createTaskHistoryEntry('paused', 'Created paused')] : [],
    });
    const created = await this.persist(this.options.store.create(task));
    if (this.active) {
      this.schedule(created);
    }
    return created;
  }

  async update(
    taskId: string,
    input: ScheduledTaskUpdate,
    scope: TaskSchedulerScope = {},
  ): Promise<ScheduledTask | undefined> {
    this.requireActive();
    const generation = this.generation;
    const effectiveScope = this.applyScope(scope);
    const existing = await this.options.store.get(taskId, effectiveScope);
    this.requireActive(generation);
    if (!existing) {
      return undefined;
    }
    const {
      name: inputName,
      description: inputDescription,
      workspaceDir: inputWorkspaceDir,
      ...inputRest
    } = input;
    const nextTask: ScheduledTask = {
      ...existing,
      ...inputRest,
      updatedAt: new Date().toISOString(),
    };
    if (Object.hasOwn(input, 'description') && input.description === undefined) {
      delete nextTask.description;
    } else if (inputDescription !== undefined) {
      nextTask.description = inputDescription;
    }
    if (Object.hasOwn(input, 'name') && input.name === undefined) {
      delete nextTask.name;
    } else if (inputName !== undefined) {
      nextTask.name = inputName;
    }
    if (Object.hasOwn(input, 'workspaceDir') && input.workspaceDir === undefined) {
      delete nextTask.workspaceDir;
    } else if (inputWorkspaceDir !== undefined) {
      nextTask.workspaceDir = inputWorkspaceDir;
    }
    if (input.enabled !== undefined && input.enabled !== existing.enabled) {
      nextTask.runHistory = appendTaskHistory(
        existing.runHistory,
        input.enabled
          ? createTaskHistoryEntry('resumed', 'Task resumed')
          : createTaskHistoryEntry('paused', 'Task paused'),
      );
    }
    const task = withNextRun(nextTask);
    if (input.enabled !== false && existing.lastStatus === 'error' && existing.lastError) {
      delete task.lastError;
    }
    const updated = await this.persist(this.options.store.update(taskId, task, effectiveScope));
    if (this.active && updated) {
      this.schedule(updated);
    }
    return updated;
  }

  async delete(taskId: string, scope: TaskSchedulerScope = {}): Promise<boolean> {
    this.requireActive();
    const deleted = await this.persist(this.options.store.delete(taskId, this.applyScope(scope)));
    if (deleted) {
      this.unschedule(taskId);
      this.notifyWorkChanged();
    }
    return deleted;
  }

  async runNow(taskId: string, scope: TaskSchedulerScope = {}): Promise<ScheduledTask | undefined> {
    this.requireActive();
    const generation = this.generation;
    const task = await this.options.store.get(taskId, this.applyScope(scope));
    this.requireActive(generation);
    if (!task) return undefined;
    if (!task.enabled) throw new ValidationError('Scheduled task is disabled. Enable it before running.');
    if (this.runningTaskIds.has(taskId)) throw new ValidationError('Scheduled task is already running.');
    return await this.beginRun(taskId, task);
  }

  async start(): Promise<void> {
    if (this.active) return;
    this.starting ??= this.acquireLeadership().finally(() => { this.starting = undefined; });
    await this.starting;
  }

  private async acquireLeadership(): Promise<void> {
    this.clearStandby();
    if (!(await this.options.lock.acquire())) {
      this.scheduleStandby();
      return;
    }
    this.ownsLock = true;
    try {
      await this.options.store.refresh?.('leader');
      const tasks = await this.options.store.list(this.scope);
      this.active = true;
      this.startLockHeartbeat();
      for (const task of tasks) {
        if (task.lastStatus === 'running') {
          const fixedAt = new Date().toISOString();
          const fixedTask = withNextRun({
            ...task,
            lastStatus: 'error' as const,
            lastError: 'Process was interrupted while task was running',
            runHistory: updateTaskHistoryEntry(
              task.runHistory,
              findLastRunningEntryId(task.runHistory),
              {
                status: 'error',
                message: 'Process was interrupted while task was running',
              },
            ),
            updatedAt: fixedAt,
          });
          await this.options.store.update(task.id, fixedTask, this.scope);
          this.schedule(fixedTask);
        } else {
          const refreshed = withNextRun(task);
          if (refreshed.nextRunAt !== task.nextRunAt) {
            await this.options.store.update(task.id, refreshed, this.scope);
            this.schedule(refreshed);
          } else {
            this.schedule(task);
          }
        }
      }
      await this.emitSchedulerStarted();
    } catch (error) {
      try {
        await this.releaseLeadership();
      } catch (cleanupError) {
        logSchedulerError('Clean up scheduler startup', cleanupError);
      }
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.starting) await this.starting;
    await this.releaseLeadership();
  }

  private async releaseLeadership(): Promise<void> {
    this.clearStandby();
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    for (const cron of this.crons.values()) {
      cron.stop();
    }
    this.timers.clear();
    this.crons.clear();
    this.active = false;
    this.generation++;
    this.notifyWorkChanged();
    if (this.lockHeartbeat) {
      clearInterval(this.lockHeartbeat);
      this.lockHeartbeat = undefined;
    }
    if (this.ownsLock) {
      // A new owner must never see a snapshot older than a queued write.
      await Promise.allSettled(this.writes);
      await this.options.lock.release();
      this.ownsLock = false;
    }
    await this.emitSchedulerStopped();
  }

  private schedule(task: ScheduledTask): void {
    this.unschedule(task.id);
    this.armSchedule(task);
    this.notifyWorkChanged();
  }

  private armSchedule(task: ScheduledTask): void {
    if (!this.active || !task.enabled) {
      return;
    }
    if (task.type === 'cron') {
      try {
        const cron = new Cron(scheduleExpressionForCroner(task.schedule), { unref: true }, (job) => {
          if (!job.nextRun()) {
            this.crons.delete(task.id);
            job.stop();
          }
          void this.execute(task.id);
        });
        const next = cron.nextRun();
        if (next) this.crons.set(task.id, cron);
        else cron.stop();
        void this.refreshNextRun(task.id, next?.toISOString(), task);
      } catch (error) {
        void this.markScheduleError(
          task.id,
          error instanceof Error ? error.message : String(error),
        );
      }
      return;
    }
    if (task.type === 'once') {
      const target = new Date(task.schedule);
      const delayMs = target.getTime() - Date.now();
      if (!Number.isFinite(delayMs) || delayMs <= 0) {
        void this.markScheduleError(task.id, `Scheduled time ${task.schedule} is in the past`);
        return;
      }
      this.setTimerAt(task.id, target.getTime(), () => {
        this.timers.delete(task.id);
        // execute claims the run synchronously, before reading storage.
        void this.execute(task.id);
      });
      void this.refreshNextRun(task.id, target.toISOString(), task);
      return;
    }
    const intervalMs = task.intervalSeconds * 1000;
    if (intervalMs > MAX_TIMER_DELAY_MS) {
      const runAt = (at: number): void => {
        this.setTimerAt(task.id, at, () => {
          runAt(Date.now() + intervalMs);
          void this.execute(task.id);
        });
      };
      runAt(Date.now() + intervalMs);
    } else {
      const timer = setInterval(() => {
        void this.execute(task.id);
      }, intervalMs);
      timer.unref();
      this.timers.set(task.id, timer);
    }
    void this.refreshNextRun(task.id, new Date(Date.now() + intervalMs).toISOString(), task);
  }

  private setTimerAt(taskId: string, at: number, onDue: () => void): void {
    const delayMs = at - Date.now();
    const timer = setTimeout(
      () => {
        if (delayMs > MAX_TIMER_DELAY_MS) {
          this.setTimerAt(taskId, at, onDue);
        } else {
          onDue();
        }
      },
      Math.min(delayMs, MAX_TIMER_DELAY_MS),
    );
    timer.unref();
    this.timers.set(taskId, timer);
  }

  private async execute(taskId: string): Promise<void> {
    if (!this.active || this.runningTaskIds.has(taskId)) return;
    try {
      await this.beginRun(taskId);
    } catch (error) {
      logSchedulerError('Execute scheduled task', error);
    }
  }

  private async beginRun(taskId: string, knownTask?: ScheduledTask): Promise<ScheduledTask | undefined> {
    const generation = this.generation;
    this.runningTaskIds.add(taskId);
    this.notifyWorkChanged();
    const finish = () => {
      this.runningTaskIds.delete(taskId);
      this.notifyWorkChanged();
    };
    let dispatched = false;
    try {
      const task = knownTask ?? await this.options.store.get(taskId, this.scope);
      if (!task?.enabled) return undefined;
      this.requireActive(generation);
      const startedAt = new Date().toISOString();
      const runningEntry = createTaskHistoryEntry('running', 'Run started', {
        createdAt: startedAt,
        sessionId: createScheduledTaskRunSessionId(),
      });
      const runningTask = await this.persist(this.options.store.update(taskId, {
        ...task,
        lastStatus: 'running',
        runHistory: appendTaskHistory(task.runHistory, runningEntry),
        updatedAt: startedAt,
      }, this.scope));
      if (!runningTask) return undefined;
      this.requireActive(generation);
      const run: ScheduledTaskRunContext = {
        historyEntryId: runningEntry.id,
        sessionId: runningEntry.sessionId ?? task.sessionId,
        startedAt,
      };
      dispatched = true;
      void this.executeTask(task, runningTask, run, generation)
        .catch((error) => logSchedulerError('Execute scheduled task', error))
        .finally(finish);
      return task;
    } finally {
      if (!dispatched) finish();
    }
  }

  private async executeTask(
    task: ScheduledTask, runningTask: ScheduledTask, run: ScheduledTaskRunContext, generation: number,
  ): Promise<void> {
    const taskId = task.id;
    await this.emitHook(() =>
      this.options.hooks?.onTaskStarted?.({ task, run, timestamp: run.startedAt }),
    );
    if (generation !== this.generation) return;
    try {
      await this.options.runner(task, run);
      const latest = (await this.options.store.get(taskId, this.scope)) ?? runningTask;
      if (generation !== this.generation) return;
      const completedAt = new Date().toISOString();
      const updated = withNextRun({
        ...latest,
        enabled: latest.type === 'once' ? false : latest.enabled,
        lastRunAt: completedAt,
        lastStatus: 'success',
        runHistory: updateTaskHistoryEntry(latest.runHistory, run.historyEntryId, {
          status: 'success',
          message: 'Run completed',
        }),
        runCount: latest.runCount + 1,
        updatedAt: completedAt,
      });
      delete updated.lastError;
      const stored = (await this.persist(this.options.store.update(taskId, updated, this.scope))) ?? updated;
      if (updated.type === 'once') {
        this.unschedule(taskId);
      }
      await this.emitHook(() =>
        this.options.hooks?.onTaskCompleted?.({ task: stored, run, timestamp: completedAt }),
      );
    } catch (error) {
      const latest = (await this.options.store.get(taskId, this.scope)) ?? runningTask;
      if (generation !== this.generation) return;
      const failedAt = new Date().toISOString();
      const failure = describeToolError(
        'Scheduled task execution',
        error,
        'The run may have performed actions. Inspect its state before triggering another run.',
      );
      const message = failure.error;
      console.error(
        `[pi-task-scheduler] task execution failed (category=${failure.errorCategory})`,
      );
      const updated = withNextRun({
        ...latest,
        lastStatus: 'error',
        lastError: message,
        runHistory: updateTaskHistoryEntry(latest.runHistory, run.historyEntryId, {
          status: 'error',
          message,
        }),
        updatedAt: failedAt,
      });
      const stored = (await this.persist(this.options.store.update(taskId, updated, this.scope))) ?? updated;
      await this.emitHook(() =>
        this.options.hooks?.onTaskFailed?.({
          task: stored,
          run,
          timestamp: failedAt,
          error: message,
        }),
      );
    }
  }

  private unschedule(taskId: string): void {
    const timer = this.timers.get(taskId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(taskId);
    }
    const cron = this.crons.get(taskId);
    if (cron) {
      cron.stop();
      this.crons.delete(taskId);
    }
  }

  private async refreshNextRun(
    taskId: string,
    nextRunAt: string | undefined,
    knownTask?: ScheduledTask,
  ): Promise<void> {
    const generation = this.generation;
    const task = knownTask ?? (await this.options.store.get(taskId, this.scope));
    if (!task || !this.active || generation !== this.generation || nextRunAt === task.nextRunAt) {
      return;
    }
    const updated = { ...task, updatedAt: new Date().toISOString() };
    if (nextRunAt) {
      updated.nextRunAt = nextRunAt;
    } else {
      delete updated.nextRunAt;
    }
    await this.persist(this.options.store.update(taskId, updated, this.scope));
  }

  private async markScheduleError(taskId: string, error: string): Promise<void> {
    const generation = this.generation;
    const task = await this.options.store.get(taskId, this.scope);
    if (!task || !this.active || generation !== this.generation) {
      return;
    }
    const updated = {
      ...task,
      enabled: false,
      lastStatus: 'error' as const,
      lastError: error,
      runHistory: appendTaskHistory(task.runHistory, createTaskHistoryEntry('error', error)),
      updatedAt: new Date().toISOString(),
    };
    delete updated.nextRunAt;
    const stored = (await this.persist(this.options.store.update(taskId, updated, this.scope))) ?? updated;
    await this.emitHook(() =>
      this.options.hooks?.onTaskFailed?.({
        task: stored,
        run: {
          historyEntryId: stored.runHistory?.at(-1)?.id ?? taskId,
          sessionId: stored.sessionId,
          startedAt: stored.updatedAt,
        },
        timestamp: stored.updatedAt,
        error,
      }),
    );
  }

  private startLockHeartbeat(): void {
    if (!this.options.lock.extend) {
      return;
    }
    this.lockHeartbeat = setInterval(() => {
      void this.renewLeadership();
    }, this.lockHeartbeatMs());
    this.lockHeartbeat.unref();
  }

  private async renewLeadership(): Promise<void> {
    try {
      if (await this.options.lock.extend?.()) {
        return;
      }
    } catch (error) {
      logSchedulerError('Renew scheduler lock', error);
    }
    // Leadership is unknown after a failed renewal; stop so two leaders never run tasks.
    try {
      await this.stop();
    } catch (error) {
      logSchedulerError('Stop scheduler after losing lock', error);
    }
    this.scheduleStandby();
  }

  private scheduleStandby(): void {
    if (this.standbyTimer) {
      return;
    }
    this.standbyTimer = setTimeout(() => {
      this.standbyTimer = undefined;
      this.start().catch((error) => {
        logSchedulerError('Retry scheduler lock', error);
        this.scheduleStandby();
      });
    }, this.lockHeartbeatMs());
    this.standbyTimer.unref();
  }

  private clearStandby(): void {
    if (this.standbyTimer) {
      clearTimeout(this.standbyTimer);
      this.standbyTimer = undefined;
    }
  }

  private lockHeartbeatMs(): number {
    return this.options.lockHeartbeatMs ?? 10_000;
  }

  private async emitSchedulerStarted(): Promise<void> {
    const status = await this.status();
    await this.emitHook(() =>
      this.options.hooks?.onSchedulerStarted?.({
        timestamp: new Date().toISOString(),
        status,
      }),
    );
  }

  private async emitSchedulerStopped(): Promise<void> {
    if (!this.options.hooks?.onSchedulerStopped) return;
    const status = await this.status();
    await this.emitHook(() =>
      this.options.hooks?.onSchedulerStopped?.({
        timestamp: new Date().toISOString(),
        status,
      }),
    );
  }

  private async emitHook(callback: () => void | Promise<void>): Promise<void> {
    try {
      await callback();
    } catch {
      // Hooks are observability side effects; scheduler state must not depend on them.
    }
  }

  private applyScope(scope: TaskSchedulerScope): TaskSchedulerScope {
    return { ...scope, ...this.scope };
  }
}

export function matchesScheduledTaskScope(
  task: Pick<ScheduledTask, 'tenantId' | 'userId' | 'sessionId'>,
  scope: TaskSchedulerScope,
): boolean {
  return (
    (scope.tenantId === undefined || task.tenantId === scope.tenantId) &&
    (scope.userId === undefined || task.userId === scope.userId) &&
    (scope.sessionId === undefined || task.sessionId === scope.sessionId)
  );
}

export function resolveScheduledTaskDefinition(input: {
  type?: ScheduledTaskType;
  schedule?: string;
}): Pick<ScheduledTask, 'type' | 'schedule' | 'intervalSeconds'> {
  const type = input.type;
  if (!isScheduledTaskType(type)) {
    throw new Error('Scheduled task type is required and must be one of: cron, once, interval');
  }
  if (!input.schedule?.trim()) {
    throw new Error(`${type} scheduled tasks require schedule`);
  }
  if (type === 'interval') {
    const intervalSeconds = parseIntervalSeconds(input.schedule);
    if (!intervalSeconds) {
      throw new Error(
        `Invalid interval schedule: ${input.schedule}. Use formats like "30s", "5m", or "1h".`,
      );
    }
    return {
      type,
      schedule: input.schedule.trim(),
      intervalSeconds,
    };
  }
  if (type === 'once') {
    const schedule = resolveOnceSchedule(input.schedule);
    const delaySeconds = Math.max(1, Math.ceil((new Date(schedule).getTime() - Date.now()) / 1000));
    return { type, schedule, intervalSeconds: delaySeconds };
  }
  validateCronSchedule(input.schedule);
  return {
    type,
    schedule: input.schedule.trim(),
    intervalSeconds: 0,
  };
}

export function normalizeScheduledTask(rawTask: ScheduledTask): ScheduledTask {
  const raw = rawTask as ScheduledTask & {
    type?: unknown;
    schedule?: unknown;
    intervalSeconds?: unknown;
    enabled?: unknown;
    workspaceDir?: unknown;
    runCount?: unknown;
    runHistory?: unknown;
    timeoutMs?: unknown;
  };
  const type = isScheduledTaskType(raw.type) ? raw.type : 'interval';
  const intervalSeconds =
    typeof raw.intervalSeconds === 'number' && Number.isFinite(raw.intervalSeconds)
      ? Math.max(5, Math.floor(raw.intervalSeconds))
      : 60;
  const schedule =
    typeof raw.schedule === 'string' && raw.schedule.trim()
      ? raw.schedule.trim()
      : type === 'interval'
        ? `${intervalSeconds}s`
        : '';
  const task: ScheduledTask = {
    ...rawTask,
    type,
    schedule,
    intervalSeconds,
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
    runCount:
      typeof raw.runCount === 'number' && Number.isFinite(raw.runCount)
        ? Math.max(0, Math.floor(raw.runCount))
        : 0,
    runHistory: Array.isArray(raw.runHistory)
      ? raw.runHistory.filter(isTaskHistoryEntry).slice(-25)
      : [],
  };
  if (typeof raw.workspaceDir === 'string' && raw.workspaceDir.trim()) {
    task.workspaceDir = raw.workspaceDir.trim();
  } else {
    delete task.workspaceDir;
  }
  if (typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0) {
    task.timeoutMs = Math.floor(raw.timeoutMs);
  } else {
    delete task.timeoutMs;
  }
  const nextRunAt = computeNextRunAt(task);
  if (nextRunAt) {
    task.nextRunAt = nextRunAt;
  } else if (!task.enabled || task.type === 'once') {
    delete task.nextRunAt;
  }
  return task;
}

export function computeNextRunAt(task: ScheduledTask): string | undefined {
  if (!task.enabled) {
    return undefined;
  }
  if (task.type === 'interval') {
    return new Date(Date.now() + task.intervalSeconds * 1000).toISOString();
  }
  if (task.type === 'once') {
    const target = new Date(task.schedule);
    if (Number.isNaN(target.getTime()) || target.getTime() <= Date.now()) {
      return undefined;
    }
    return target.toISOString();
  }
  try {
    const cron = new Cron(scheduleExpressionForCroner(task.schedule), { paused: true });
    const next = cron.nextRun()?.toISOString();
    cron.stop();
    return next;
  } catch {
    return undefined;
  }
}

export function createTaskHistoryEntry(
  status: ScheduledTaskRunHistoryEntry['status'],
  message?: string,
  options: { createdAt?: string; sessionId?: string } = {},
): ScheduledTaskRunHistoryEntry {
  return {
    id: randomUUID(),
    status,
    createdAt: options.createdAt ?? new Date().toISOString(),
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    ...(message ? { message } : {}),
  };
}

export function appendTaskHistory(
  history: ScheduledTaskRunHistoryEntry[] | undefined,
  entry: ScheduledTaskRunHistoryEntry,
): ScheduledTaskRunHistoryEntry[] {
  return [...(history ?? []), entry].slice(-25);
}

export function updateTaskHistoryEntry(
  history: ScheduledTaskRunHistoryEntry[] | undefined,
  entryId: string,
  patch: Pick<ScheduledTaskRunHistoryEntry, 'status'> &
    Pick<Partial<ScheduledTaskRunHistoryEntry>, 'message'>,
): ScheduledTaskRunHistoryEntry[] {
  return (history ?? [])
    .map((entry) => (entry.id === entryId ? { ...entry, ...patch } : entry))
    .slice(-25);
}

function findLastRunningEntryId(history: ScheduledTaskRunHistoryEntry[] | undefined): string {
  const entries = history ?? [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.status === 'running') {
      return entry.id;
    }
  }
  return '';
}

export function createScheduledTaskRunSessionId(): string {
  return `scheduled-run-${randomUUID()}`;
}

export function scheduleExpressionForCroner(value: string): string {
  const schedule = value.trim();
  return schedule.toUpperCase().startsWith('RRULE:') ? rruleToCronSchedule(schedule) : schedule;
}

function logSchedulerError(action: string, error: unknown): void {
  const failure = describeToolError(action, error);
  console.error(`[pi-task-scheduler] ${failure.errorCategory}: ${failure.error}`);
}

function withNextRun<T extends ScheduledTask>(task: T): T {
  const nextRunAt = computeNextRunAt(task);
  const result: T = { ...task };
  if (nextRunAt) {
    result.nextRunAt = nextRunAt;
  } else {
    delete result.nextRunAt;
  }
  return result;
}

function isScheduledTaskType(value: unknown): value is ScheduledTaskType {
  return value === 'cron' || value === 'once' || value === 'interval';
}

function isTaskHistoryEntry(value: unknown): value is ScheduledTaskRunHistoryEntry {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const entry = value as Partial<ScheduledTaskRunHistoryEntry>;
  return (
    typeof entry.id === 'string' &&
    typeof entry.createdAt === 'string' &&
    (entry.status === 'success' ||
      entry.status === 'error' ||
      entry.status === 'running' ||
      entry.status === 'paused' ||
      entry.status === 'resumed') &&
    (entry.sessionId === undefined || typeof entry.sessionId === 'string') &&
    (entry.message === undefined || typeof entry.message === 'string')
  );
}

function sanitizeIntervalSeconds(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error('intervalSeconds must be a positive number');
  }
  return Math.max(5, Math.floor(value));
}

function parseIntervalSeconds(value: string): number | undefined {
  const match = value.trim().match(/^(\d+)(s|m|h|d)$/);
  if (!match) {
    return undefined;
  }
  const rawAmount = match[1];
  const unit = match[2];
  if (!rawAmount || !unit) {
    return undefined;
  }
  const amount = Number(rawAmount);
  const multipliers: Record<string, number> = {
    s: 1,
    m: 60,
    h: 60 * 60,
    d: 24 * 60 * 60,
  };
  const multiplier = multipliers[unit];
  if (!Number.isFinite(amount) || !multiplier) {
    return undefined;
  }
  return sanitizeIntervalSeconds(amount * multiplier);
}

function resolveOnceSchedule(value: string): string {
  const relative = parseRelativeSchedule(value);
  if (relative) {
    return relative;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(
      `Invalid once schedule: ${value}. Use an ISO timestamp or relative time like "+10m".`,
    );
  }
  if (date.getTime() <= Date.now()) {
    throw new Error(`Scheduled time is in the past: ${date.toISOString()}`);
  }
  return date.toISOString();
}

function parseRelativeSchedule(value: string): string | undefined {
  const match = value.trim().match(/^\+(\d+)(s|m|h|d)$/);
  if (!match) {
    return undefined;
  }
  const rawAmount = match[1];
  const unit = match[2];
  if (!rawAmount || !unit) {
    return undefined;
  }
  const amount = Number(rawAmount);
  const multipliers: Record<string, number> = {
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
  };
  const multiplier = multipliers[unit];
  if (!Number.isFinite(amount) || !multiplier || amount <= 0) {
    return undefined;
  }
  return new Date(Date.now() + amount * multiplier).toISOString();
}

function validateCronSchedule(value: string): void {
  const schedule = scheduleExpressionForCroner(value);
  const fields = schedule.split(/\s+/);
  if (fields.length !== 5 && fields.length !== 6) {
    throw new Error(`Cron schedule must have 5 or 6 fields, got ${fields.length}`);
  }
  const cron = new Cron(schedule, { paused: true });
  cron.stop();
}

function rruleToCronSchedule(value: string): string {
  const body = value.trim().replace(/^RRULE:/i, '');
  const parts = Object.fromEntries(
    body.split(';').map((part) => {
      const [rawKey, rawValue = ''] = part.split('=');
      return [rawKey?.trim().toUpperCase() ?? '', rawValue.trim().toUpperCase()];
    }),
  );
  const freq = parts.FREQ;
  const hour = parseRruleNumber(parts.BYHOUR, 9, 0, 23);
  const minute = parseRruleNumber(parts.BYMINUTE, 0, 0, 59);
  if (freq === 'HOURLY') {
    return `${minute} * * * *`;
  }
  if (freq === 'DAILY') {
    return `${minute} ${hour} * * *`;
  }
  if (freq === 'WEEKLY') {
    const day = rruleDayToCron(parts.BYDAY);
    return `${minute} ${hour} * * ${day}`;
  }
  throw new Error(`Unsupported RRULE frequency: ${freq || 'missing'}`);
}

function parseRruleNumber(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = Number(value ?? fallback);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

function rruleDayToCron(value: string | undefined): string {
  const days: Record<string, string> = {
    SU: '0',
    MO: '1',
    TU: '2',
    WE: '3',
    TH: '4',
    FR: '5',
    SA: '6',
  };
  if (!value) {
    return '*';
  }
  return value
    .split(',')
    .map((day) => days[day] ?? day)
    .join(',');
}

export { default } from './extension.ts';
export { FileSchedulerLock, JsonScheduledTaskStore } from './stores.ts';
export { createSchedulerTools } from './tools.ts';
