import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ExternalWork, runIfExternalWorkClear } from '../coordination.ts';
import {
  BackgroundTaskWorkAdapter,
  SchedulerDispatchWorkAdapter,
  SubagentWorkAdapter,
} from '../work-adapters.ts';

function setup(sessionId = 'goal-session') {
  const handlers = new Map();
  const pi = { on: (event, handler) => handlers.set(event, handler) };
  const externalWork = new ExternalWork(pi);
  const ctx = { sessionManager: { getSessionId: () => sessionId } };
  handlers.get('session_start')({}, ctx);
  return { externalWork, sessionId, handlers, ctx };
}

function continuation(externalWork, sessionId) {
  let queued = 0;
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  const attempt = () => runIfExternalWorkClear(externalWork, sessionId, () => {
    queued += 1;
    release();
    return queued;
  });
  const unsubscribe = externalWork.onUnblocked((id) => {
    if (id === sessionId) attempt();
  });
  return { attempt, released, unsubscribe, count: () => queued };
}

function subagentSource(externalWork, sessionId, initial = false) {
  let active = initial;
  const adapter = new SubagentWorkAdapter(externalWork);
  adapter.register(sessionId, {
    hasRunning: () => active,
    listAgents: () => active ? [{ id: 'agent-1' }] : [],
    isSettling: () => active,
  });
  return {
    start() { active = true; adapter.started(sessionId); },
    settle() { active = false; adapter.settled(sessionId); },
  };
}

test('Goal waits until the final background batch leaves the notification queue', async () => {
  const { externalWork, sessionId } = setup();
  const adapter = new BackgroundTaskWorkAdapter(externalWork);
  let pending = true;
  const registry = { allTasks: () => [], hasPendingNotifications: () => pending };
  adapter.register(sessionId, registry, () => false);
  const goal = continuation(externalWork, sessionId);
  assert.equal(goal.attempt().ran, false);
  pending = false;
  adapter.changed(sessionId);
  await goal.released;
  assert.equal(goal.count(), 1);
  goal.unsubscribe();
});

function backgroundSource(externalWork, sessionId, tasks = []) {
  const adapter = new BackgroundTaskWorkAdapter(externalWork);
  const registry = { allTasks: () => tasks, hasPendingAdmissions: () => registry.admitting, admitting: false };
  adapter.register(sessionId, registry, () => false);
  return {
    tasks, registry, adapter,
    start(task) { tasks.push(task); adapter.changed(sessionId); },
    settle(task) { task.status = 'completed'; adapter.changed(sessionId); },
  };
}

test('background work is local to each activation even with reused IDs and reload imports', () => {
  const a = setup('a'), b = setup('b');
  const imported = { id: 'same-id', status: 'running' };
  const first = backgroundSource(a.externalWork, 'a', [imported]);
  const second = backgroundSource(b.externalWork, 'b');
  assert.equal(a.externalWork.pending('a'), true);
  assert.equal(b.externalWork.pending('b'), false);
  const other = { ...imported };
  second.start(other);
  second.settle(other);
  assert.equal(a.externalWork.pending('a'), true);
  first.settle(imported);
  assert.equal(a.externalWork.pending('a'), false);
});

function schedulerSource(externalWork, sessionId) {
  const adapter = new SchedulerDispatchWorkAdapter(externalWork);
  let armed = false;
  adapter.register(sessionId, () => armed);
  return {
    adapter,
    setArmed(value) { armed = value; adapter.changed(sessionId); },
    start(taskId = 'scheduled-run') { adapter.dispatch(sessionId, taskId, () => {}); },
    settle() { adapter.finish(sessionId); },
  };
}

