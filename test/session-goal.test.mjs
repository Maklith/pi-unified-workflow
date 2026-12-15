import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { ExternalWork } from '../coordination.ts';
import sessionGoal from '../extensions/session-goal.ts';
import { BackgroundTaskWorkAdapter, SchedulerDispatchWorkAdapter, SubagentWorkAdapter } from '../work-adapters.ts';

function setup({ entries = [], sessionId = 'session', reason = 'startup', file } = {}) {
  const handlers = new Map(), commands = new Map(), tools = new Map();
  const notices = [], sent = [], widgets = new Map();
  let idle = true, pending = false;
  const ctx = {
    model: {}, sessionManager: { getSessionId: () => sessionId, getSessionFile: () => file, getEntries: () => entries },
    isIdle: () => idle, hasPendingMessages: () => pending,
    ui: {
      notify: (text) => notices.push(text),
      setWidget(key, lines, options) {
        if (lines === undefined) widgets.delete(key);
        else widgets.set(key, { lines, placement: options.placement });
      },
    },
  };
  const emit = (name, event = {}) => (handlers.get(name) ?? []).map((handle) => handle(event, ctx));
  const pi = {
    on(name, handle) { handlers.set(name, [...(handlers.get(name) ?? []), handle]); },
    registerCommand(name, options) { commands.set(name, options.handler); },
    registerTool(tool) { tools.set(tool.name, tool.execute); },
    appendEntry(customType, data) { entries.push({ type: 'custom', customType, data }); },
    sendMessage(message, options) {
      assert.equal(idle, true);
      assert.equal(options.triggerTurn, true);
      idle = false;
      sent.push({ role: 'custom', ...message });
      emit('before_agent_start', { messageType: 'custom', message });
    },
  };
  const work = new ExternalWork(pi);
  sessionGoal(pi, work);
  emit('session_start', { reason });
  return {
    work, ctx, sent, notices, emit, entries,
    goalWidget: () => widgets.get('pi-unified-session-goal'),
    command: (name, args = '') => commands.get(name)(args, ctx),
    startTurn() { idle = false; emit('before_agent_start', { messageType: 'user' }); },
    setGoal: (text, signal) => tools.get('goal_set')('set', { text }, signal),
    resume: (signal) => tools.get('goal_resume')('resume', {}, signal),
    done: () => tools.get('goal_done')(),
    settle(aborted = false) { idle = true; emit('agent_settled', { aborted }); },
    context: (messages = sent) => emit('context', { messages })[0]?.messages ?? messages,
    setPending: (value) => { pending = value; },
  };
}

async function flushWake() {
  await Promise.resolve(); // ExternalWork releases in a microtask before scheduling the wake.
  await setImmediate();
}

const text = 'Check the regression and fix it.';

test('resends at each idle settlement, injects only the latest goal in model context, and stops on goal_done', async () => {
  const host = setup();
  await host.command('goal', text);
  await flushWake();
  assert.equal(host.sent.length, 1);
  assert.equal(host.sent[0].display, true);
  assert.equal(host.sent[0].content, 'Session goal continuation.');
  assert.ok(!JSON.stringify(host.sent).includes(text), 'persisted trigger must be inert');
  assert.ok(host.context()[0].content.includes(text));
  host.settle();
  await flushWake();
  assert.equal(host.sent.length, 2);
  assert.ok(!host.context()[0].content.includes(text));
  assert.ok(host.context()[1].content.includes(text));
  assert.match((await host.done()).content[0].text, /stopped/);
  assert.equal(host.goalWidget(), undefined);
  host.settle();
  await flushWake();
  assert.equal(host.sent.length, 2);
  assert.equal(host.context(), host.sent);
});

