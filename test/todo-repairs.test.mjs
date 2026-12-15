import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { applyTaskMutation } from '../vendor/todo/state/state-reducer.ts';
import { formatContent } from '../vendor/todo/tool/response-envelope.ts';

for (const batch of [false, true]) {
  test(`${batch ? 'batch' : 'single'} create stores each dependency once in first-seen order`, () => {
    const { state } = applyTaskMutation({ tasks: [], nextId: 1 }, 'create', { subject: 'First' });
    const dependent = { subject: 'Second', blockedBy: [1, 1] };
    const created = applyTaskMutation(state, 'create', batch ? {
      tasks: [dependent, { subject: 'Third', blockedBy: [1, 1] }],
    } : dependent);
    assert.equal(created.op.kind, 'create');
    const get = id => formatContent(applyTaskMutation(created.state, 'get', { id }).op, created.state);
    assert.deepEqual(dependent.blockedBy, [1, 1]);
    for (const id of batch ? [2, 3] : [2]) {
      assert.deepEqual(created.state.tasks[id - 1].blockedBy, [1]);
      assert.match(get(id), /^  blockedBy: #1$/m);
    }
    assert.equal(get(1).split('\n')[1], batch ? '  blocks: #2, #3' : '  blocks: #2');
    const next = applyTaskMutation(created.state, 'create', { subject: 'Last', blockedBy: [2, 1, 2, 1] });
    assert.deepEqual(next.state.tasks.at(-1).blockedBy, [2, 1]);
  });
}

const sdkEntry = [
  process.env.PI_SDK_PATH,
  ...['1.10.0', '1.6.0'].map(version => path.join(os.homedir(), '.pi', 'agent', 'install', 'releases',
    version, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'index.js')),
].find(candidate => candidate && existsSync(candidate));

test('todo rows retain their own subjects after rename, clear and reuse of #1', {
  skip: !sdkEntry && 'Set PI_SDK_PATH to the installed Pi SDK dist/index.js',
}, async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'pi-todo-repairs-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5 }));
  for (const key of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'PI_CODING_AGENT_DIR']) {
    const previous = process.env[key];
    process.env[key] = cwd;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const loader = path.resolve(path.dirname(sdkEntry), 'core/extensions/loader.js');
  const { loadExtensions } = await import(pathToFileURL(loader).href);
  const loaded = await loadExtensions([path.resolve(import.meta.dirname, '../vendor/todo/index.ts')], cwd);
  assert.deepEqual(loaded.errors, []);
  loaded.runtime.appendEntry = () => {};
  const extension = loaded.extensions[0];
  const ctx = { cwd, hasUI: true, sessionManager: { getSessionId: () => 'todo-test', getBranch: () => [] } };
  for (const handler of extension.handlers.get('session_start')) await handler({ type: 'session_start' }, ctx);
  const todo = extension.tools.get('todo').definition;
  const theme = { fg: (_, text) => text, bold: text => text };
  const text = component => component.render(120).join('\n').trim();
  let serial = 0;
  const execute = args => todo.execute(`test-${++serial}`, args, undefined, undefined, ctx);
  await execute({ action: 'create', subject: 'Original' });
  await execute({ action: 'create', subject: 'Unrelated' });
  const rows = [];
  for (const args of [
    { action: 'get', id: 1 },
    { action: 'update', id: 1, status: 'in_progress', subject: 'Renamed\nsubject\x1b[31m' },
    { action: 'delete', id: 1 },
  ]) {
    const result = structuredClone(await execute(args));
    assert.equal(result.details.error, undefined);
    const render = () => [text(todo.renderCall(args, theme, {})), text(todo.renderResult(result, {}, theme, {}))];
    rows.push({ render, before: render() });
  }
  const cleared = await execute({ action: 'clear' });
  assert.deepEqual(cleared.details.tasks, []);
  assert.equal(cleared.details.nextId, 1);
  const replacement = await execute({ action: 'create', subject: 'Replacement' });
  assert.equal(replacement.details.tasks[0].id, 1);
  for (const [index, { render, before }] of rows.entries()) {
    const after = render();
    assert.deepEqual(after, before);
    assert.match(after[0], /#1$/);
    assert.match(after[1], [/^✓ Original$/, /^◐ .+ Renamed subject$/, /^⊘ .+ Renamed subject$/][index]);
    assert.doesNotMatch(after.join(' '), /Replacement|Unrelated|\x1b/);
  }
  for (const details of [undefined, { action: 'update', params: { id: 1 } }, { action: 'delete', tasks: [] }]) {
    assert.equal(text(todo.renderResult({ content: [], details }, {}, theme, {})), '✓');
  }
  const failed = await execute({ action: 'update', id: 1 });
  assert.match(text(todo.renderResult(failed, {}, theme, {})), /^✗ update requires/);
  for (const handler of extension.handlers.get('session_shutdown')) await handler({ type: 'session_shutdown' }, ctx);
});
