/**
 * schedule.ts — `SubagentScheduler`: timer-driven dispatcher of scheduled subagents.
 *
 * Mirrors the engine shape of pi-cron-schedule/src/scheduler.ts:
 *   - two-Map split (jobs = croner Cron, timers = deadline-based setTimeout)
 *   - addJob/removeJob/updateJob/scheduleJob/unscheduleJob/executeJob
 *   - static parsers for cron / "+10m" / "5m" / ISO formats
 *
 * Differences vs pi-cron-schedule:
 *   - Persistence is via ScheduleStore (PID-locked, session-scoped, atomic).
 *   - Scheduled agents use the ordinary background concurrency pool.
 *   - Result delivery is implicit: spawn → background completion → existing
 *     `subagent-notification` path. No new delivery code.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Cron } from "croner";
import { nanoid } from "nanoid";
import type { AgentManager } from "./agent-manager.js";
import { normalizeMaxTurns } from "./agent-runner.js";
import { resolveSpawnType } from "./agent-types.js";
import { resolveModel } from "./model-resolver.js";
import type { ScheduleStore, StoredJob } from "./schedule-store.js";
import type { IsolationMode, ScheduledSubagent, SubagentType, ThinkingLevel } from "./types.js";

// Node clamps larger delays to 1 ms. Bound input separately so a typo
// cannot leave a job armed for millennia.
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const MAX_DELAY_MS = 36_525 * 86_400_000; // 100 years
const localRuns = new Set<string>();

function validDelay(ms: number): boolean {
  return Number.isSafeInteger(ms) && ms > 0 && ms <= MAX_DELAY_MS;
}

function isLiveRun(job: StoredJob): boolean {
  const owner = job.activeRun;
  if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
  if (owner.pid === process.pid) return localRuns.has(owner.id);
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (err) {
    // Lack of permission cannot prove another scheduler has died.
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Event emitted on `pi.events` for cross-extension consumers. */
export type ScheduleChangeEvent =
  | { type: "added"; job: ScheduledSubagent }
  | { type: "removed"; jobId: string }
  | { type: "updated"; job: ScheduledSubagent }
  | { type: "fired"; jobId: string; agentId: string; name: string }
  | { type: "error"; jobId: string; error: string };

/** Params accepted at job creation — ID, timestamps, and state are derived. */
export interface NewJobInput {
  name: string;
  description: string;
  schedule: string;
  subagent_type: SubagentType;
  prompt: string;
  model?: string;
  thinking?: ThinkingLevel;
  max_turns?: number;
  isolated?: boolean;
  isolation?: IsolationMode;
}

export class SubagentScheduler {
  private jobs = new Map<string, Cron>();
  private timers = new Map<string, { timer: NodeJS.Timeout; deadline: number }>();
  private running = new Set<string>();
  private readonly stopChecks = new Set<() => void>();
  private store: ScheduleStore | undefined;
  private pi: ExtensionAPI | undefined;
  private ctx: ExtensionContext | undefined;
  private manager: AgentManager | undefined;

  /** Start the scheduler: bind to a session's store and arm enabled jobs. */
  start(pi: ExtensionAPI, ctx: ExtensionContext, manager: AgentManager, store: ScheduleStore): void {
    if (this.isActive()) this.stop();
    this.pi = pi;
    this.ctx = ctx;
    this.manager = manager;
    this.store = store;

    for (const job of store.list()) {
      if (job.lastStatus === "running" && !isLiveRun(job)) {
        // Older records have no owner. A one-shot may have crashed between
        // spawning and disabling itself. Never replay it during recovery.
        this.persist(job.id, current => {
          if (current.lastStatus !== "running" || isLiveRun(current)) return undefined;
          return {
            lastStatus: "error", activeRun: undefined, nextRun: undefined,
            enabled: current.enabled && current.scheduleType !== "once",
          };
        });
        if (job.scheduleType === "once") continue;
      }
      const current = store.get(job.id);
      if (current?.enabled) this.scheduleJob(current);
    }
  }

