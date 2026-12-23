import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { setImmediate as nextTick } from 'node:timers/promises';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { test } from 'node:test';

const sdkCandidates = [
  process.env.PI_SDK_PATH,
  ...['1.10.0', '1.6.0'].map(version => path.join(os.homedir(), '.pi', 'agent', 'install', 'releases', version, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'index.js')),
].filter(Boolean);
const packageRoot = path.resolve(import.meta.dirname, '..');
const sdkEntry = sdkCandidates.find((candidate) => existsSync(candidate));
test('unified extension starts and lazily imports the background task manager', {
  skip: !sdkEntry && 'Set PI_SDK_PATH to the installed Pi SDK dist/index.js',
}, async () => {
  const sdkRoot = path.dirname(path.dirname(path.resolve(sdkEntry)));
  const loaderUrl = pathToFileURL(path.join(sdkRoot, 'dist', 'core', 'extensions', 'loader.js')).href;
  const { loadExtensions } = await import(loaderUrl);
  const extensionPaths = [
    path.join(packageRoot, 'extensions', 'index.ts'),
    path.join(packageRoot, 'test', 'fixtures', 'background-lazy-import.ts'),
  ];
  const result = await loadExtensions(extensionPaths, process.cwd());
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors, null, 2));
  assert.equal(result.extensions.length, extensionPaths.length);
  await result.extensions[1].commands.get('test-background-core').handler('');
  const extension = result.extensions[0];
  assert.deepEqual([...extension.commands.keys()].filter((name) => /^goal(?:-|$)/.test(name)).sort(), ['goal', 'goal-clear', 'goal-resume']);
  assert.deepEqual([...extension.tools.keys()].filter((name) => /(?:^|_)goal(?:_|$)/.test(name)).sort(), ['goal_done', 'goal_resume', 'goal_set']);
  assert.deepEqual(extension.tools.get('goal_resume').definition.parameters.properties, {});
  assert.deepEqual(extension.tools.get('goal_set').definition.parameters.required, ['text']);
  assert.ok(extension.commands.has('workflow'));
  assert.equal(extension.commands.has('bg-update'), false);
  assert.ok(extension.tools.get('bg_run').definition.promptGuidelines.some(line => line.includes('activation shell policy')));
  const agent = extension.tools.get('Agent').definition;
  const theme = { fg: (_, s) => s, bold: s => s };
  const context = { state: {} };
  const title = agent.renderCall({ description: 'Agent preview' }, theme, context);
  const card = agent.renderResult({ content: [], details: { status: 'background', agentId: 'preview-id' } }, {}, theme, context);
  assert.equal(context.state.agentId, 'preview-id');
  for (const component of [title, card]) {
    assert.equal(typeof component.handleMouse, 'function');
    // History without a retained live session falls through to Pi's expand gesture.
    assert.equal(component.handleMouse({ type: 'click', button: 'left' }), undefined);
  }
  const workflow = extension.tools.get('SubagentWorkflow');
  assert.ok(workflow, 'removing the skill must not remove the workflow tool');
  assert.doesNotMatch(workflow.definition.description, /workflow-authoring|SKILL\.md/);
});

test('unified panel handles narrow terminals, session changes and agent navigation', {
  skip: !sdkEntry && 'Set PI_SDK_PATH to the installed Pi SDK dist/index.js',
}, async () => {
  const sdk = path.dirname(path.resolve(sdkEntry));
  const { loadExtensions } = await import(pathToFileURL(path.join(sdk, 'core/extensions/loader.js')).href);
  const result = await loadExtensions([path.join(packageRoot, 'test/fixtures/workflow-panel.ts')], process.cwd());
  assert.deepEqual(result.errors, []);
  await result.extensions[0].commands.get('test-panel').handler('');
});

test('real Pi session merges scheduler, jobs, todos and goals across reload', {
  skip: !sdkEntry && 'Set PI_SDK_PATH to the installed Pi SDK dist/index.js',
}, async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'pi-panel-session-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5 }));
  const env = { ...process.env, PI_CODING_AGENT_DIR: cwd, PI_OFFLINE: '1' };
  await promisify(execFile)(process.execPath, [path.join(packageRoot, 'test/fixtures/panel-session.mjs'),
    path.resolve(sdkEntry), path.join(packageRoot, 'extensions/index.ts')], { cwd, env, timeout: 25000 });
});