test('shows the current goal text above the editor and removes it when cleared', async () => {
  const host = setup();
  assert.equal(host.goalWidget(), undefined);
  const objective = '检查回归\n保留目标文本';
  await host.command('goal', objective);
  assert.deepEqual(host.goalWidget(), {
    lines: ['Goal', `└─ ${objective}`, ''],
    placement: 'aboveEditor',
  });
  await host.command('goal', 'Replacement objective');
  assert.equal(host.goalWidget().lines[1], '└─ Replacement objective');
  await host.command('goal-clear');
  assert.equal(host.goalWidget(), undefined);
  await flushWake();
  assert.equal(host.sent.length, 0);
});

test('goal_set can replace a command-set goal and continues the replacement after external work settles', async () => {
  const host = setup(), sessionId = host.ctx.sessionManager.getSessionId();
  let active = true;
  host.work.register('test-job', sessionId, () => active);
  host.startTurn();
  await host.command('goal', 'Previous user-set goal');
  assert.match((await host.setGoal(` ${text} `)).content[0].text, /goal replaced/i);
  assert.equal(host.goalWidget().lines[1], `└─ ${text}`);
  await flushWake();
  assert.equal(host.sent.length, 0, 'the creating turn is still active');
  host.settle();
  await flushWake();
  assert.equal(host.sent.length, 0, 'external work is still active');
  active = false;
  host.work.changed(sessionId);
  await flushWake();
  assert.equal(host.sent.length, 1);
  assert.equal(host.sent[0].display, true);
  assert.match(host.context()[0].content, /Check the regression/);
});

test('goal_set rejects blank or cancelled input; the creating turn can finish its own goal', async () => {
  const host = setup();
  host.startTurn();
  await assert.rejects(host.setGoal(' \n '), /must not be blank/);
  await assert.rejects(host.setGoal(text, AbortSignal.abort()), /cancelled/);
  assert.equal(host.goalWidget(), undefined);
  await host.setGoal(text);
  assert.match((await host.done()).content[0].text, /stopped/);
  assert.equal(host.goalWidget(), undefined);
  host.settle();
  await flushWake();
  assert.equal(host.sent.length, 0, 'a goal finished by its creating turn must not wake');
});

test('waits for overlapping subagent, scheduler dispatch, and background job lifecycles', async () => {
  const host = setup(), sessionId = host.ctx.sessionManager.getSessionId();
  let agentRunning = true;
  const subagent = new SubagentWorkAdapter(host.work);
  subagent.register(sessionId, { hasRunning: () => agentRunning, listAgents: () => [], isSettling: () => false });
  const scheduler = new SchedulerDispatchWorkAdapter(host.work);
  scheduler.register(sessionId);
  scheduler.dispatch(sessionId, 'dispatched-only', () => {});
  const background = new BackgroundTaskWorkAdapter(host.work);
  const task = { id: 'job', status: 'running' }, tasks = [];
  const registry = { allTasks: () => tasks };
  background.register(sessionId, registry, () => false);
  tasks.push(task);
  background.changed(sessionId);
  await host.command('goal', text);
  await flushWake();
  assert.equal(host.sent.length, 0);
  agentRunning = false;
  subagent.settled(sessionId);
  scheduler.finish(sessionId);
  await flushWake();
  assert.equal(host.sent.length, 0, 'the last job still blocks');
  host.setPending(true);
  task.status = 'completed';
  background.changed(sessionId);
  await flushWake();
  assert.equal(host.sent.length, 0, 'a queued message has priority');
  host.setPending(false);
  host.settle();
  await flushWake();
  assert.equal(host.sent.length, 1);
});

test('the final job wakes an idle goal exactly once, rechecking the gate before sending', async () => {
  const host = setup(), sessionId = host.ctx.sessionManager.getSessionId();
  let active = true;
  host.work.register('test-job', sessionId, () => active);
  await host.command('goal', text);
  await flushWake();
  assert.equal(host.sent.length, 0);
  active = false;
  host.work.changed(sessionId);
  await Promise.resolve();
  active = true;
  host.work.changed(sessionId);
  await flushWake();
  assert.equal(host.sent.length, 0, 'work started again during the wake');
  active = false;
  host.work.changed(sessionId);
  host.work.changed(sessionId);
  await flushWake();
  assert.equal(host.sent.length, 1);
});

