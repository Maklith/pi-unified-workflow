import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const sdk = [process.env.PI_SDK_PATH, ...['1.10.0', '1.6.0'].map(version =>
  path.join(os.homedir(), '.pi/agent/install/releases', version, 'node_modules/@earendil-works/pi-coding-agent/dist/index.js'),
)].find(candidate => candidate && existsSync(candidate));
const question = {
  header: 'Choice', question: 'Which color?',
  options: [{ label: 'Red', description: 'Warm' }, { label: 'Blue', description: 'Cool' }],
};
const second = { ...question, question: 'Which alternate color?', header: 'Alternate' };
const cancelled = { answers: [], cancelled: true };
const context = { hasUI: true, sessionManager: { getSessionId: () => 'repair-test' } };
const theme = { fg: (_, text) => text, bg: (_, text) => text, bold: text => text };
const keys = { matches: (data, key) => ({ 'tui.select.confirm': '\r', 'tui.select.cancel': '\x1b' })[key] === data };

function untilReady(ready, result) {
  return Promise.race([ready, result.then(value => assert.fail(`Tool ended before UI mount: ${JSON.stringify(value)}`))]);
}

// The host can delay invoking the factory independently of resolving custom().
function fakeTui({ defer = false, resolveDone = true } = {}) {
  const ready = Promise.withResolvers();
  const dialog = Promise.withResolvers();
  const calls = [];
  const listeners = new Set();
  const ui = {
    onTerminalInput(handler) {
      listeners.add(handler);
      return () => { assert.ok(listeners.delete(handler)); };
    },
    custom(factory, options) {
      const mount = () => factory({ terminal: { columns: 100, rows: 30 }, requestRender() {} }, theme, keys, result => {
        calls.push(result);
        if (resolveDone) dialog.resolve(result);
      });
      ready.resolve({ mount, options, component: defer ? undefined : mount() });
      return dialog.promise;
    },
  };
  return { ui, ready: ready.promise, calls, listeners };
}