test('Pi restores the goal on reload and across processes, but not after clear', {
  skip: !sdkEntry && 'Set PI_SDK_PATH to the installed Pi SDK dist/index.js',
}, async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'pi-goal-restart-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5 }));
  const fixture = path.join(packageRoot, 'test', 'fixtures', 'goal-restart.mjs');
  const env = { ...process.env, PI_CODING_AGENT_DIR: cwd, PI_CODING_AGENT_SESSION_DIR: path.join(cwd, 'sessions') };
  for (const phase of ['set', 'clear', 'check']) {
    await promisify(execFile)(process.execPath, [fixture, path.resolve(sdkEntry), phase], { cwd, env, timeout: 20000 });
  }
});

test('the real scheduler blocks Goal from timer creation through scheduled turn settlement', {
  skip: !sdkEntry && 'Set PI_SDK_PATH to the installed Pi SDK dist/index.js',
}, async () => {
  const sdkRoot = path.dirname(path.dirname(path.resolve(sdkEntry)));
  const loaderUrl = pathToFileURL(path.join(sdkRoot, 'dist', 'core', 'extensions', 'loader.js')).href;
  const { loadExtensions } = await import(loaderUrl);
  const result = await loadExtensions([path.join(packageRoot, 'test', 'fixtures', 'scheduler-goal-integration.ts')], process.cwd());
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors, null, 2));
  await result.extensions[0].commands.get('test-scheduler-goal').handler('');
});

test('real bg_run jobs publish individual terminal events and steer batches before agent_end', {
  skip: !sdkEntry && 'Set PI_SDK_PATH to the installed Pi SDK dist/index.js',
  timeout: 15000,
}, async t => {
  const sdk = path.dirname(path.resolve(sdkEntry));
  const { loadExtensions } = await import(pathToFileURL(path.join(sdk, 'core/extensions/loader.js')).href);
  const { createEventBus } = await import(pathToFileURL(path.join(sdk, 'core/event-bus.js')).href);
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'pi-bg-batch-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5 }));
  const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => 'bg-batch-test' } };
  const bus = createEventBus();
  const sent = [];
  const result = await loadExtensions([path.join(packageRoot, 'vendor/background/src/extension.ts')], cwd, bus);
  assert.deepEqual(result.errors, []);
  const delivered = Promise.withResolvers();
  result.runtime.sendMessage = (message, options) => {
    sent.push({ message, options });
    if (sent.flatMap(({ message: m }) => m.details.tasks ?? [m.details]).length === 5) delivered.resolve();
  };
  const ext = result.extensions[0];
  let active = [...ext.tools.keys()];
  result.runtime.getActiveTools = () => active;
  result.runtime.setActiveTools = tools => { active = tools; };
  const emit = async (type, fields = {}) => {
    for (const handler of ext.handlers.get(type) ?? []) await handler({ type, ...fields }, ctx);
  };
  const execute = (name, args) => ext.tools.get(name).definition.execute(name, args, undefined, undefined, ctx);
  const events = [];
  const done = Promise.withResolvers();
  bus.on('pi-background-tasks:terminal:v1', ({ task }) => {
    events.push(task);
    if (events.length === 6) done.resolve();
  });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(String(url));
    throw new Error('Unexpected network request during task startup');
  });
  try {
    await emit('session_start', { reason: 'startup' });
    assert.deepEqual(requests, []);
    await emit('agent_start');
    await Promise.all(Array.from({ length: 6 }, (_, i) => execute('bg_run', {
      command: i === 4 ? 'node -e "process.exit(7)"' : 'echo finished',
      name: `job ${i}`, isAgent: false, notifyOnCompletion: i !== 5,
    })));
    await done.promise;
    await delivered.promise; // no agent_end required, even on a slow machine with multiple windows
    const count = sent.length;
    await emit('agent_end', { messages: [] });
    await nextTick();
    assert.equal(sent.length, count);
    const records = sent.flatMap(({ message, options }) => {
      assert.deepEqual(options, { deliverAs: 'steer', triggerTurn: true });
      assert.equal(message.customType, 'background-task-notification');
      const tasks = message.details.tasks ?? [message.details];
      assert.equal(message.content.match(/<background-task-notification>/g).length, tasks.length);
      return tasks;
    });
    assert.deepEqual(records.map(task => task.id), events.filter(task => task.notifyOnCompletion).map(task => task.id));
    const xml = sent.map(({ message }) => message.content).join('\n');
    assert.match(xml, /<exit-code>7<\/exit-code>/);
    assert.ok(!xml.includes('job 5'));
    assert.ok((await execute('bg_status', {})).details.tasks.every(task => task.notified === task.notifyOnCompletion));
    const renderer = ext.messageRenderers.get('background-task-notification');
    const render = expanded => renderer({ details: { tasks: records } }, { expanded }, { fg: (_, text) => text }).render(300).join('\n');
    assert.match(render(false), /5 tasks finished/);
    assert.match(render(false), /\[bg failed\] job 4/);
    assert.doesNotMatch(render(false), /Output:/);
    assert.equal(render(true).match(/Output:/g).length, 5);
    assert.deepEqual(requests, []);
  } finally {
    await emit('session_shutdown', { reason: 'quit' });
  }
  for (const task of events) {
    const file = path.resolve(cwd, task.outputPath.replace(/\.output$/, '.json'));
    const persisted = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(persisted.notified, task.notifyOnCompletion, task.id);
  }
});