test('a replaced goal cannot be finished by its previous run; clearing cancels a pending wake', async () => {
  const host = setup();
  await host.command('goal', text);
  await flushWake();
  await host.command('goal', 'A new objective');
  assert.match((await host.done()).content[0].text, /No goal belongs/);
  assert.equal(host.context(), host.sent);
  host.settle();
  await flushWake();
  assert.equal(host.sent.length, 2);
  assert.match(host.context().at(-1).content, /A new objective/);
  host.settle();
  await host.command('goal-clear');
  await flushWake();
  assert.equal(host.sent.length, 2);
  host.emit('session_shutdown', { reason: 'reload' });
  const restored = setup({ entries: host.entries, reason: 'reload' });
  await restored.command('goal');
  assert.match(restored.notices.at(-1), /No goal/);
  assert.equal(restored.goalWidget(), undefined);
  await flushWake();
  assert.equal(restored.sent.length, 0);
});

test('reload restores only the latest goal, cancels the old wake and waits for external work', async () => {
  const old = setup();
  await old.command('goal', 'Superseded');
  await old.setGoal(text);
  old.emit('session_shutdown', { reason: 'reload' });
  const host = setup({ entries: old.entries, reason: 'reload' });
  assert.equal(host.goalWidget().lines[1], `└─ ${text}`);
  assert.match((await host.done()).content[0].text, /No goal belongs/);
  let busy = true;
  host.work.register('job', 'session', () => busy);
  await flushWake();
  assert.equal(old.sent.length, 0);
  assert.equal(host.sent.length, 0);
  busy = false;
  host.work.changed('session');
  await flushWake();
  assert.equal(host.sent.length, 1);
  assert.ok(host.context()[0].content.includes(text));
  await host.done();
  host.emit('session_shutdown', { reason: 'reload' });
  const finished = setup({ entries: host.entries, reason: 'reload' });
  await flushWake();
  assert.equal(finished.goalWidget(), undefined);
  assert.equal(finished.sent.length, 0);
});

test('paused goals survive reload, retain their ID when resumed and do not transfer to forks', async () => {
  const old = setup();
  await old.command('goal', text);
  await flushWake();
  old.settle(true);
  old.emit('session_shutdown', { reason: 'reload' });
  const host = setup({ entries: old.entries, reason: 'reload' });
  assert.equal(host.goalWidget().lines[0], 'Goal (paused)');
  await flushWake();
  assert.equal(host.sent.length, 0);
  await host.resume();
  host.emit('session_shutdown', { reason: 'reload' });
  const fork = setup({ entries: host.entries, sessionId: 'fork', reason: 'fork' });
  const resumed = setup({ entries: host.entries, reason: 'reload' });
  await flushWake();
  assert.equal(fork.goalWidget(), undefined);
  assert.equal(fork.sent.length, 0);
  assert.equal(resumed.sent.length, 1);
  assert.equal(resumed.sent[0].details, old.sent[0].details);
});

