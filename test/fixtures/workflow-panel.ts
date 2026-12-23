import assert from 'node:assert/strict';
import { stripVTControlCharacters } from 'node:util';
import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import { Container, Text, TuiAltScreen, visibleWidth } from '@earendil-works/pi-tui';
import { setImmediate as nextTick } from 'node:timers/promises';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackgroundTasksManager } from '../../vendor/background/src/ui/background-tasks-manager.ts';
import { WorkflowPanel } from '../../workflow-panel.ts';
import { renderPanel, type PanelState } from '../../workflow-render.ts';
import type { Task } from '../../vendor/todo/tool/types.ts';
import { DEFAULT_COLLAPSE_KEY } from '../../vendor/todo/config.ts';
import { TodoOverlay } from '../../vendor/todo/todo-overlay.ts';
import { setActiveRenderSession, clearActiveRenderSession, replaceState, evictSession } from '../../vendor/todo/state/store.ts';
import { FleetList } from '../../vendor/subagents/src/ui/fleet-list.ts';
import { ConversationViewer } from '../../vendor/subagents/src/ui/conversation-viewer.ts';
import sessionGoal from '../../extensions/session-goal.ts';
import { ExternalWork } from '../../coordination.ts';

const theme = { bg: (_: string, s: string) => s, fg: (_: string, s: string) => `\x1b[32m${s}\x1b[39m`, bold: (s: string) => s } as Theme;
const plain = (lines: string[]) => lines.map(s => stripVTControlCharacters(s)).join('\n');
const options = { compact: false, chinese: true, expanded: false, height: 30 };
const items: Task[] = [
  { id: 1, status: 'completed', subject: '确认需求' },
  { id: 2, status: 'in_progress', subject: '验证', activeForm: '验证中英文终端布局' },
  { id: 3, status: 'pending', subject: '更新文档', blockedBy: [2] },
];