test('EventBus run and host rerun both block Goal until their work settles', {
  skip: !sdkEntry && 'Set PI_SDK_PATH to the installed Pi SDK dist/index.js', timeout: 20000,
}, async t => {
  const sdk = path.dirname(path.resolve(sdkEntry));
  const { loadExtensions } = await import(pathToFileURL(path.join(sdk, 'core/extensions/loader.js')).href);
  const { createEventBus } = await import(pathToFileURL(path.join(sdk, 'core/event-bus.js')).href);
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'pi-bg-gate-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5 }));
  const bus = createEventBus();
  const result = await loadExtensions([path.join(packageRoot, 'test/fixtures/background-activity.ts')], cwd, bus);
  assert.deepEqual(result.errors, []);
  const ext = result.extensions[0];
  const delivered = Promise.withResolvers();
  result.runtime.getActiveTools = () => [...ext.tools.keys()];
  result.runtime.setActiveTools = () => {};
  result.runtime.sendMessage = (_, options) => delivered.resolve(options);
  let pending;
  const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => 'bg-gate' }, ui: { notify: value => { pending = value; } } };
  const check = async expected => {
    await ext.commands.get('test-pending').handler('', ctx);
    assert.equal(pending, String(expected));
  };
  const emit = async (type, reason) => {
    for (const fn of ext.handlers.get(type) ?? []) await fn({ type, reason }, ctx);
  };
  const request = async (operation, payload) => {
    const host = operation !== 'run';
    const prefix = 'pi-background-tasks:' + (host ? 'host:' : '');
    const response = Promise.withResolvers();
    const off = bus.on(prefix + 'response:v1', frame => response.resolve(frame));
    bus.emit(prefix + 'request:v1', {
      schema_version: `pi-background-tasks.${host ? 'host' : 'extension'}-request.v1`,
      request_id: operation, operation, payload,
    });
    const frame = await response.promise;
    off();
    assert.equal(frame.ok, true, JSON.stringify(frame.error));
    return frame.result;
  };
  try {
    await emit('session_start', 'startup');
    await check(false);
    const terminal = Promise.withResolvers();
    bus.on('pi-background-tasks:terminal:v1', terminal.resolve);
    const first = request('run', { name: 'via-api', command: 'node -e "setTimeout(()=>{},350)"', isAgent: false, notifyOnCompletion: false, triggerOnCompletion: false });
    await check(true);
    const task = await first;
    await check(true);
    await terminal.promise;
    await check(false);
    const { leaseId, activationId } = await request('subscribe', { clientId: 'gate-test' });
    await request('rerun', { leaseId, activationId, sequence: 1, taskId: task.id });
    await check(true);
    assert.deepEqual(await delivered.promise, { deliverAs: 'followUp', triggerTurn: false });
    await nextTick();
    await check(false);
  } finally { await emit('session_shutdown', 'quit'); }
});

test('neither package exposes the retired workflow skill', () => {
  for (const file of ['package.json', 'vendor/subagents/package.json']) {
    assert.deepEqual(JSON.parse(readFileSync(path.join(packageRoot, file), 'utf8')).pi.skills, []);
  }
  assert.equal(existsSync(path.join(packageRoot, 'vendor/subagents/skills/workflow-authoring/SKILL.md')), false);
});
