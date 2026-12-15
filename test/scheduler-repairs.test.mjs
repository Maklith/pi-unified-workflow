import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';

const sdk = [process.env.PI_SDK_PATH, ...['1.10.0', '1.6.0'].map(version =>
  path.join(os.homedir(), '.pi/agent/install/releases', version, 'node_modules/@earendil-works/pi-coding-agent/dist/index.js'),
)].find(candidate => candidate && existsSync(candidate));
const api = {};
let root;
const env = ['HOME', 'USERPROFILE', 'PI_CODING_AGENT_DIR', 'PI_AGENT_HOME'];
const original = new Map(env.map(key => [key, process.env[key]]));
before(async () => {
  if (!sdk) return;
  root = await mkdtemp(path.join(os.tmpdir(), 'pi-scheduler-repairs-'));
  for (const key of env) process.env[key] = root;
  const { loadExtensions } = await import(pathToFileURL(path.join(path.dirname(path.resolve(sdk)), 'core/extensions/loader.js')).href);
  const result = await loadExtensions([path.join(import.meta.dirname, 'fixtures/scheduler-repairs.ts')], root);
  assert.deepEqual(result.errors, []);
  await result.extensions[0].commands.get('test-scheduler-repairs').handler('', api);
});
after(async () => {
  for (const [key, value] of original) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

function check(name, run) {
  test(name, { skip: !sdk && 'Set PI_SDK_PATH to Pi SDK dist/index.js', timeout: 10000 }, async () => {
    const dir = await mkdtemp(path.join(root, 'case-'));
    await run(dir);
  });
}
const sessionId = 'session-a';
const input = (prompt, enabled = true) => ({
  sessionId, prompt, enabled, type: 'once', schedule: new Date(Date.now() + 3600000).toISOString(),
  intervalSeconds: 3600, model: { provider: 'test', model: 'test' }, toolPolicyProfile: 'test',
});
function scheduler(dir, runner = async () => {}) {
  return new api.PersistentTaskScheduler({
    store: new api.JsonScheduledTaskStore(path.join(dir, 'tasks.json')),
    lock: new api.FileSchedulerLock(path.join(dir, 'tasks.lock')),
    scope: { sessionId }, runner,
  });
}

async function extension(dir, config = {}, id = sessionId) {
  const handlers = new Map(), tools = new Map(), commands = new Map();
  const notifications = [], messages = [];
  const dispatched = Promise.withResolvers(), unblocked = Promise.withResolvers();
  let footer;
  const ctx = { cwd: dir, model: {}, sessionManager: { getSessionId: () => id },
    ui: { setStatus(_key, value) { footer = value; }, notify: (text, level) => notifications.push({ text, level }) } };
  const pi = {
    on(name, fn) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
    registerTool(tool) { tools.set(tool.name, tool.execute); },
    registerCommand(name, command) { commands.set(name, command.handler); },
    sendUserMessage(prompt) { messages.push(prompt); dispatched.resolve(); },
  };
  const emit = async name => { for (const fn of handlers.get(name) ?? []) await fn({}, ctx); };
  const work = new api.ExternalWork(pi);
  api.schedulerExtension(pi, { dataDir: dir, ...config }, work);
  await emit('session_start');
  assert.ok(tools.has('scheduler_run_now'), JSON.stringify(notifications));
  work.onUnblocked(() => unblocked.resolve());
  return {
    messages, pending: () => work.pending(id), stop: () => emit('session_shutdown'),
    footer: () => footer, settled: () => emit('agent_settled'),
    dispatched: dispatched.promise, unblocked: unblocked.promise,
    tool: (name, args) => tools.get(`scheduler_${name}`)(name, args, undefined, undefined, ctx),
    async cron(args) {
      const before = notifications.length;
      await commands.get('cron')(args, ctx);
      assert.equal(notifications.length, before + 1);
      return notifications.at(-1);
    },
  };
}
function rejected(result, reason) {
  assert.equal(result.isError, true);
  assert.match(result.structuredContent.error, reason);
  assert.match(result.content[0].text, reason);
  assert.doesNotMatch(result.content[0].text, /Triggered/);
}
async function rejectedRun(ext, taskId, reason) {
  rejected(await ext.tool('run_now', { taskId }), reason);
  const notice = await ext.cron(`run ${taskId}`);
  assert.equal(notice.level, 'error');
  assert.match(notice.text, reason);
  assert.doesNotMatch(notice.text, /Triggered/);
}

check('standby reads stay current, refuse writes and reload again under the lock before takeover', async dir => {
  const leader = scheduler(dir), standby = scheduler(dir);
  await leader.start();
  await standby.start();
  try {
    assert.equal(standby.isActive(), false);
    assert.deepEqual(await standby.list(), []);
    const old = await leader.create(input('removed'));
    const paused = await leader.create(input('before'));
    assert.equal((await standby.get(old.id)).prompt, 'removed');
    assert.equal((await standby.status()).taskCount, 2);
    const file = path.join(dir, 'tasks.json');
    const snapshot = await readFile(file, 'utf8');
    await assert.rejects(standby.create(input('ignored')), /inactive/i);
    await assert.rejects(standby.update(old.id, { enabled: false }), /inactive/i);
    await assert.rejects(standby.delete(old.id), /inactive/i);
    await assert.rejects(standby.runNow(old.id), /inactive/i);
    assert.equal(await readFile(file, 'utf8'), snapshot);
    assert.equal(standby.hasScheduledWork(), false);
    await leader.delete(old.id);
    await leader.update(paused.id, { enabled: false, prompt: 'after' });
    const fresh = await leader.create(input('new'));
    await leader.stop();
    await standby.start();
    assert.equal(standby.isActive(), true);
    assert.equal((await standby.status()).scheduledTimerCount, 1);
    assert.equal(await standby.get(old.id), undefined);
    assert.equal((await standby.get(paused.id)).enabled, false);
    await standby.update(fresh.id, { prompt: 'owned' });
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).map(t => t.prompt), ['after', 'owned']);
  } finally { await leader.stop(); await standby.stop(); }
});

