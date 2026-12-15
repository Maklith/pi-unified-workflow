import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const sdk = [
  process.env.PI_SDK_PATH,
  ...['1.10.0', '1.6.0'].map(version => path.join(os.homedir(), '.pi', 'agent', 'install', 'releases', version,
    'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'index.js')),
].filter(Boolean).find(candidate => existsSync(candidate));
const options = { skip: !sdk && 'Set PI_SDK_PATH to the installed Pi SDK dist/index.js' };
let SubagentScheduler, ScheduleStore;
if (sdk) {
  const core = path.join(path.dirname(path.resolve(sdk)), 'core');
  const { loadExtensions } = await import(pathToFileURL(path.join(core, 'extensions/loader.js')).href);
  const { createEventBus } = await import(pathToFileURL(path.join(core, 'event-bus.js')).href);
  const bus = createEventBus();
  bus.on('test:subagent-schedule', modules => {
    ({ SubagentScheduler, ScheduleStore } = modules);
  });
  const result = await loadExtensions([path.join(import.meta.dirname, 'fixtures/subagent-schedule.ts')], import.meta.dirname, bus);
  assert.deepEqual(result.errors, []);
  assert.ok(SubagentScheduler && ScheduleStore);
}

const start = Date.parse('2026-01-01T00:00:00Z');
const cap = 2_147_483_647;
const month = 30 * 86_400_000;
const iso = elapsed => new Date(start + elapsed).toISOString();
const input = (schedule, name = schedule) => ({ schedule, name, description: name, prompt: name, subagent_type: 'general-purpose' });

function setup(t) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-schedule-'));
  const file = path.join(cwd, 'session.json');
  const store = new ScheduleStore(file);
  const runs = [];
  const events = [];
  const records = new Map();
  const pi = { events: { emit: (_, event) => events.push(event) } };
  const manager = {
    spawn(_pi, _ctx, _type, prompt, options) {
      const run = { ...Promise.withResolvers(), prompt, options, status: 'running' };
      const id = String(runs.push(run));
      records.set(id, run);
      return id;
    },
    getRecord: id => records.get(id),
    awaitStartup: () => Promise.resolve(),
    abortAll() {
      for (const record of records.values()) if (record.status === 'running') record.status = 'stopped';
      records.clear(); // dispose drops the registry before the run promise necessarily settles
    },
  };
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: start });
  const scheduler = new SubagentScheduler();
  const bind = (target = store) => scheduler.start(pi, { cwd }, manager, target);
  bind();
  t.after(() => {
    scheduler.stop();
    rmSync(cwd, { recursive: true, force: true });
  });
  return {
    cwd, file, scheduler, store, runs, manager, events, bind,
    tick: ms => t.mock.timers.tick(ms),
    read: id => new ScheduleStore(file).get(id),
    async finish(run, status = 'completed') {
      run.status = status;
      run.resolve();
      await flush();
    },
  };
}

test('a failed claim does not dispatch and a queued run holds its slot until completion', options, async t => {
  const { store, manager, scheduler, runs, tick, finish, read } = setup(t);
  const job = scheduler.addJob(input('1s'));
  const lock = t.mock.method(store, 'update', () => { throw new Error('lock busy'); });
  tick(1000);
  assert.equal(runs.length, 0);
  lock.mock.restore();
  const gate = Promise.withResolvers();
  const spawn = manager.spawn;
  manager.spawn = (...args) => {
    const id = spawn(...args);
    Object.assign(manager.getRecord(id), { status: 'queued', startGate: gate.promise, promise: undefined });
    return id;
  };
  tick(1000);
  await flush();
  tick(1000);
  assert.equal(runs.length, 1);
  assert.equal(read(job.id).lastStatus, 'running');
  const run = runs[0];
  const done = Promise.withResolvers();
  Object.assign(run, { status: 'running', promise: done.promise, resolve: done.resolve });
  gate.resolve();
  await flush();
  await finish(run);
  assert.equal(read(job.id).lastStatus, 'success');
});