function layout() {
  const state: PanelState = {
    goal: { text: '统一工作流\n界面\x1b[2J\u202e', paused: false },
    todos: { items, completed: 1, total: 3, limit: 10, shortcut: DEFAULT_COLLAPSE_KEY, collapsed: false },
    jobs: { name: '运行回归测试', failed: 0, running: 1, stopped: 0, done: 0, shortcut: 'Shift↓', focused: false },
    schedule: 'scheduler: next 2026/07/01 15:30 UTC+08:00',
    fleet: { connect() {}, keyboard: true, rows: [{ id: '1', name: 'Review', status: 'running', detail: '检查变更', stats: '12s' }] },
  };
  const draw = (width = 74) => renderPanel(state, theme, width, options).lines;
  const sample = plain(draw());
  assert.match(sample, /1\/3/);
  assert.match(sample, /#3 更新文档 ← #2/);
  assert.match(sample, /验证中英文终端布局/);
  assert.match(sample, /15:30 UTC\+08:00/);
  assert.equal(draw().length, 8); // heading, goal, three todos, job, schedule and agent
  state.questions = 2;
  state.goal!.paused = true;
  state.jobs!.failed = 1;
  assert.match(plain(draw()), /待回答 2.*失败 1.*目标暂停/);
  assert.match(plain(draw(34)), /^待回答 2.*失败 1/);
  const compact = plain(renderPanel(state, theme, 80, { ...options, compact: true }).lines);
  assert.match(compact, /运行回归测试/);
  const short = plain(renderPanel(state, theme, 80, { ...options, height: 18 }).lines);
  assert.match(short, /\+2  \/todos/);
  assert.equal(short.split('\n').length, 6);
  assert.deepEqual(renderPanel({}, theme, 80, options).lines, []);
  for (const chinese of [false, true]) for (const compact of [false, true]) {
    for (const width of [1, 2, 9, 20, 36, 47, 48, 60, 100, 180]) {
      const { lines } = renderPanel(state, theme, width, { ...options, chinese, compact });
      if (compact) assert.equal(lines.length, 2);
      for (const line of lines) {
        assert.ok(visibleWidth(line) <= width, `overflow ${width}: ${line}`);
        assert.doesNotMatch(line, /[\n\r\u202e]|\x1b\[2J/);
      }
    }
  }
  return sample;
}

async function lifecycle(bus: ExtensionAPI['events']) {
  const handlers = new Map<string, Function[]>();
  const commands = new Map<string, Function>();
  const pi = {
    events: bus,
    on(name: string, fn: Function) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
    registerCommand(name: string, def: any) { commands.set(name, def.handler); },
    registerTool() {}, appendEntry() {},
  } as unknown as ExtensionAPI;
  const work = new ExternalWork(pi);
  const panel = new WorkflowPanel(pi);
  sessionGoal(pi, work, panel);
  const sessionId = 'workflow-test';
  let widget: any;
  const mounted: string[] = [];
  const tui = { terminal: { rows: 24, columns: 88 }, mode: 'fullscreen', requestRender() {} };
  let viewer: any;
  const ui = {
    custom(factory: Function, opts: { overlay: boolean }) {
      assert.equal(opts.overlay, true);
      assert.equal(viewer, undefined);
      return new Promise(resolve => {
        viewer = factory(tui, theme, undefined, (value: unknown) => {
          viewer.dispose();
          viewer = undefined;
          resolve(value);
        });
      });
    },
    theme, getEditorText: () => '', onTerminalInput: () => () => {}, notify() {},
    setWidget(key: string, factory: any, opts?: any) {
      if (factory) {
        mounted.push(key);
        assert.equal(opts.placement, 'aboveEditor');
        widget = factory(tui, theme);
      } else if (key === 'pi-unified-workflow') widget = undefined;
    },
  };
  const ctx = { mode: 'tui', hasUI: true, cwd: process.cwd(), ui,
    sessionManager: { getSessionId: () => sessionId, getEntries: () => [], getSessionFile: () => undefined } } as unknown as ExtensionContext;
  async function emit(name: string, context = ctx) {
    for (const fn of handlers.get(name) ?? []) await fn({}, context);
  }
  const draw = () => plain(widget.render(88));
  await emit('session_start');
  // Callbacks below mount and dispose these components; don't narrow them across events.
  const assertClosed = (component: unknown) => assert.equal(component, undefined);
  assertClosed(widget);
  const records = Array.from({ length: 9 }, (_, i) => ({
    id: `${i}`, handle: `worker-${i}`, description: 'test', type: 'general-purpose', status: 'running',
    session: { messages: [{ role: 'user', content: `transcript-${i}` }], subscribe: () => () => {} },
    startedAt: 1000 + i, completedAt: undefined as number | undefined,
  }));
  const manager = { listAgents: () => [...records], getRecord: (id: string) => records.find(r => r.id === id) } as any;
  const fleet = new FleetList(manager, new Map(), panel);
  panel.docks.agents = async (ctx, id) => fleet.openDock(ctx.ui, id, {
    current: () => panel.enabled, manage: async () => {}, workflow: async () => {},
    conversation: record => ctx.ui.custom<undefined>((screen, theme, _, done) =>
      new ConversationViewer(screen, record.session!, record, undefined, theme, done), { overlay: true }),
  });
  const checkViewer = async (id: number, mouse = false) => {
    assert.ok(viewer, 'expected an agents dock');
    const list = plain(viewer.render(88)).split('\n');
    const y = list.findIndex(line => line.includes('›') && line.includes(`worker-${id}`));
    assert.ok(y >= 0, list.join('\n'));
    assert.equal(fleet.handleKey('\x1b[B'), undefined, 'dock owns the keyboard');
    if (mouse) {
      for (const type of ['press', 'click']) assert.equal(viewer.handleMouse({ type, button: 'left', x: 5, y })?.handled, true);
    } else viewer.handleInput('\r');
    await nextTick();
    assert.match(plain(viewer.render(88)), new RegExp(`transcript-${id}`));
    viewer.handleInput('\x1b');
    await nextTick();
    assert.match(plain(viewer.render(88)), new RegExp(`›.*worker-${id}`));
    viewer.handleInput('\x1b');
    await nextTick();
    assert.equal(viewer, undefined);
    assert.equal(panel.dockOpen, false);
  };
  const todos = new TodoOverlay(panel);
  try {
    await commands.get('goal')!('Review files', ctx);
    setActiveRenderSession(sessionId);
    replaceState(sessionId, { tasks: structuredClone(items), nextId: 4 });
    todos.update();
    assert.match(draw(), /Review files/);
    assert.match(draw(), /1\/3/);
    todos.toggleCollapse();
    assert.doesNotMatch(draw(), /验证中英文/);
    todos.toggleCollapse();
    todos.hideCompletedTasksFromPreviousTurn();
    assert.doesNotMatch(draw(), /确认需求/);
    assert.match(draw(), /1\/3/);
    const block = (toolCallId: string, active: boolean) => bus.emit('rpiv:ask-user:blocked', { active, toolCallId });
    block('a', true); block('b', true); block('a', false);
    assert.match(draw(), /待回答 1|Input needed 1/);
    block('b', false);
    assert.doesNotMatch(draw(), /待回答|Input needed/);
    const modes: string[] = [];
    fleet.setTuiModeObserver(mode => modes.push(mode));
    fleet.setUICtx(ui as any);
    fleet.update();
    assert.equal(draw().split('worker-0').length, 2);
    tui.mode = 'regular';
    draw();
    assert.deepEqual(modes, ['fullscreen', 'regular']);
    tui.mode = 'fullscreen';
    const y = draw().split('\n').findIndex(line => line.includes('worker-0'));
    assert.match(draw(), /单击查看|Click to view/);
    const click = (y: number, type = 'click', button = 'left') => widget.handleMouse({ type, button, y });
    // Feed real SGR press/release sequences through Pi's fullscreen hit testing.
    let input!: (data: string) => void;
    const screen = new TuiAltScreen({
      ...tui.terminal, start(cb: typeof input) { input = cb; }, stop() {},
      hideCursor() {}, showCursor() {}, write() {},
    } as any);
    const container = new Container();
    container.addChild(new Text('above panel', 0, 0));
    container.addChild(widget);
    screen.setLayoutRoot(container);
    screen.start();
    try {
      screen.requestRender(true);
      await nextTick();
      const line = screen.getScreenLines().findIndex(s => s.includes('worker-1'));
      assert.ok(line > 0, 'expected a visible row after the spacer');
      input(`\x1b[<0;8;${line + 1}M`);
      assertClosed(viewer);
      input(`\x1b[<0;8;${line + 1}m`);
      await checkViewer(1, true);
    } finally {
      screen.stop({ preserveScreen: true });
    }
    assert.equal(click(1, 'press'), undefined);
    assert.equal(click(y, 'click', 'right'), undefined);
    assert.equal(click(y, 'press')?.handled, true);
    assertClosed(viewer);
    // Another agent jumps to the top while the mouse button is down.
    records[1].startedAt = 999;
    fleet.update();
    assert.match(draw().split('\n')[y], /worker-1/);
    click(y, 'release');
    assert.equal(click(y)?.handled, true);
    assert.equal(click(y), undefined, 'an open viewer owns mouse input');
    await checkViewer(0);
    records[1].startedAt = 1001;
    fleet.update();
    const state: { agentId?: string } = {};
    const title = fleet.conversationLink(new Text('Agent'), state);
    const event = { type: 'click', button: 'left' } as const;
    assert.equal(title.handleMouse?.(event as any), undefined);
    state.agentId = '2';
    assert.equal(title.handleMouse?.(event as any)?.handled, true);
    await checkViewer(2);
    state.agentId = 'evicted';
    assert.equal(title.handleMouse?.(event as any), undefined);
    await commands.get('workflow')!('compact', ctx);
    assert.equal(draw().split('\n').length, 2);
    assert.equal(fleet.handleKey('\x1b[B')?.consume, true);
    for (let i = 0; i < 8; i++) viewer.handleInput('\x1b[B');
    await checkViewer(8);
    const header = draw().split('\n')[0];
    const runs = header.search(/代理与流程|Runs/);
    assert.ok(runs > 0);
    const x = visibleWidth(header.slice(0, runs));
    assert.equal(widget.handleMouse({ type: 'click', button: 'left', x, y: 0 })?.handled, true);
    await checkViewer(0);
    assert.equal(draw().split('\n').length, 2);
    assert.deepEqual(mounted, ['pi-unified-workflow']);
    await commands.get('workflow')!('full', ctx);
    assert.match(draw(), /Review files/);
    records.splice(1);
    records[0].status = 'completed';
    records[0].completedAt = Date.now() - 60000;
    fleet.markFinished('0'); fleet.update();
    assert.equal(click(draw().split('\n').findIndex(line => line.includes('worker-0')))?.handled, true);
    await checkViewer(0);
    fleet.onTurnStart();
    assert.doesNotMatch(draw(), /worker-0/);
    todos.dispose(); fleet.dispose();
    await commands.get('goal-clear')!('', ctx);
    assert.equal(widget, undefined);
    block('c', true);
    assert.ok(widget);
    await emit('session_shutdown');
    block('d', true);
    assert.equal(widget, undefined);
    await emit('session_start', { ...ctx, mode: 'rpc' } as ExtensionContext);
    assert.equal(panel.enabled, false);
    await emit('session_shutdown');
  } finally {
    viewer?.dispose(); fleet.dispose();
    clearActiveRenderSession(); evictSession(sessionId);
  }
}

async function shortLogWindow() {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-dock-'));
  const outputAbsPath = join(cwd, 'job.log');
  const tasks = ['new', 'older'].map((id, i) => ({
    id, name: id, command: 'echo job', cwd, outputAbsPath, outputPath: 'job.log',
    status: 'completed' as const, startTime: 10 - i, endTime: 20 - i, bytesWritten: 72,
    isAgent: false, surviveReload: false, notified: true, notifyOnCompletion: false, triggerOnCompletion: false,
  }));
  const tui = { terminal: { rows: 16 }, requestRender() {} };
  const opened: string[] = [];
  const seen: string[] = [];
  const dock = new BackgroundTasksManager(tui, theme, () => {}, {
    getTasks: () => tasks, isSeen: () => true, markSeen(id) { seen.push(id); }, showOutputPath() {},
    openOutput(id) {
      opened.push(id);
      if (id === 'new') throw Error('viewer\nfailed');
    },
    stopTask: async () => assert.fail(), stopAllRunning: async () => assert.fail(), rerunTask: async () => assert.fail(),
  });
  const draw = () => plain(dock.render(70));
  try {
    await writeFile(outputAbsPath, Array.from({ length: 12 }, (_, i) => `log-${i + 1}`).join('\n'));
    assert.match(draw(), /o Output/);
    dock.handleInput('o');
    assert.match(draw(), /Open failed: viewer failed/);
    assert.deepEqual(seen, []);
    dock.handleInput('\x1b[B');
    dock.handleInput('O');
    await nextTick();
    assert.deepEqual(seen, ['older']);
    dock.handleInput('\r');
    // Await the read-triggered repaint, without depending on a particular filesystem speed.
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error(draw())), 3000);
      tui.requestRender = () => {
        if (!draw().includes('log-12')) return;
        clearTimeout(timeout);
        resolve();
      };
    });
    tui.requestRender = () => {};
    assert.equal(draw().split('\n').length, 14);
    assert.equal(draw().match(/log-\d+/g)?.length, 8);
    assert.match(draw(), /o Output/);
    dock.handleInput('o');
    await nextTick();
    assert.deepEqual(opened, ['new', 'older', 'older']);
    dock.handleInput('i');
    dock.handleInput('i');
    tui.terminal.rows = 10;
    assert.equal(draw().split('\n').length, 9);
    assert.equal(draw().match(/╭/g)?.length, 1);
    assert.deepEqual(draw().match(/log-\d+/g), ['log-10', 'log-11', 'log-12']);
    dock.handleInput('\x1b[5~');
    assert.deepEqual(draw().match(/log-\d+/g), ['log-7', 'log-8', 'log-9']);
    dock.handleMouse({ type: 'wheel', wheelDelta: 3 } as Parameters<typeof dock.handleMouse>[0]);
    assert.match(draw(), /following tail/);
    dock.handleInput('\x1b');
    assert.match(draw(), /›.*older/);
  } finally {
    dock.dispose();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
}

export default function testPanel(pi: ExtensionAPI) {
  pi.registerCommand('test-panel', { description: 'Exercise workflow panel', handler: async () => {
    const sample = layout();
    await lifecycle(pi.events);
    await shortLogWindow();
    if (process.env.PI_PANEL_PREVIEW) console.log(sample);
  } });
}