for (const source of ['subagent', 'background task', 'scheduler dispatch']) {
  test(`Goal continuation waits for the ${source} lifecycle to settle`, async () => {
    const { externalWork, sessionId } = setup();
    const continuationGate = continuation(externalWork, sessionId);
    let settle;
    if (source === 'subagent') {
      const work = subagentSource(externalWork, sessionId);
      work.start();
      settle = () => work.settle();
    } else if (source === 'background task') {
      const work = backgroundSource(externalWork, sessionId);
      const task = { id: 'background-1', status: 'running' };
      await work.start(task);
      settle = () => work.settle(task);
    } else {
      const work = schedulerSource(externalWork, sessionId);
      work.start();
      settle = () => work.settle();
    }

    assert.deepEqual(continuationGate.attempt(), { ran: false });
    assert.equal(continuationGate.count(), 0);
    settle();
    await continuationGate.released;
    assert.equal(continuationGate.count(), 1);
    continuationGate.unsubscribe();
  });
}

test('Goal stays blocked from a waiting schedule through its dispatched turn', async () => {
  const { externalWork, sessionId } = setup();
  const gate = continuation(externalWork, sessionId);
  const work = schedulerSource(externalWork, sessionId);

  work.setArmed(true);
  assert.deepEqual(gate.attempt(), { ran: false });
  work.start();
  work.setArmed(false);
  await Promise.resolve();
  assert.equal(gate.count(), 0, 'settling the timer must not release its dispatched turn');
  assert.deepEqual(gate.attempt(), { ran: false });
  work.settle();
  await gate.released;
  assert.equal(gate.count(), 1);
  gate.unsubscribe();
});

test('cancelling a waiting schedule releases Goal without a dispatch', async () => {
  const { externalWork, sessionId } = setup();
  const gate = continuation(externalWork, sessionId);
  const work = schedulerSource(externalWork, sessionId);
  work.setArmed(true);
  assert.deepEqual(gate.attempt(), { ran: false });
  work.setArmed(false);
  await gate.released;
  assert.equal(gate.count(), 1);
  gate.unsubscribe();
});

test('overlapping adapter lifecycles block until the last one settles and release once', async () => {
  const { externalWork, sessionId } = setup();
  const continuationGate = continuation(externalWork, sessionId);
  const subagents = subagentSource(externalWork, sessionId);
  const background = backgroundSource(externalWork, sessionId);
  const scheduler = schedulerSource(externalWork, sessionId);
  const task = { id: 'background-overlap', status: 'running' };

  subagents.start();
  await background.start(task);
  scheduler.start('scheduler-overlap');
  assert.deepEqual(continuationGate.attempt(), { ran: false });

  subagents.settle();
  assert.equal(continuationGate.count(), 0);
  assert.deepEqual(continuationGate.attempt(), { ran: false });

  background.settle(task);
  assert.equal(continuationGate.count(), 0);
  assert.deepEqual(continuationGate.attempt(), { ran: false });

  scheduler.settle();
  await continuationGate.released;
  assert.equal(continuationGate.count(), 1);

  subagents.settle();
  background.settle(task);
  scheduler.settle();
  assert.equal(continuationGate.count(), 1, 'duplicate lifecycle notifications cannot enqueue again');
  continuationGate.unsubscribe();
});

test('background admission remains a blocker until startup resolves', async () => {
  const { externalWork, sessionId } = setup();
  const continuationGate = continuation(externalWork, sessionId);
  const work = backgroundSource(externalWork, sessionId);
  work.registry.admitting = true;
  work.adapter.changed(sessionId);
  assert.deepEqual(continuationGate.attempt(), { ran: false });
  const task = { id: 'admitted-task', status: 'running' };
  work.start(task);
  work.registry.admitting = false;
  work.adapter.changed(sessionId);
  assert.deepEqual(continuationGate.attempt(), { ran: false });

  work.settle(task);
  await continuationGate.released;
  assert.equal(continuationGate.count(), 1);
  continuationGate.unsubscribe();
});

test('external-work state is isolated to its owning session', () => {
  const { externalWork, sessionId, handlers } = setup();
  const work = subagentSource(externalWork, sessionId, true);
  assert.equal(externalWork.pending(sessionId), true);

  const otherId = 'different-session';
  const otherCtx = { sessionManager: { getSessionId: () => otherId } };
  handlers.get('session_start')({}, otherCtx);

  assert.equal(externalWork.pending(sessionId), false);
  assert.equal(externalWork.pending(otherId), false);
  work.settle();
});