test('30-day one-shots and intervals wait for their deadlines in bounded chunks', options, async t => {
  const { scheduler, runs, tick, finish, read } = setup(t);
  const timers = t.mock.method(globalThis, 'setTimeout');
  const delays = () => timers.mock.calls.map(call => call.arguments[1]);
  const once = scheduler.addJob(input('+30d'));
  const repeating = scheduler.addJob(input('30d'));
  assert.deepEqual(delays(), [cap, cap]);
  tick(cap + 37); // even a late chunk must target the original deadline
  assert.deepEqual(delays().slice(2), [month - cap - 37, month - cap - 37]);
  assert.equal(scheduler.getNextRun(repeating.id), iso(month));
  tick(month - cap - 38);
  assert.equal(runs.length, 0);
  tick(1);
  assert.deepEqual(runs.map(run => run.prompt).sort(), ['+30d', '30d']);
  assert.ok(runs.every(run => run.options.isBackground && !run.options.bypassQueue));
  assert.equal(read(once.id).enabled, false);
  assert.equal(scheduler.getNextRun(once.id), undefined);
  await Promise.all(runs.map(run => finish(run)));
  assert.equal(read(once.id).lastStatus, 'success');
  assert.equal(read(repeating.id).nextRun, iso(2 * month));
  tick(cap);
  tick(month - cap);
  assert.equal(runs.length, 3);
  assert.equal(runs[2].prompt, '30d');
  await finish(runs[2], 'steered');
  assert.equal(read(repeating.id).runCount, 2);
  assert.equal(read(repeating.id).lastStatus, 'success');
  assert.ok(delays().every(ms => ms > 0 && ms <= cap));
});

test('cancel, disable and stop disarm pending chunks, including ISO one-shots', options, t => {
  const { scheduler, runs, tick } = setup(t);
  const once = scheduler.addJob(input(iso(month)));
  const interval = scheduler.addJob(input('30d'));
  tick(cap);
  scheduler.removeJob(once.id);
  scheduler.updateJob(interval.id, { enabled: false });
  tick(month);
  scheduler.updateJob(interval.id, { enabled: true });
  tick(cap);
  scheduler.stop();
  tick(month);
  assert.equal(runs.length, 0);
});

test('invalid durations are rejected before saving and bad stored schedules are disarmed', options, t => {
  const { scheduler, store, bind, tick, runs, read } = setup(t);
  for (const value of ['0s', '+0d', '9999999999999d', '+' + '9'.repeat(400) + 's', '9999-01-01T00:00:00Z', iso(0)]) {
    assert.throws(() => scheduler.addJob(input(value)), /schedule|past|years/i);
  }
  assert.deepEqual(store.list(), []);
  const bad = [0, -1, 0.5, null, 1e20].map((intervalMs, i) => ({
    ...scheduler.buildJob(input('30d', String(i))), intervalMs,
  }));
  for (const job of bad) store.add(job);
  bind();
  tick(5_000);
  assert.equal(runs.length, 0);
  for (const job of bad) {
    assert.equal(read(job.id).enabled, false);
    assert.equal(read(job.id).lastStatus, 'error');
    assert.equal(scheduler.getNextRun(job.id), undefined);
  }
});

test('ticks skip a busy job through startup and completion while other jobs run', options, async t => {
  const { scheduler, manager, runs, tick, finish, read } = setup(t);
  const startup = Promise.withResolvers();
  manager.awaitStartup = id => id === '1' ? startup.promise : Promise.resolve();
  const job = scheduler.addJob(input('1s'));
  scheduler.addJob(input('+2s'));
  tick(1000);
  tick(1000);
  assert.deepEqual(runs.map(run => run.prompt), ['1s', '+2s']);
  startup.resolve();
  await finish(runs[1]);
  tick(1000);
  assert.equal(runs.length, 2);
  await finish(runs[0]);
  assert.equal(read(job.id).nextRun, iso(4000));
  tick(1000);
  assert.equal(runs.length, 3);
  await finish(runs[2], 'aborted');
  assert.equal(read(job.id).lastStatus, 'error');
});

test('spawn and startup failures release the guard and a removed job stays removed', options, async t => {
  const { scheduler, manager, runs, tick, finish, read } = setup(t);
  const { spawn } = manager;
  manager.spawn = () => { throw new Error('failed spawn'); };
  const job = scheduler.addJob(input('1s'));
  tick(1000);
  assert.equal(read(job.id).lastStatus, 'error');
  manager.spawn = spawn;
  manager.awaitStartup = () => Promise.reject(new Error('failed startup'));
  tick(1000);
  await flush();
  assert.equal(read(job.id).lastStatus, 'error');
  assert.equal(read(job.id).runCount, 1);
  manager.awaitStartup = () => Promise.resolve();
  tick(1000);
  assert.equal(runs.length, 2);
  scheduler.removeJob(job.id);
  await finish(runs[1]);
  assert.equal(read(job.id), undefined);
});