  /** Stop all timers; drop refs. Safe to call repeatedly. */
  stop(): void {
    for (const cron of this.jobs.values()) cron.stop();
    this.jobs.clear();
    for (const { timer } of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    // Shutdown calls abortAll() and clears the manager registry synchronously
    // after stop(). Observe the captured records then, even if their promises
    // never settle. A plain settings toggle leaves live runs to finish normally.
    // Keep checks until settlement: session_before_switch and shutdown can
    // call stop() in separate turns, with only the latter aborting the manager.
    for (const check of this.stopChecks) queueMicrotask(check);
    this.running = new Set();
    this.store = undefined;
    this.pi = undefined;
    this.ctx = undefined;
    this.manager = undefined;
  }

  /** True if start() has bound a store and the scheduler is active. */
  isActive(): boolean {
    return this.store !== undefined;
  }

  list(): ScheduledSubagent[] {
    return this.store?.list() ?? [];
  }

  /**
   * Build a `ScheduledSubagent` from user input. Validates the schedule
   * format and tags `scheduleType`. Throws on invalid input.
   */
  buildJob(input: NewJobInput): ScheduledSubagent {
    const detected = SubagentScheduler.detectSchedule(input.schedule);
    return {
      id: nanoid(10),
      name: input.name,
      description: input.description,
      schedule: detected.normalized,
      scheduleType: detected.type,
      intervalMs: detected.intervalMs,
      subagent_type: input.subagent_type,
      prompt: input.prompt,
      model: input.model,
      thinking: input.thinking,
      max_turns: input.max_turns,
      isolated: input.isolated,
      isolation: input.isolation,
      enabled: true,
      createdAt: new Date().toISOString(),
      runCount: 0,
    };
  }

  /** Add a job, persist, and arm if enabled. Returns the stored job. */
  addJob(input: NewJobInput): ScheduledSubagent {
    const store = this.requireStore();
    if (store.hasName(input.name)) {
      throw new Error(`A scheduled job named "${input.name}" already exists.`);
    }
    const job = this.buildJob(input);
    store.add(job);
    if (job.enabled) this.scheduleJob(job);
    this.emit({ type: "added", job });
    return job;
  }

  removeJob(id: string): boolean {
    const store = this.requireStore();
    if (!store.get(id)) return false;
    this.unscheduleJob(id);
    const ok = store.remove(id);
    if (ok) this.emit({ type: "removed", jobId: id });
    return ok;
  }

  /** Toggle / mutate a job. Re-arms based on the new `enabled` state. */
  updateJob(id: string, patch: Partial<ScheduledSubagent>): ScheduledSubagent | undefined {
    const store = this.requireStore();
    const updated = store.update(id, patch);
    if (!updated) return undefined;
    this.unscheduleJob(id);
    if (updated.enabled) this.scheduleJob(updated);
    this.emit({ type: "updated", job: updated });
    return updated;
  }

  /** Next-run time as ISO, or undefined if not currently armed. */
  getNextRun(jobId: string): string | undefined {
    const cron = this.jobs.get(jobId);
    if (cron) return cron.nextRun()?.toISOString();
    const timer = this.timers.get(jobId);
    return timer && new Date(timer.deadline).toISOString();
  }

  // ── Scheduling primitives ────────────────────────────────────────────

  private armTimer(id: string, deadline: number, intervalMs?: number): void {
    const delay = Math.max(1, Math.min(deadline - Date.now(), MAX_TIMER_DELAY_MS));
    const timer = setTimeout(() => {
      if (this.timers.get(id)?.timer !== timer) return;
      const now = Date.now();
      if (now < deadline) {
        this.armTimer(id, deadline, intervalMs);
        return;
      }
      this.timers.delete(id);
      // Skip missed ticks after sleep. Arm first so a synchronous cancel wins.
      if (intervalMs) this.armTimer(id, now + intervalMs, intervalMs);
      this.executeJob(id);
    }, delay);
    this.timers.set(id, { timer, deadline });
  }

  private scheduleJob(job: ScheduledSubagent): void {
    try {
      if (job.scheduleType === "interval") {
        const ms = job.intervalMs;
        if (ms === undefined || !validDelay(ms) || ms !== SubagentScheduler.parseInterval(job.schedule)) {
          throw new Error(`Invalid interval: ${job.schedule}`);
        }
        this.armTimer(job.id, Date.now() + ms, ms);
      } else if (job.scheduleType === "once") {
        const deadline = Date.parse(job.schedule);
        const delay = deadline - Date.now();
        if (delay <= 0) throw new Error(`Scheduled time ${job.schedule} is in the past`);
        if (!validDelay(delay)) throw new Error(`Invalid scheduled time: ${job.schedule}`);
        this.armTimer(job.id, deadline);
      } else {
        const cron = new Cron(job.schedule, () => this.executeJob(job.id));
        this.jobs.set(job.id, cron);
      }
    } catch (err) {
      this.persist(job.id, current => {
        if (!current.enabled || current.schedule !== job.schedule || isLiveRun(current)) return undefined;
        return { enabled: false, lastStatus: "error", nextRun: undefined };
      });
      this.emit({ type: "error", jobId: job.id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  private unscheduleJob(id: string): void {
    const cron = this.jobs.get(id);
    if (cron) {
      cron.stop();
      this.jobs.delete(id);
    }
    const entry = this.timers.get(id);
    if (entry) {
      clearTimeout(entry.timer);
      this.timers.delete(id);
    }
  }

  /**
   * Claim the job before queueing it. The timer tick returns
   * immediately so other jobs keep firing.
   */
  private executeJob(id: string): void {
    const store = this.store;
    const pi = this.pi;
    const ctx = this.ctx;
    const manager = this.manager;
    if (!store || !pi || !ctx || !manager) return;
    const job = store.get(id);
    const running = this.running;
    if (!job?.enabled || running.has(id)) return;

    const token = nanoid();
    const once = job.scheduleType === "once";
    let claimed: StoredJob | undefined;
    try {
      claimed = store.update(id, current => {
        if (!current.enabled || isLiveRun(current) || current.schedule !== job.schedule) return undefined;
        return {
          lastStatus: "running", activeRun: { pid: process.pid, id: token },
          ...(once && { enabled: false, nextRun: undefined }),
        };
      });
      if (!claimed) return;
    } catch (err) {
      // Dispatch only after a durable claim. Another process may own the same tick.
      this.emit({ type: "error", jobId: id, error: err instanceof Error ? err.message : String(err) });
      return;
    }
    localRuns.add(token);
    running.add(id);
    let checkOnStop: (() => void) | undefined;

    const finish = (status: "success" | "error", spawned = true) => {
      if (!localRuns.delete(token)) return;
      running.delete(id);
      if (checkOnStop) this.stopChecks.delete(checkOnStop);
      this.persist(id, current => {
        if (current.activeRun?.id !== token) return undefined;
        return {
          lastRun: new Date().toISOString(), lastStatus: status, activeRun: undefined,
          runCount: current.runCount + (spawned ? 1 : 0),
          nextRun: this.running === running ? this.getNextRun(id) : undefined,
        };
      }, store);
    };

    let agentId: string;
    try {
      // Resolve the model at fire time against the current registry.
      const resolvedModel = job.model ? resolveModel(job.model, ctx.modelRegistry) : undefined;
      // Re-resolve at fire time against the registry as it stands. This does not
      // reload from disk (the scheduler has no reason to rebuild process-global
      // state from a timer), so it catches changes that went through /agents or
      // an Agent call — not a file deleted directly from a shell. The catch below turns
      // this into lastStatus: "error" plus an error event, like any other
      // fire-time failure.
      const dispatch = resolveSpawnType(job.subagent_type);
      if (!dispatch.ok) throw new Error(dispatch.message);
      agentId = manager.spawn(pi, ctx, dispatch.type, job.prompt, {
        description: job.description,
        isBackground: true,
        model: typeof resolvedModel === "string" ? undefined : resolvedModel,
        maxTurns: job.max_turns,
        isolated: job.isolated,
        thinkingLevel: job.thinking,
        isolation: job.isolation,
        // A scheduled run has no tool call to build this, so without it the
        // conversation viewer shows nothing about how the job was configured.
        // The model is left out on purpose: agent-manager fills in the effective
        // one when the session reports it, and naming the pre-session pick here
        // would only be right until then.
        invocation: {
          thinking: job.thinking,
          // Normalized like the Agent tool's own snapshot: `0` means unlimited,
          // and rendering it as "max turns: 0" would read as a limit of none.
          maxTurns: normalizeMaxTurns(job.max_turns),
          isolated: job.isolated,
          runInBackground: true,
          isolation: job.isolation,
        },
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      finish("error", false);
      this.emit({ type: "error", jobId: id, error });
      return;
    }

    // Keep the record itself: dispose() can clear the manager before the
    // promise settles. Only explicit successful terminal states count.
    const record = manager.getRecord(agentId);
    const settle = () => {
      const status = (manager.getRecord(agentId) ?? record)?.status;
      finish(status === "completed" || status === "steered" ? "success" : "error");
    };
    checkOnStop = () => {
      const status = (manager.getRecord(agentId) ?? record)?.status;
      if (status !== "running" && status !== "queued") settle();
    };
    this.stopChecks.add(checkOnStop);
    // Worktree startup installs the run promise asynchronously.
    const startup = record?.startGate
      ? record.startGate.then(() => manager.awaitStartup(agentId))
      : manager.awaitStartup(agentId);
    startup
      .then(() => (manager.getRecord(agentId) ?? record)?.promise)
      .then(settle, () => finish("error"));

    this.emit({ type: "fired", jobId: id, agentId, name: job.name });
    if (once) this.emit({ type: "updated", job: claimed });
  }

  /**
   * Fire-time bookkeeping. A failed persist (e.g. the store lock is held by
   * another process) becomes an error event rather than a throw out of a timer
   * tick; the run itself is unaffected.
   */
  private persist(id: string, patch: (job: StoredJob) => Partial<StoredJob> | undefined, store = this.store): void {
    try {
      store?.update(id, patch);
    } catch (err) {
      if (store === this.store) {
        this.emit({ type: "error", jobId: id, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  private emit(event: ScheduleChangeEvent): void {
    if (this.pi) this.pi.events.emit("subagents:scheduled", event);
  }

  private requireStore(): ScheduleStore {
    if (!this.store) throw new Error("Scheduler not started — no active session.");
    return this.store;
  }

  // ── Format detection / parsers (statics — pure) ──────────────────────

  /**
   * Sniff a schedule string and tag its type. Throws on invalid input.
   * Order matters: relative ("+10m") and interval ("5m") both match digit+unit;
   * relative requires the leading "+" to disambiguate.
   */
  static detectSchedule(s: string): { type: "cron" | "once" | "interval"; intervalMs?: number; normalized: string } {
    const trimmed = s.trim();
    // "+10m" — relative one-shot
    const rel = SubagentScheduler.parseRelativeTime(trimmed);
    if (rel !== null) return { type: "once", normalized: rel };
    // "5m" — interval
    const ivl = SubagentScheduler.parseInterval(trimmed);
    if (ivl !== null) return { type: "interval", intervalMs: ivl, normalized: trimmed };
    // ISO timestamp — one-shot
    if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
      const d = new Date(trimmed);
      if (!Number.isNaN(d.getTime())) {
        const delay = d.getTime() - Date.now();
        if (delay <= 0) {
          throw new Error(`Scheduled time ${d.toISOString()} is in the past.`);
        }
        if (!validDelay(delay)) throw new Error("Scheduled time is more than 100 years away.");
        return { type: "once", normalized: d.toISOString() };
      }
    }
    // Cron — 6-field
    const cronCheck = SubagentScheduler.validateCronExpression(trimmed);
    if (cronCheck.valid) return { type: "cron", normalized: trimmed };
    throw new Error(
      `Invalid schedule "${s}". Use 6-field cron (e.g. "0 0 9 * * 1" — 9am every Monday), interval ("5m"/"1h"), or one-shot ("+10m" / ISO).`
    );
  }

  /** 6-field cron — 'second minute hour dom month dow'. */
  static validateCronExpression(expr: string): { valid: boolean; error?: string } {
    const fields = expr.trim().split(/\s+/);
    if (fields.length !== 6) {
      return {
        valid: false,
        error: `Cron must have 6 fields (second minute hour dom month dow), got ${fields.length}. Example: "0 0 9 * * 1" for 9am every Monday.`,
      };
    }
    try {
      // Croner validates by construction.
      new Cron(expr);
      return { valid: true };
    } catch (e) {
      return { valid: false, error: e instanceof Error ? e.message : "Invalid cron expression" };
    }
  }

  /** "+10s"/"+5m"/"+1h"/"+2d" → ISO timestamp. */
  static parseRelativeTime(s: string): string | null {
    if (!s.startsWith("+")) return null;
    const ms = SubagentScheduler.parseInterval(s.slice(1));
    if (ms === null) return null;
    return new Date(Date.now() + ms).toISOString();
  }

  /** "10s"/"5m"/"1h"/"2d" → milliseconds. */
  static parseInterval(s: string): number | null {
    const m = s.match(/^(\d+)(s|m|h|d)$/);
    if (!m) return null;
    const ms = Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
    return validDelay(ms) ? ms : null;
  }
}