describe('ask_user_question', { skip: !sdk && 'Set PI_SDK_PATH to the installed Pi SDK dist/index.js', timeout: 15000 }, () => {
  let bus, execute;
  const blocked = [], work = [], prompts = [], verdicts = [];
  const previous = process.env.XDG_CONFIG_HOME;
  let cwd;
  after(async () => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
    if (cwd) await rm(cwd, { recursive: true, force: true });
  });
  before(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), 'pi-question-'));
    // Pin the default collapse key without reading the developer's personal shortcut.
    process.env.XDG_CONFIG_HOME = cwd;
    await mkdir(path.join(cwd, 'rpiv-ask-user-question'));
    await writeFile(path.join(cwd, 'rpiv-ask-user-question/config.json'), '{}');
    const core = path.join(path.dirname(path.resolve(sdk)), 'core');
    const { loadExtensions } = await import(pathToFileURL(path.join(core, 'extensions/loader.js')).href);
    const { createEventBus } = await import(pathToFileURL(path.join(core, 'event-bus.js')).href);
    bus = createEventBus();
    bus.on('rpiv:ask-user:blocked', event => blocked.push(event));
    bus.on('rpiv:ask-user:prompt', event => prompts.push(event));
    bus.on('rpiv:ask-user:answer-result', event => verdicts.push(event));
    bus.on('test:question-work', event => work.push(event));
    const loaded = await loadExtensions([path.join(import.meta.dirname, 'fixtures/question-repairs.ts')], cwd, bus);
    assert.deepEqual(loaded.errors, []);
    const extension = loaded.extensions[0];
    for (const start of extension.handlers.get('session_start')) await start({ type: 'session_start' }, context);
    execute = extension.tools.get('ask_user_question').definition.execute;
  });
  beforeEach(() => { blocked.length = work.length = prompts.length = verdicts.length = 0; });

  function ask(ui, controller, { id = 'ask', questions = [question], mode } = {}) {
    return execute(id, { questions }, controller.signal, undefined, { ...context, ui, mode });
  }
  function answer(id = 'ask') {
    bus.emit('rpiv:ask-user:answer', { toolCallId: id, answers: [{ questionIndex: 0, optionIndexes: [1] }] });
    return verdicts.at(-1);
  }
  function checkClosed(controller) {
    assert.equal(prompts.length, 1);
    assert.deepEqual(blocked, [{ toolCallId: 'ask', active: true }, { toolCallId: 'ask', active: false }]);
    assert.deepEqual(work, [{ action: 'hold', pending: true }, { action: 'release', pending: false }]);
    assert.deepEqual(getEventListeners(controller.signal, 'abort'), []);
    assert.equal(answer().code, 'not_found');
  }

  test('already aborted calls never prompt, mount, or hold external work', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await ask({ custom: assert.fail }, controller);
    assert.deepEqual(result.details, cancelled);
    assert.deepEqual([prompts, blocked, work], [[], [], []]);
    assert.equal(answer().code, 'not_found');
  });

  test('abort during lazy loading closes the inbound channel immediately', async () => {
    const controller = new AbortController();
    const result = ask({ custom: assert.fail }, controller);
    controller.abort();
    assert.equal(answer().code, 'not_found');
    assert.deepEqual((await result).details, cancelled);
    checkClosed(controller);
  });

  test('abort closes a mounted TUI once even if custom never resolves, and frees the inline slot', async () => {
    const controller = new AbortController();
    const tui = fakeTui({ resolveDone: false });
    const result = ask(tui.ui, controller);
    const { component, options } = await untilReady(tui.ready, result);
    assert.equal(options.overlay, false);
    controller.abort();
    component.handleInput('1');
    assert.deepEqual((await result).details, cancelled);
    assert.deepEqual(tui.calls, [cancelled]);
    checkClosed(controller);
    const next = fakeTui();
    const nextController = new AbortController();
    const followup = ask(next.ui, nextController);
    assert.equal((await untilReady(next.ready, followup)).options.overlay, false);
    assert.equal(answer().ok, true);
    nextController.abort();
    assert.equal((await followup).details.answers[0].answer, 'Blue');
    assert.equal(next.calls.length, 1);
  });

  test('a deferred overlay releases its raw listener before late mount without releasing another call', async () => {
    const first = fakeTui(), second = fakeTui({ defer: true });
    const one = new AbortController(), two = new AbortController();
    const firstResult = ask(first.ui, one, { id: 'first' });
    await untilReady(first.ready, firstResult);
    const secondResult = ask(second.ui, two, { id: 'second' });
    const { mount, options } = await untilReady(second.ready, secondResult);
    assert.equal(options.overlay, true);
    assert.equal(second.listeners.size, 1);
    two.abort();
    assert.deepEqual((await secondResult).details, cancelled);
    assert.equal(second.listeners.size, 0);
    assert.deepEqual(work.at(-1), { action: 'release', pending: true });
    assert.deepEqual(mount().render(80), []);
    assert.deepEqual(second.calls, [cancelled]);
    assert.equal(answer('second').code, 'not_found');
    assert.equal(answer('first').ok, true);
    assert.equal((await firstResult).details.cancelled, false);
    assert.deepEqual(work.map(event => event.pending), [true, true, true, false]);
    assert.deepEqual(getEventListeners(one.signal, 'abort'), []);
  });

  for (const kind of ['select', 'custom input', 'multi input', 'legacy fallback']) {
    test(`aborting RPC ${kind} passes the signal and prevents late follow-ups`, async () => {
      const controller = new AbortController();
      const ready = Promise.withResolvers(), pending = Promise.withResolvers();
      const calls = [];
      const ui = {
        async custom() { calls.push('custom'); return undefined; },
        select(_title, options, opts) {
          calls.push('select');
          if (kind === 'custom input' && calls.length === 1) return Promise.resolve(options.at(-1));
          ready.resolve(opts);
          return pending.promise;
        },
        input(_title, _placeholder, opts) {
          calls.push('input');
          ready.resolve(opts);
          return pending.promise;
        },
      };
      const result = ask(ui, controller, {
        mode: kind === 'legacy fallback' ? undefined : 'rpc',
        questions: [{ ...question, multiSelect: kind === 'multi input' }, second],
      });
      const opts = await untilReady(ready.promise, result);
      assert.equal(opts.signal, controller.signal);
      controller.abort();
      assert.deepEqual((await result).details, cancelled);
      // A host ignoring the signal may still return a sentinel, dismissal, or answer.
      pending.resolve(kind === 'custom input' ? undefined : kind === 'select' ? '3' : '1');
      await setImmediate();
      assert.deepEqual(calls, {
        select: ['select'], 'custom input': ['select', 'input'], 'multi input': ['input'], 'legacy fallback': ['custom', 'select'],
      }[kind]);
      checkClosed(controller);
    });
  }

  test('RPC input dismissal still retries normally and cleans up after success', async () => {
    const controller = new AbortController();
    const choices = ['3', '1'];
    const result = await ask({ select: async () => choices.shift(), input: async () => undefined }, controller, { mode: 'rpc' });
    assert.equal(result.details.answers[0].answer, 'Red');
    checkClosed(controller);
  });

  test('collapsed inline input ignores text, paste, deletion, and submit while preserving the draft', async () => {
    const controller = new AbortController();
    const tui = fakeTui();
    const result = ask(tui.ui, controller);
    const { component } = await untilReady(tui.ready, result);
    const send = (...data) => data.forEach(key => component.handleInput(key));
    send('3', 'a', 'b', '\x1d');
    assert.equal(component.render(80).length, 1);
    send('\x7f', 'x', '\x1b[200~paste\x1b[201~', '\r');
    assert.equal(tui.calls.length, 0);
    send('\x1d', 'c', '\r');
    assert.equal((await result).details.answers[0].answer, 'abc');
    checkClosed(controller);
  });

  test('Esc still cancels a collapsed custom answer', async () => {
    const controller = new AbortController();
    const tui = fakeTui();
    const result = ask(tui.ui, controller);
    const { component } = await untilReady(tui.ready, result);
    for (const data of ['3', 'a', '\x1d', '\x1b']) component.handleInput(data);
    assert.deepEqual((await result).details, cancelled);
    checkClosed(controller);
  });
});
