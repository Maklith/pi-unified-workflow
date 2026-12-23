import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { mergeUnifiedConfigSection } from '../unified-config.ts';

const sdk = [process.env.PI_SDK_PATH, ...['1.10.0', '1.9.1'].map(v => join(homedir(), '.pi/agent/install/releases', v,
  'node_modules/@earendil-works/pi-coding-agent/dist/index.js'))].find(p => p && existsSync(p));
const options = { skip: !sdk && 'Set PI_SDK_PATH to Pi SDK dist/index.js' };
const base = mkdtempSync(join(tmpdir(), 'pi-workflow-config-'));
const cwd = join(base, 'project'), home = join(base, 'agent');
const previous = process.cwd();
const vars = new Map(['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'PI_CODING_AGENT_DIR'].map(key => [key, process.env[key]]));
const globalFile = join(home, 'pi-unified-workflow.json');
const projectFile = join(cwd, '.pi', 'pi-unified-workflow.json');
const save = (file, data) => writeFileSync(file, JSON.stringify(data));
const read = file => JSON.parse(readFileSync(file, 'utf8'));
let api;
before(async () => {
  if (!sdk) return;
  const core = join(dirname(resolve(sdk)), 'core');
  mkdirSync(dirname(projectFile), { recursive: true });
  mkdirSync(home);
  process.chdir(cwd);
  for (const key of vars.keys()) process.env[key] = home;
  const { loadExtensions } = await import(pathToFileURL(join(core, 'extensions/loader.js')).href);
  const { createEventBus } = await import(pathToFileURL(join(core, 'event-bus.js')).href);
  const bus = createEventBus();
  bus.on('test:workflow-config', value => { api = value; });
  const result = await loadExtensions([join(import.meta.dirname, 'fixtures/workflow-config.ts')], cwd, bus);
  assert.deepEqual(result.errors, []);
  assert.ok(api);
});
after(() => {
  process.chdir(previous);
  for (const [key, value] of vars) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

test('global config, saved trust, legacy guidance, project overrides and BG environment priority', options, () => {
  const trust = new api.ProjectTrustStore(home);
  trust.set(cwd, false);
  save(globalFile, { background: { features: ['process', 'delegate'], dockShortcut: 'off' },
    todo: { maxWidgetLines: 13, guidance: { global: true } }, askUserQuestion: { notesKey: 'q' } });
  save(projectFile, { background: { features: 'process,fusion', footerDisplay: 'running' }, todo: { maxWidgetLines: 19, guidance: { local: true } },
    askUserQuestion: { collapseKey: 'off' }, subagents: { maxConcurrent: 2 } });
  assert.equal(api.todo.getMaxWidgetLines(), 13);
  assert.equal(api.settings.loadSettings().maxConcurrent, undefined);
  assert.equal(api.parseBackgroundTasksConfig({}).features.delegate, true);
  assert.equal(api.parseBackgroundTasksConfig({}).footerDisplay, 'all');
  assert.equal(api.questions.loadConfig().notesKey, 'q');
  trust.set(cwd, true);
  assert.equal(api.todo.getMaxWidgetLines(), 19);
  assert.deepEqual(mergeUnifiedConfigSection('todo', { guidance: { legacy: true } }).guidance,
    { legacy: true, global: true, local: true });
  assert.equal(api.questions.loadConfig().collapseKey, 'off');
  assert.equal(api.parseBackgroundTasksConfig({}).features.fusion, true);
  assert.equal(api.parseBackgroundTasksConfig({}).dockShortcut, 'off');
  assert.equal(api.parseBackgroundTasksConfig({}).footerDisplay, 'running');
  assert.equal(api.parseBackgroundTasksConfig({ PI_BG_FOOTER_DISPLAY: 'off' }).footerDisplay, 'off');
  assert.throws(() => api.parseBackgroundTasksConfig({ PI_BG_FOOTER_DISPLAY: 'hidden' }), /pi_bg_config_invalid: PI_BG_FOOTER_DISPLAY/);
  assert.equal(api.parseBackgroundTasksConfig({ PI_BG_FEATURES: 'process' }).features.fusion, false);
});

test('subagent settings write only the selected section and retain defaults from legacy files', options, () => {
  new api.ProjectTrustStore(home).set(cwd, true);
  const legacy = join(home, 'subagents.json');
  save(legacy, { maxConcurrent: 4, graceTurns: 2 });
  save(globalFile, { subagents: { maxConcurrent: 5, extensionField: 7 }, todo: { maxWidgetLines: 23 } });
  save(projectFile, { subagents: { maxConcurrent: 3, graceTurns: -1 } });
  const s = api.settings;
  assert.equal(s.loadSettings().graceTurns, 2);
  assert.equal(s.loadSettings().maxConcurrent, 3);
  assert.equal(s.settingSources().maxConcurrent, 'project');
  assert.equal(s.settingsFilePath('global'), globalFile);
  assert.equal(s.saveSettings({ maxConcurrent: 8 }, cwd, 'global'), 'global');
  assert.deepEqual(read(globalFile), { subagents: { maxConcurrent: 8, extensionField: 7 }, todo: { maxWidgetLines: 23 } });
  assert.equal(read(legacy).maxConcurrent, 4);
  assert.equal(s.saveSettings({ maxConcurrent: undefined }), 'project');
  assert.equal(s.loadSettings().maxConcurrent, 8);
  assert.equal(s.saveSettings({ graceTurns: undefined }, cwd, 'global'), 'global');
  assert.equal(s.loadSettings().graceTurns, undefined);
  save(globalFile, { subagents: 'malformed' });
  assert.equal(s.saveSettings({ maxConcurrent: 9 }, cwd, 'global'), undefined);
  assert.equal(read(globalFile).subagents, 'malformed');
});

test('scheduler uses the session trust decision and ignores non-directory JSON dependencies', options, async () => {
  const globalDir = join(base, 'global'), projectDir = join(base, 'local');
  save(globalFile, { scheduler: { dataDir: globalDir, store: {} } });
  save(projectFile, { scheduler: { dataDir: projectDir, scheduler: {} } });
  for (const trusted of [false, true]) {
    const handlers = new Map();
    api.scheduler({ on(name, fn) { handlers.set(name, fn); }, registerTool() {}, registerCommand() {} });
    const ctx = { cwd, sessionManager: { getSessionId: () => 'settings-test' }, isProjectTrusted: () => trusted,
      ui: { setStatus() {}, notify(text, level) { if (level === 'error') assert.fail(text); } } };
    try {
      await handlers.get('session_start')({}, ctx);
      assert.ok((await readdir(trusted ? projectDir : globalDir)).some(p => p.endsWith('.lock')));
      if (!trusted) assert.equal(existsSync(projectDir), false);
    } finally { await handlers.get('session_shutdown')({}, ctx); }
  }
});

test('delegate notifications verify actual packages, escape output and respect delivery limits and silence', options, async () => {
  const facts = { taskId: 'fixture', launchNonce: 'nonce', seedSha256: 'a'.repeat(64), route: { provider: 'local', model: 'test' },
    artifactDirAbs: base, artifactDir: 'artifacts' };
  const write = (text, extra = {}) => save(join(base, 'result.json'), api.buildDelegateResultPackage({ ...facts,
    directiveSha256: 'b'.repeat(64), routeAttestations: [{ ...facts.route, stop_reason: 'stop' }], stopReason: 'stop',
    turns: 1, toolCalls: 0, usage: { status: 'unavailable', reason: 'fixture' }, spilledArtifacts: [], answerBlocks: [text], ...extra }));
  const run = async (mode, overrides = {}) => {
    const sent = [];
    const registry = new api.BackgroundTaskRegistry({ sendCompletionNotification: msg => { sent.push(msg.content); } });
    const task = { name: 'test', id: facts.taskId, delegate: { ...facts, autoDeliver: mode }, status: 'completed',
      notifyOnCompletion: true, triggerOnCompletion: true, outputPath: 'output', notified: false, ...overrides };
    await registry.notifyCompletion(task);
    await registry.notifyCompletion(task);
    assert.equal(sent.length, task.notifyOnCompletion ? 1 : 0);
    return sent[0];
  };
  write('a<&>中文');
  assert.match(await run('when_small'), /<delegate-answer>a&lt;&amp;&gt;中文<\/delegate-answer>/);
  assert.match(await run('always'), /<delegate-answer>/);
  assert.doesNotMatch(await run('never'), /<delegate-answer>/);
  assert.equal(await run('always', { notifyOnCompletion: false }), undefined);
  assert.doesNotMatch(await run('always', { status: 'killed' }), /<delegate-answer>/);
  write('中'.repeat(16384));
  assert.match(await run('when_small'), /<delegate-answer>/);
  write('中'.repeat(16385));
  assert.match(await run('always'), /<delegate-artifact bytes="49155" sha256="[a-f0-9]{64}">artifacts[\\/]result.json/);
  assert.doesNotMatch(await run('when_small'), /<delegate-|中/);
  write('must not leak', { launchNonce: 'wrong' });
  const refused = await run('always');
  assert.match(refused, /bg_result/);
  assert.doesNotMatch(refused, /must not leak|<delegate-/);
});