test('stop followed by abortAll and disposal records interruption exactly once before settlement', options, async t => {
  const { scheduler, manager, runs, tick, read, finish } = setup(t);
  const job = scheduler.addJob(input('+1s'));
  tick(1000);
  await flush();
  scheduler.stop(); // session_before_switch
  await flush();
  assert.equal(read(job.id).lastStatus, 'running');
  scheduler.stop(); // session_shutdown
  manager.abortAll();
  await flush();
  const stopped = read(job.id);
  assert.equal(stopped.lastStatus, 'error');
  assert.equal(stopped.runCount, 1);
  assert.equal(stopped.enabled, false);
  assert.equal(stopped.activeRun, undefined);
  await finish(runs[0]);
  assert.deepEqual(read(job.id), stopped);
});

test('a plain stop lets completion update only the original session, even with reused job IDs', options, async t => {
  const { scheduler, cwd, tick, read, finish, runs, bind } = setup(t);
  const job = scheduler.addJob(input('1s'));
  tick(1000);
  scheduler.stop();
  const other = new ScheduleStore(path.join(cwd, 'other.json'));
  other.add(job);
  bind(other);
  await flush();
  assert.equal(read(job.id).lastStatus, 'running');
  tick(1000);
  await finish(runs[0]);
  assert.equal(read(job.id).lastStatus, 'success');
  assert.equal(read(job.id).nextRun, undefined);
  assert.equal(other.get(job.id).lastStatus, 'running');
  tick(1000);
  assert.equal(runs.length, 2);
  await finish(runs[1]);
});

test('cron validation leaves no timer and a busy cron skips ticks', options, async t => {
  const { scheduler, runs, tick, finish, events } = setup(t);
  const timers = t.mock.method(globalThis, 'setTimeout');
  const schedule = '* * * * * *';
  assert.equal(SubagentScheduler.validateCronExpression(schedule).valid, true);
  assert.equal(timers.mock.callCount(), 0);
  scheduler.addJob(input(schedule));
  tick(1000);
  await flush();
  tick(1000);
  assert.equal(runs.length, 1);
  await finish(runs[0]);
  tick(1000);
  assert.equal(runs.length, 2);
  await finish(runs[1]);
  assert.equal(events.filter(event => event.type === 'fired').length, 2);
});

test('a late finalizer cannot overwrite newer disk state', options, async t => {
  const { scheduler, file, runs, tick, finish, read } = setup(t);
  const job = scheduler.addJob(input('1s'));
  tick(1000);
  const newer = new ScheduleStore(file);
  newer.update(job.id, { lastStatus: 'error', runCount: 7, activeRun: undefined });
  const expected = read(job.id);
  await finish(runs[0]);
  assert.deepEqual(read(job.id), expected);
});

test('reload reconciles orphaned runs without replaying one-shots or disturbing live owners', options, async t => {
  const { scheduler, file, store, bind, read, runs, finish, tick } = setup(t);
  const live = scheduler.addJob(input('1s', 'live'));
  tick(1000);
  const orphan = { ...scheduler.buildJob(input('1s', 'orphan')), lastStatus: 'running', runCount: 2,
    activeRun: { pid: process.pid, id: 'abandoned' } };
  const once = { ...scheduler.buildJob(input('+1s')), lastStatus: 'running' };
  const disabled = { ...scheduler.buildJob(input('+2s')), lastStatus: 'running', enabled: false };
  for (const job of [orphan, once, disabled]) store.add(job);
  bind(new ScheduleStore(file));
  assert.equal(read(live.id).lastStatus, 'running');
  assert.equal(read(orphan.id).lastStatus, 'error');
  assert.equal(read(orphan.id).runCount, 2);
  for (const job of [once, disabled]) {
    assert.equal(read(job.id).lastStatus, 'error');
    assert.equal(read(job.id).enabled, false);
  }
  tick(1000);
  assert.deepEqual(runs.map(run => run.prompt), ['live', 'orphan']);
  await Promise.all(runs.map(run => finish(run)));
  tick(1000);
  assert.equal(runs.length, 4);
  await Promise.all(runs.slice(2).map(run => finish(run)));
});