check('legacy migration requires ownership and isolates the sessions sharing one directory', async dir => {
  const key = createHash('sha256').update(sessionId).digest('hex');
  const lock = new api.FileSchedulerLock(path.join(dir, `scheduler-${key}.lock`));
  const target = path.join(dir, `tasks-${key}.json`);
  const legacy = [sessionId, 'session-b'].map(id => ({ ...input(id, false), sessionId: id, id, runCount: 0 }));
  await writeFile(path.join(dir, 'tasks.json'), JSON.stringify(legacy));
  assert.ok(lock.acquire());
  const standby = await extension(dir);
  try {
    assert.match(standby.footer(), /standby/i);
    rejected(await standby.tool('create', input('standby')), /inactive/i);
    await rejectedRun(standby, sessionId, /inactive/i);
    assert.equal((await standby.cron(`delete ${sessionId}`)).level, 'error');
    assert.equal(existsSync(target), false);
  } finally { await standby.stop(); lock.release(); }
  const a = await extension(dir), b = await extension(dir, {}, 'session-b');
  try {
    assert.deepEqual(JSON.parse(await readFile(target, 'utf8')).map(t => t.id), [sessionId]);
    assert.deepEqual((await b.tool('list', {})).details.tasks.map(t => t.id), ['session-b']);
    await rejectedRun(a, 'session-b', /not found/i);
    assert.deepEqual(a.messages, []);
    assert.deepEqual(b.messages, []);
  } finally { await a.stop(); await b.stop(); }
});

check('disabled and stopped manual runs fail without dispatch, history changes or a Goal blocker', async dir => {
  const calls = [];
  const instance = scheduler(dir, async task => { calls.push(task.id); });
  await instance.start();
  const ext = await extension(dir, { scheduler: instance });
  try {
    const task = await instance.create(input('paused', false));
    await assert.rejects(instance.runNow(task.id), /disabled/i);
    await rejectedRun(ext, task.id, /disabled/i);
    assert.deepEqual(await instance.get(task.id), task);
    assert.equal(ext.pending(), false);
    await instance.stop();
    await rejectedRun(ext, task.id, /inactive/i);
    assert.deepEqual(calls, []);
  } finally { await ext.stop(); await instance.stop(); }
});

check('unreadable takeover data releases the lock and never activates a cached timer', async dir => {
  const leader = scheduler(dir), standby = scheduler(dir);
  const file = path.join(dir, 'tasks.json');
  await leader.start();
  await leader.create(input('cached'));
  await standby.start();
  assert.equal((await standby.list()).length, 1);
  await leader.stop();
  await writeFile(file, '{broken');
  try {
    await assert.rejects(standby.start(), /backup/i);
    assert.equal(standby.isActive(), false);
    assert.equal(standby.hasScheduledWork(), false);
    assert.equal(existsSync(path.join(dir, 'tasks.lock')), false);
    assert.equal(await readFile(file, 'utf8'), '{broken');
  } finally { await writeFile(file, '[]'); await standby.stop(); }
});

check('successful manual dispatch holds Goal through scheduled turn settlement', async dir => {
  const ext = await extension(dir);
  try {
    const { task } = (await ext.tool('create', input('manual'))).details;
    const notice = await ext.cron(`run ${task.id}`);
    assert.equal(notice.level, 'info');
    assert.match(notice.text, /^Triggered:/);
    await ext.dispatched;
    assert.deepEqual(ext.messages, ['manual']);
    assert.equal(ext.pending(), true);
    await ext.settled();
    await ext.unblocked;
    assert.equal(ext.pending(), false);
    const stored = (await ext.tool('get', { taskId: task.id })).details.task;
    assert.equal(stored.enabled, false);
    assert.equal(stored.runCount, 1);
  } finally { await ext.stop(); }
});

check('one concurrent manual claim wins, and late completion cannot overwrite a new owner', async dir => {
  const started = Promise.withResolvers(), finish = Promise.withResolvers(), settled = Promise.withResolvers();
  let runs = 0;
  const leader = scheduler(dir, async () => { runs++; started.resolve(); await finish.promise; });
  const standby = scheduler(dir);
  await leader.start();
  const ext = await extension(dir, { scheduler: leader });
  try {
    const task = await leader.create(input('busy'));
    const results = await Promise.all([1, 2].map(() => ext.tool('run_now', { taskId: task.id })));
    assert.equal(results.filter(r => !r.isError).length, 1);
    assert.match(results.find(r => !r.isError).content[0].text, /^Triggered:/);
    rejected(results.find(r => r.isError), /already running/i);
    await started.promise;
    await rejectedRun(ext, task.id, /already running/i);
    assert.equal(runs, 1);
    await leader.stop();
    assert.equal(ext.pending(), true);
    leader.onWorkChanged(() => { if (!leader.hasScheduledWork()) settled.resolve(); });
    await standby.start();
    await standby.update(task.id, { prompt: 'new owner', enabled: false });
    finish.resolve();
    await settled.promise;
    assert.equal(ext.pending(), false);
    const [stored] = JSON.parse(await readFile(path.join(dir, 'tasks.json'), 'utf8'));
    assert.equal(stored.prompt, 'new owner');
    assert.equal(stored.lastStatus, 'error');
    assert.equal(stored.enabled, false);
  } finally { finish.resolve(); await ext.stop(); await leader.stop(); await standby.stop(); }
});
