// Modified by Pi Unified Workflow for storage refresh and legacy data handling. See ../../../THIRD_PARTY_NOTICES.md.
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  matchesScheduledTaskScope,
  normalizeScheduledTask,
  type ScheduledTask,
  type ScheduledTaskStore,
  type SchedulerLock,
  type TaskSchedulerScope,
} from './index.ts';
import { readJsonFile, writeJsonFile } from './json-file.ts';

export class JsonScheduledTaskStore implements ScheduledTaskStore {
  private loaded = false;
  private readonly tasks = new Map<string, ScheduledTask>();
  private writeTail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly filePath: string,
    private readonly legacy?: { filePath: string; sessionId: string },
  ) {}

  // Serialize refreshes with writes so a late standby read cannot replace a leader's snapshot.
  refresh(mode: 'standby' | 'leader'): Promise<void> {
    return this.enqueue(async () => {
      this.loaded = false;
      await this.load(mode === 'leader');
    });
  }

  async list(scope: TaskSchedulerScope = {}): Promise<ScheduledTask[]> {
    if (!this.loaded) await this.enqueue(() => this.load());
    return Array.from(this.tasks.values()).filter((task) => matchesScheduledTaskScope(task, scope));
  }

  async get(taskId: string, scope: TaskSchedulerScope = {}): Promise<ScheduledTask | undefined> {
    if (!this.loaded) await this.enqueue(() => this.load());
    const task = this.tasks.get(taskId);
    return task && matchesScheduledTaskScope(task, scope) ? task : undefined;
  }

  async create(task: ScheduledTask): Promise<ScheduledTask> {
    const normalized = normalizeScheduledTask(task);
    await this.updateState(() => {
      this.tasks.set(normalized.id, normalized);
    });
    return normalized;
  }

  async update(
    taskId: string,
    task: ScheduledTask,
    scope: TaskSchedulerScope = {},
  ): Promise<ScheduledTask | undefined> {
    const normalized = normalizeScheduledTask(task);
    const updated = await this.updateState(() => {
      const existing = this.tasks.get(taskId);
      if (!existing || !matchesScheduledTaskScope(existing, scope)) {
        return false;
      }
      this.tasks.set(taskId, normalized);
      return true;
    });
    if (!updated) {
      return undefined;
    }
    return normalized;
  }

  async delete(taskId: string, scope: TaskSchedulerScope = {}): Promise<boolean> {
    return await this.updateState(() => {
      const existing = this.tasks.get(taskId);
      if (!existing || !matchesScheduledTaskScope(existing, scope)) {
        return false;
      }
      return this.tasks.delete(taskId);
    });
  }

  private async load(migrate = false): Promise<void> {
    if (this.loaded) return;
    let tasks = await readJsonFile<ScheduledTask[] | undefined>(this.filePath, undefined);
    if (tasks === undefined && migrate && this.legacy) {
      const legacy = new JsonScheduledTaskStore(this.legacy.filePath);
      tasks = await legacy.list({ sessionId: this.legacy.sessionId });
      if (tasks.length) await writeJsonFile(this.filePath, tasks);
    }
    this.tasks.clear();
    for (const rawTask of tasks === undefined ? [] : tasks) {
      const task = normalizeScheduledTask(rawTask);
      this.tasks.set(task.id, task);
    }
    this.loaded = true;
  }

  private async save(): Promise<void> {
    await writeJsonFile(this.filePath, Array.from(this.tasks.values()));
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.writeTail.then(operation);
    this.writeTail = pending.catch(() => undefined);
    return pending;
  }

  private updateState<T>(mutator: () => T): Promise<T> {
    return this.enqueue(async () => {
      await this.load();
      const result = mutator();
      await this.save();
      return result;
    });
  }
}

export class FileSchedulerLock implements SchedulerLock {
  private acquired = false;

  constructor(readonly path: string) {}

  acquire(): boolean {
    mkdirSync(path.dirname(this.path), { recursive: true });
    if (this.acquired) return true;
    try {
      const pid = Number(readFileSync(this.path, 'utf8').trim());
      // Another instance in this process also owns an exclusive lock. An empty
      // file may still be in the middle of its exclusive create/write.
      if (!Number.isInteger(pid) || pid <= 0 || isProcessAlive(pid)) return false;
      unlinkSync(this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    try {
      writeFileSync(this.path, String(process.pid), { flag: 'wx' });
      this.acquired = true;
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        this.acquired = false;
        return false;
      }
      throw error;
    }
  }

  release(): void {
    if (!this.acquired) {
      return;
    }
    try {
      const pid = Number(readFileSync(this.path, 'utf8').trim());
      if (pid === process.pid) {
        unlinkSync(this.path);
      }
    } catch {
      // Lock was already gone; the scheduler is stopping anyway.
    }
    this.acquired = false;
  }

  isAcquired(): boolean {
    return this.acquired;
  }

  holderPid(): number | undefined {
    try {
      const pid = Number(readFileSync(this.path, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0 && isProcessAlive(pid)) {
        return pid;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
