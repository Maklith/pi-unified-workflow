import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { type ExternalWork, runIfExternalWorkClear } from '../coordination.ts';
import type { WorkflowPanel } from '../workflow-panel.ts';
import { workflowAgentDir, writePrivateJson } from '../unified-config.ts';

const WAKE = 'pi-unified-session-goal';
const STATE = `${WAKE}-state`;
type Goal = Readonly<{ id: string; text: string; paused: boolean }>;

// A copied/imported transcript must not be able to authorize an automatic model run.
function goalFile(ctx: ExtensionContext): string | undefined {
  const file = ctx.sessionManager.getSessionFile();
  if (!file) return undefined;
  const path = resolve(file);
  const key = createHash('sha256').update(process.platform === 'win32' ? path.toLowerCase() : path)
    .update('\0').update(ctx.sessionManager.getSessionId()).digest('hex');
  return join(workflowAgentDir(), 'state', 'pi-unified-workflow', 'goals', `${key}.json`);
}

function restoreGoal(ctx: ExtensionContext, file: string | undefined): Goal | undefined {
  let data: unknown;
  if (file) {
    try {
      data = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  } else {
    // --no-session keeps its entries in memory across /reload, never on disk.
    const entry = ctx.sessionManager.getEntries().findLast(e => e.type === 'custom' && e.customType === STATE);
    if (entry?.type !== 'custom') return undefined;
    data = entry.data;
  }
  const state = data as { sessionId?: unknown; goal?: Partial<Goal> | null } | null;
  if (!state || state.sessionId !== ctx.sessionManager.getSessionId() || state.goal === null) return undefined;
  const saved = state.goal;
  if (!saved || typeof saved.id !== 'string' || !saved.id.trim() || typeof saved.text !== 'string' ||
      !saved.text.trim() || typeof saved.paused !== 'boolean') throw new Error('Invalid saved session goal.');
  return { id: saved.id, text: saved.text, paused: saved.paused };
}

export default function sessionGoal(pi: ExtensionAPI, work: ExternalWork, panel?: WorkflowPanel): void {
  let session: ExtensionContext | undefined;
  let file: string | undefined;
  let goal: Goal | undefined;
  let runGoal: Goal | undefined;
  let wake: ReturnType<typeof setImmediate> | undefined;

  function updateWidget(): void {
    if (panel?.enabled) return panel.set('goal', goal);
    session?.ui.setWidget(WAKE, goal ? [goal.paused ? 'Goal (paused)' : 'Goal', `└─ ${goal.text}`, ''] : undefined,
      { placement: 'aboveEditor' });
  }

  function wakeWhenIdle(): void {
    if (!goal || goal.paused || wake) return;
    // Let settlement hooks and job notifications enqueue their work first; check again at dispatch.
    wake = setImmediate(() => {
      wake = undefined;
      if (!goal || goal.paused || !session?.model || !session.isIdle() || session.hasPendingMessages()) return;
      const id = goal.id;
      runIfExternalWorkClear(work, session.sessionManager.getSessionId(), () => {
        // Show the wake-up in chat; only the context hook supplies the in-memory objective.
        pi.sendMessage({ customType: WAKE, content: 'Session goal continuation.', details: id, display: true },
          { triggerTurn: true, deliverAs: 'followUp' });
      });
    });
  }

  function saveGoal(next: Goal | undefined): void {
    if (!session) throw new Error('No active session.');
    const state = { sessionId: session.sessionManager.getSessionId(), goal: next ?? null };
    try {
      if (!file) pi.appendEntry(STATE, state);
      else if (next) writePrivateJson(file, state);
      else rmSync(file, { force: true });
    } catch (error) {
      // Never keep running after a failed pause/clear or run an unsaved replacement.
      if (goal) goal = { ...goal, paused: true };
      updateWidget();
      throw new Error(`Could not save session goal; the old goal may return on reload: ${error}`);
    }
    goal = next;
    updateWidget();
    wakeWhenIdle();
  }

  function startGoal(text: string): Goal {
    const next = { id: randomUUID(), text, paused: false };
    saveGoal(next);
    return next;
  }

  function pause(): void {
    if (!goal || goal.paused) return;
    saveGoal({ ...goal, paused: true });
  }

  function resumeGoal(): string {
    if (!goal) return 'No session goal to resume.';
    if (!goal.paused) return 'Session goal is already active.';
    saveGoal({ ...goal, paused: false });
    return 'Session goal resumed. It will continue when idle and external work has settled.';
  }

  pi.on('session_start', (_event, ctx) => {
    session = ctx;
    file = goalFile(ctx);
    try {
      goal = restoreGoal(ctx, file);
    } catch (error) {
      goal = undefined;
      ctx.ui.notify(`Could not restore session goal: ${error}`, 'error');
    }
    updateWidget();
    wakeWhenIdle();
  });
  pi.on('session_shutdown', () => {
    if (wake) clearImmediate(wake);
    goal = undefined;
    updateWidget();
    wake = session = file = runGoal = undefined;
  });
  work.onUnblocked(wakeWhenIdle);
  pi.on('model_select', wakeWhenIdle);
  pi.on('before_agent_start', (event) => {
    runGoal = goal && !goal.paused && event.messageType === 'custom' &&
      event.message.customType === WAKE && event.message.details === goal.id ? goal : undefined;
  });
  pi.on('context', (event) => {
    if (!runGoal || runGoal !== goal || runGoal.paused) return;
    const i = event.messages.findLastIndex((message) => message.role === 'custom' &&
      message.customType === WAKE && message.details === runGoal?.id);
    const marker = event.messages[i];
    if (marker?.role !== 'custom') return;
    const messages = [...event.messages];
    messages[i] = { ...marker, content: `Continue working on this session goal:\n\n${runGoal.text}\n\nCall goal_done when the goal is complete or cannot proceed without the user. If tasks are running or a scheduled prompt is still pending, end the turn instead of polling; the goal will be sent again when idle and external work has settled.` };
    return { messages };
  });
  pi.on('agent_before_settle', (event) => { if (event.outcome === 'error') pause(); });
  pi.on('agent_settled', (event) => {
    runGoal = undefined;
    if (event.aborted) pause();
    else wakeWhenIdle();
  });

  pi.registerCommand('goal', {
    description: 'Set or replace this session’s goal: /goal <text>. Without text, show the goal.',
    handler: async (args, ctx) => {
      const text = args.trim();
      if (!text) {
        ctx.ui.notify(goal ? `${goal.paused ? 'Paused goal' : 'Goal'}: ${goal.text}` : 'No goal. Use /goal <text>.', 'info');
        return;
      }
      startGoal(text);
    },
  });
  pi.registerCommand('goal-resume', {
    description: 'Resume the paused goal in this session without retyping it.',
    handler: async (_args, ctx) => {
      ctx.ui.notify(resumeGoal(), 'info');
    },
  });
  pi.registerCommand('goal-clear', {
    description: 'Clear the current session’s goal and stop automatic continuation.',
    handler: async (_args, ctx) => {
      saveGoal(undefined);
      ctx.ui.notify('Session goal cleared.', 'info');
    },
  });
  pi.registerTool({
    name: 'goal_set',
    label: 'Set session goal',
    description: 'Create or replace the visible session goal that automatically continues when the session is idle and external work has settled. Use only when automatic continuation is intended, not as a todo list.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', minLength: 1, description: 'The objective to continue working on across turns.' } },
      required: ['text'],
      additionalProperties: false,
    },
    async execute(_id, params, signal) {
      if (signal?.aborted) throw new Error('Goal creation cancelled.');
      if (!session) throw new Error('No active session.');
      const text = typeof params.text === 'string' ? params.text.trim() : '';
      if (!text) throw new Error('Goal text must not be blank.');
      // Let the creating turn finish its own goal without forcing another model run.
      const replacing = goal !== undefined;
      runGoal = startGoal(text);
      return { content: [{ type: 'text', text: replacing ? 'Session goal replaced. It will continue when idle; call goal_done when complete or blocked on user input.' : 'Session goal set. It will continue when idle; call goal_done when complete or blocked on user input.' }], details: undefined };
    },
  });
  pi.registerTool({
    name: 'goal_resume',
    label: 'Resume session goal',
    description: 'Resume automatic continuation of the paused goal in this session when the user asks to continue it. The goal will run after this turn and external work settle.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_id, _params, signal) {
      if (signal?.aborted) throw new Error('Goal resumption cancelled.');
      if (!session) throw new Error('No active session.');
      return { content: [{ type: 'text', text: resumeGoal() }], details: undefined };
    },
  });
  pi.registerTool({
    name: 'goal_done',
    label: 'Stop session goal',
    description: 'Stop automatic repeats of the goal for this run. Use only when it is complete or genuinely blocked on user input, then report the result.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const current = goal && goal === runGoal;
      if (current) saveGoal(undefined);
      return { content: [{ type: 'text', text: current ? 'Session goal stopped.' : 'No goal belongs to this run.' }], details: undefined };
    },
  });
}