test('saved goals are scoped to the original session file and ID and honor pause, resume and completion', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-goal-state-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  const file = join(dir, 'original.jsonl');
  const old = setup({ file });
  await old.command('goal', 'old');
  await old.setGoal(text);
  await flushWake();
  old.emit('agent_before_settle', { outcome: 'error' });
  old.settle();
  old.emit('session_shutdown', { reason: 'quit' });
  const paused = setup({ file, reason: 'resume' });
  await flushWake();
  assert.equal(paused.sent.length, 0);
  assert.deepEqual(paused.goalWidget().lines.slice(0, 2), ['Goal (paused)', `└─ ${text}`]);
  await paused.command('goal-resume');
  paused.emit('session_shutdown', { reason: 'quit' });
  const copy = setup({ file: join(dir, 'copy.jsonl') });
  const other = setup({ file, sessionId: 'another-session' });
  const restored = setup({ file });
  await flushWake();
  assert.equal(copy.goalWidget(), undefined);
  assert.equal(other.goalWidget(), undefined);
  assert.equal(restored.sent.length, 1);
  assert.equal(restored.sent[0].details, old.sent[0].details);
  assert.ok(restored.context()[0].content.includes(text));
  await restored.done();
  restored.emit('session_shutdown', { reason: 'quit' });
  const done = setup({ file });
  assert.equal(done.goalWidget(), undefined);
  await done.command('goal', 'test damaged state');
  done.emit('session_shutdown', { reason: 'quit' });
  const folder = join(dir, 'state', 'pi-unified-workflow', 'goals');
  const [snapshot] = await readdir(folder);
  await writeFile(join(folder, snapshot), '{');
  const corrupt = setup({ file });
  await flushWake();
  assert.equal(corrupt.goalWidget(), undefined);
  assert.equal(corrupt.sent.length, 0);
  assert.match(corrupt.notices.at(-1), /Could not restore/);
});

for (const state of ['abort', 'provider error']) {
  test(`/goal-resume preserves the original goal after ${state}`, async () => {
    const host = setup();
    await host.command('goal', text);
    await flushWake();
    if (state === 'provider error') host.emit('agent_before_settle', { outcome: 'error' });
    host.settle(state === 'abort');
    await flushWake();
    assert.equal(host.sent.length, 1);
    await host.command('goal');
    assert.match(host.notices.at(-1), /Paused goal/);
    assert.deepEqual(host.goalWidget().lines.slice(0, 2), ['Goal (paused)', `└─ ${text}`]);
    await host.command('goal-resume');
    assert.match(host.notices.at(-1), /goal resumed/i);
    assert.equal(host.goalWidget().lines[0], 'Goal');
    await host.command('goal-resume');
    assert.match(host.notices.at(-1), /already active/);
    await flushWake();
    assert.equal(host.sent.length, 2);
    assert.equal(host.sent[1].details, host.sent[0].details);
    assert.ok(host.context()[1].content.includes(text));
  });
}

test('goal_resume waits for settlement and external work before continuing once', async () => {
  const host = setup();
  await host.command('goal', text);
  await flushWake();
  host.settle(true);
  host.startTurn();
  await assert.rejects(host.resume(AbortSignal.abort()), /cancelled/);
  assert.equal(host.goalWidget().lines[0], 'Goal (paused)');
  assert.match((await host.resume()).content[0].text, /goal resumed/i);
  assert.match((await host.resume()).content[0].text, /already active/);
  await flushWake();
  assert.equal(host.sent.length, 1);
  let active = true;
  const sessionId = host.ctx.sessionManager.getSessionId();
  host.work.register('test-job', sessionId, () => active);
  host.settle();
  await flushWake();
  assert.equal(host.sent.length, 1);
  active = false;
  host.work.changed(sessionId);
  await flushWake();
  assert.equal(host.sent.length, 2);
  assert.equal(host.sent[1].details, host.sent[0].details);
  assert.ok(host.context()[1].content.includes(text));
  assert.match((await host.done()).content[0].text, /stopped/);
  assert.match((await host.resume()).content[0].text, /No session goal/);
  host.settle();
  await flushWake();
  assert.equal(host.sent.length, 2);
});

test('resuming a missing or cleared goal never schedules work or takes ownership of an active goal', async () => {
  const host = setup();
  await host.command('goal-resume');
  assert.match(host.notices.at(-1), /No session goal/);
  host.startTurn();
  await host.command('goal', text);
  assert.match((await host.resume()).content[0].text, /already active/);
  assert.match((await host.done()).content[0].text, /No goal belongs/);
  await host.command('goal-clear');
  assert.match((await host.resume()).content[0].text, /No session goal/);
  host.settle();
  await flushWake();
  assert.equal(host.sent.length, 0);
  host.emit('session_shutdown');
  await assert.rejects(host.resume(), /No active session/);
});
