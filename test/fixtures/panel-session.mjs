import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { setImmediate as nextTick } from 'node:timers/promises';

// Run in a child with its own agent directory, scheduler storage and no providers.
const [sdk, entry] = process.argv.slice(2);
const { createAgentSession, createEventBus, DefaultResourceLoader, SessionManager, SettingsManager } = await import(pathToFileURL(sdk));
const cwd = process.cwd();
const agentDir = process.env.PI_CODING_AGENT_DIR;
await writeFile(path.join(agentDir, 'pi-unified-workflow.json'), JSON.stringify({
  panel: { mode: 'full', language: 'zh' }, scheduler: { dataDir: cwd }, background: { features: ['process'] },
}));
const settingsManager = SettingsManager.inMemory();
const sessionManager = SessionManager.inMemory(cwd);
const eventBus = createEventBus();
const resourceLoader = new DefaultResourceLoader({
  cwd, agentDir, settingsManager, eventBus, additionalExtensionPaths: [entry], noExtensions: true,
  noPromptTemplates: true, noThemes: true, noSkills: true, noContextFiles: true,
});
await resourceLoader.reload();
assert.deepEqual(resourceLoader.getExtensions().errors, []);
const { session } = await createAgentSession({ cwd, agentDir, settingsManager, sessionManager, resourceLoader });
const widgets = new Map();
const errors = [];
const theme = { fg: (_, s) => s, bg: (_, s) => s, bold: s => s };
let overlay;
let mounted;
let screenMode = 'regular';
const tui = { terminal: { rows: 28, columns: 100 }, get mode() { return screenMode; }, requestRender() {} };
const uiContext = {
  custom(factory, options) {
    assert.equal(options.overlay, true);
    assert.equal(options.overlayOptions.anchor, 'bottom-center');
    assert.equal(overlay, undefined);
    return new Promise(resolve => {
      overlay = factory(tui, theme, undefined, value => {
        overlay.dispose();
        overlay = undefined;
        resolve(value);
      });
      mounted?.();
    });
  },
  theme, getEditorText: () => '', onTerminalInput: () => () => {}, addAutocompleteProvider() {},
  setWidget(key, factory) {
    if (!factory) return void widgets.delete(key);
    widgets.set(key, factory(tui, theme));
  },
  setStatus(key, value) { if (value && ['pi-scheduler', 'background-tasks', 'subagents'].includes(key)) errors.push(key); },
  notify(message, level) { if (level === 'error') errors.push(message); },
};
const draw = () => {
  assert.deepEqual(errors, []);
  assert.deepEqual([...widgets.keys()], ['pi-unified-workflow']);
  return widgets.get('pi-unified-workflow').render(100).join('\n');
};
const lines = () => overlay.render(92).map(stripVTControlCharacters);
function click(component, y, x = 6) {
  for (const type of ['press', 'click']) assert.equal(component.handleMouse({ type, x, y, button: 'left' })?.handled, true);
}
async function open(action, title, inspect) {
  const ready = new Promise(resolve => { mounted = resolve; });
  const pending = action();
  try {
    await Promise.race([ready, ...(pending?.then ? [pending] : []), new Promise((_, reject) => {
      setTimeout(() => reject(Error('Dock missing: ' + title + ' ' + JSON.stringify(errors))), 3000).unref();
    })]);
    assert.ok(overlay, JSON.stringify(errors));
    assert.match(lines()[1], title);
    assert.ok(lines().length <= 16);
    await inspect?.();
  } finally {
    mounted = undefined;
    overlay?.handleInput('x');
    await pending;
    await nextTick();
  }
  assert.deepEqual(errors, []);
}
try {
  await session.bindExtensions({ mode: 'tui', uiContext, onError: error => errors.push(error) });
  assert.deepEqual(errors, []);
  const execute = async (name, args) => {
    const tool = session.extensionRunner.getAllRegisteredTools().find(tool => tool.definition.name === name);
    const result = await tool.definition.execute(name, args, undefined, undefined, session.extensionRunner.createContext());
    assert.ok(!result.isError, result.content[0]?.text);
    await session.extensionRunner.emit({ type: 'tool_execution_end', toolName: name, toolCallId: name, result, isError: false });
    await nextTick();
  };
  await execute('scheduler_create', { type: 'once', schedule: '+10m', prompt: 'later' });
  await session.prompt('/goal Check the panel');
  await execute('todo', { action: 'create', subject: 'One panel' });
  await execute('bg_run', { name: 'Panel job', command: 'echo panel', isAgent: false, notifyOnCompletion: false });
  assert.match(draw(), /工作流.*0\/1/);
  assert.match(draw(), /Check the panel/);
  assert.match(draw(), /One panel/);
  assert.match(draw(), /Panel job/);
  assert.match(draw(), /下次 .*UTC/);
  const { KeybindingsManager } = await import(new URL('./core/keybindings.js', pathToFileURL(sdk)));
  const shortcuts = session.extensionRunner.getShortcuts(KeybindingsManager.create(agentDir).getEffectiveConfig());
  for (const [command, key, title] of [['todo', 'alt+t', /待办/], ['bg', 'shift+down', /后台任务/], ['agents', 'alt+a', /代理与流程/]]) {
    await open(() => session.prompt('/' + command), title);
    assert.ok(shortcuts.has(key), key);
    await open(() => shortcuts.get(key).handler(session.extensionRunner.createContext()), title);
  }
  await open(() => session.prompt('/todos'), /待办/, () => {
    overlay.handleInput('\r');
    assert.match(lines()[1], /返回.*One panel/);
    click(overlay, 1, 3);
    assert.match(lines()[1], /待办/);
    assert.ok(lines().some(l => l.includes('›') && l.includes('One panel')));
  });
  const widget = widgets.get('pi-unified-workflow');
  const row = text => draw().split('\n').findIndex(line => line.includes(text));
  assert.equal(widget.handleMouse({ type: 'click', y: row('One panel'), x: 8, button: 'left' }), undefined);
  screenMode = 'fullscreen';
  await open(() => click(widget, row('Panel job')), /后台任务/, () => {
    assert.doesNotMatch(lines().join(' '), /o 输出/);
  });
  const outputs = [];
  const off = eventBus.on('pi-background-tasks:output-viewer:v1', ({ register }) => {
    register(id => outputs.push(id));
    register(() => assert.fail('Only the first viewer should be used'));
  });
  await open(() => session.prompt('/tasks'), /后台任务/, () => {
    click(overlay, lines().findIndex(l => l.includes('Panel job')));
    assert.match(lines()[1], /返回.*Panel job/);
    const outputButton = lines().findIndex(line => line.includes('o 输出'));
    assert.notEqual(outputButton, -1);
    overlay.handleInput('o');
    assert.equal(outputs.length, 1);
    assert.ok(lines()[2].includes(outputs[0]));
    off();
    overlay.handleInput('i');
    assert.match(lines().join(' '), /echo panel/);
    overlay.handleInput('\x1b');
    assert.match(lines()[1], /后台任务/);
  });
  await open(() => click(widget, row('One panel')), /待办/, () => {
    click(overlay, lines().findIndex(l => l.includes('›')));
    assert.match(lines()[1], /返回/);
    overlay.handleInput('\x1b');
  });
  await session.prompt('/workflow compact');
  assert.equal(draw().split('\n').length, 2);
  await session.reload();
  await nextTick();
  assert.match(draw(), /Check the panel/);
  assert.match(draw(), /One panel/);
  await session.prompt('/goal-clear');
  assert.doesNotMatch(draw(), /Check the panel/);
} finally {
  await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  session.dispose();
}
assert.deepEqual(errors, []);
assert.equal(widgets.size, 0);
