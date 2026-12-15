import type { Theme, ThemeColor } from '@earendil-works/pi-coding-agent';
import { truncateToWidth, visibleWidth, type TUI } from '@earendil-works/pi-tui';
import { sanitizeTerminalText } from './vendor/todo/tool/sanitize.ts';
import type { Task } from './vendor/todo/tool/types.ts';

export interface RunRow {
  id: string;
  workflow?: boolean;
  prefix?: string;
  name: string;
  detail: string;
  stats: string;
  status: 'running' | 'queued' | 'paused' | 'completed' | 'steered' | 'stopped' | 'aborted' | 'killed' | 'failed' | 'error';
}

export function runStatus(status: RunRow['status'], chinese: boolean) {
  return chinese ? { running: '运行', queued: '排队', paused: '暂停', completed: '完成', steered: '轮次上限',
    stopped: '停止', aborted: '中止', killed: '终止', failed: '失败', error: '错误' }[status] : status;
}

export interface PanelState {
  goal?: { text: string; paused: boolean };
  questions?: number;
  todos?: { items: Task[]; total: number; completed: number; limit: number; collapsed: boolean; shortcut: string };
  schedule?: string;
  jobs?: { running: number; failed: number; stopped: number; done: number; name: string; shortcut: string; focused: boolean; update?: string };
  fleet?: {
    rows: RunRow[];
    keyboard: boolean;
    connect(tui: TUI): void;
  };
}

export type DockTarget = { dock: 'todos' | 'jobs' | 'agents'; id?: string };
type Options = { chinese: boolean; compact: boolean; expanded: boolean; height: number; fullscreen?: boolean };
type Line = { label: string; color: ThemeColor; text: string; tail?: string; hit?: DockTarget };
const clean = (s: string) => sanitizeTerminalText(s).replace(/\s+/g, ' ').trim();
const failed = (run: RunRow) => ['error', 'failed', 'aborted'].includes(run.status);

/** Build hit targets with the final layout so filtering and resize cannot shift clicks. */
export function renderPanel(state: PanelState, theme: Theme, width: number, options: Options) {
  const lines: string[] = [];
  const hitRows: (DockTarget | undefined)[] = [];
  const headerHits: { start: number; end: number; target: DockTarget }[] = [];
  const result = { lines, hitRows, headerHits };
  if (width < 1 || !Object.keys(state).length) return result;
  const { questions, goal, todos, jobs, schedule, fleet } = state;
  const { chinese, compact, expanded, height } = options;
  const t = (zh: string, en: string) => chinese ? zh : en;
  const fg = (color: ThemeColor, value: string) => theme.fg(color, value);
  const dim = (s: string) => fg('dim', s);
  const narrow = width < 48;
  const sep = dim('  ·  ');
  const cut = (s: string, n = width) => truncateToWidth(s, Math.max(0, n), '…');
  const align = (left: string, right: string, minLeft: number) => {
    const space = width - visibleWidth(right);
    if (!right || space < minLeft + 2) return cut(left);
    const value = cut(left, space - 2);
    return value + ' '.repeat(space - visibleWidth(value)) + right;
  };

  const runs = fleet?.rows ?? [];
  const failedCount = (jobs?.failed ?? 0) + runs.filter(failed).length + Number(schedule === 'scheduler: unavailable');
  const paused = goal?.paused || runs.some(r => r.status === 'paused');
  const heading: string[] = [];
  const links = new Map<number, DockTarget>();
  if (questions) heading.push(fg('warning', t(`待回答 ${questions}`, `Input needed ${questions}`)));
  if (failedCount) heading.push(fg('error', t(`失败 ${failedCount}`, `Failed ${failedCount}`)));
  if (paused) heading.push(fg('warning', goal?.paused ? t('目标暂停', 'Goal paused') : t('流程暂停', 'Workflow paused')));
  if (todos) {
    const { completed, total } = todos;
    const filled = Math.floor(8 * completed / Math.max(1, total));
    const bar = !narrow && !heading.length ? fg('success', '━'.repeat(filled)) + dim('─'.repeat(8 - filled)) + ' ' : '';
    links.set(heading.length, { dock: 'todos' });
    heading.push(bar + fg(completed === total ? 'success' : 'text', `${completed}/${total}`));
  }
  if (jobs?.running || (jobs && compact)) {
    links.set(heading.length, { dock: 'jobs' });
    heading.push(fg('accent', t(`后台 ${jobs.running}`, `Jobs ${jobs.running}`)));
  }
  if (runs.length) {
    links.set(heading.length, { dock: 'agents' });
    heading.push(fg('accent', t(`代理与流程 ${runs.length}`, `Runs ${runs.length}`)));
  }
  if (compact && schedule && !failedCount) heading.push(dim(schedule.replace(/^scheduler: (next )?/, '')));
  const title = theme.bold(fg('accent', t('工作流', 'Workflow')));
  const minimal = narrow && (questions || failedCount || paused);
  const header = minimal ? heading.join(dim(' · ')) : [title, ...heading].join(sep);
  let x = minimal ? 0 : visibleWidth(title + sep);
  for (const [i, part] of heading.entries()) {
    const target = links.get(i);
    const end = x + visibleWidth(part);
    if (target && x < width) headerHits.push({ start: x, end: Math.min(width, end), target });
    x = end + (minimal ? 3 : visibleWidth(sep));
  }
  const hint = options.fullscreen && links.size ? t('单击查看', 'Click to view')
    : fleet?.keyboard ? t('↓ 查看代理', '↓ Agents') : '/workflow';
  lines.push(align(header, dim(hint), visibleWidth(header)));
  hitRows.push(undefined);

  const body: Line[] = [];
  if (goal) body.push({ label: t('目标', 'Goal'), color: goal.paused ? 'warning' : 'accent',
    text: clean(goal.text), tail: goal.paused ? '/goal-resume' : '/goal' });
  let firstTodo: Line | undefined;
  const todoRows: Line[] = [];
  if (todos) {
    const { items, collapsed, limit, shortcut } = todos;
    const showIds = items.some(item => item.blockedBy?.length);
    const rank = { in_progress: 0, pending: 1, completed: 2, deleted: 3 };
    const ordered = [...items].sort((a, b) => rank[a.status] - rank[b.status]);
    if (collapsed) {
      body.push({ hit: { dock: 'todos' }, label: t('待办', 'Todos'), color: 'muted', text: t('已折叠', 'Collapsed'), tail: shortcut === 'off' ? '/todos' : shortcut });
    } else {
      for (const task of ordered.slice(0, expanded ? undefined : Math.min(3, limit))) {
        const active = task.status === 'in_progress';
        const done = task.status === 'completed';
        const label = active ? t('当前', 'Now') : done ? t('完成', 'Done') : task.blockedBy?.length ? t('依赖', 'Wait') : t('待办', 'Next');
        const ids = task.blockedBy?.length ? ` ← ${task.blockedBy.map(id => `#${id}`).join(',')}` : '';
        todoRows.push({ hit: { dock: 'todos', id: String(task.id) }, label, color: active ? 'accent' : done ? 'success' : task.blockedBy?.length ? 'warning' : 'muted',
          text: `${showIds ? `#${task.id} ` : ''}${clean(active && task.activeForm || task.subject)}${ids}` });
      }
      if (todoRows.length) {
        const more = items.length - todoRows.length;
        todoRows[0].tail = more ? `+${more}  /todos` : '/todos';
        firstTodo = todoRows.shift()!;
        body.push(firstTodo);
      }
    }
  }
  if (jobs) {
    const counts = [jobs.failed && fg('error', t(`${jobs.failed} 失败`, `${jobs.failed} failed`)),
      jobs.running && fg('accent', t(`${jobs.running} 运行`, `${jobs.running} running`)),
      jobs.stopped && fg('warning', t(`${jobs.stopped} 停止`, `${jobs.stopped} stopped`)),
      jobs.done && fg('success', t(`${jobs.done} 完成`, `${jobs.done} done`))].filter(Boolean);
    body.push({ hit: { dock: 'jobs' }, label: t('后台', 'Jobs'), color: jobs.failed ? 'error' : jobs.running ? 'accent' : 'muted',
      text: [counts.join('  '), clean(jobs.name), jobs.update && clean(jobs.update)].filter(Boolean).join(sep),
      tail: jobs.focused ? t('已聚焦', 'Focused') : [jobs.shortcut, (jobs.done || jobs.failed || jobs.stopped) && '/bg-clear'].filter(Boolean).join('  ') });
  }
  if (schedule) {
    const standby = schedule === 'scheduler: standby';
    const error = schedule === 'scheduler: unavailable';
    body.push({ label: t('计划', 'Timer'), color: error ? 'error' : standby ? 'warning' : 'muted',
      text: error ? t('不可用', 'Unavailable') : standby ? t('只读待命', 'Standby') : schedule.replace(/^scheduler: next /, t('下次 ', 'Next ')), tail: '/cron list' });
  }
  const runRows: Line[] = runs.map(run => {
    const done = run.status === 'completed';
    const color = failed(run) ? 'error' : done ? 'success' : run.status === 'running' ? 'accent' : 'warning';
    const name = clean(`${run.prefix ?? ''}${run.name}`);
    return { hit: { dock: 'agents', id: run.id }, color, label: run.workflow ? t('流程', 'Flow') : t('代理', 'Agent'),
      text: fg(color, runStatus(run.status, chinese)) + `  ${name}` + (run.detail ? dim(`  ${clean(run.detail)}`) : ''), tail: clean(run.stats) };
  });

  const budget = Math.max(2, Math.min(7, Math.floor((height || 24) / 3) - 1));
  let rows: Line[];
  const priority = (row: Line) => row.color === 'error' ? 0 : row.color === 'warning' ? 1 : 2;
  // Reserve a row for each active source before filling spare space with detail.
  const ranked = runRows.slice().sort((a, b) => priority(a) - priority(b));
  const primary = ranked.shift();
  if (primary) body.push(primary);
  if (compact || height < 12) {
    const first = body.find(row => row.color === 'error') ?? body.find(row => row.color === 'warning') ??
      firstTodo ?? body[0];
    rows = first ? [first] : [];
  } else {
    const room = expanded ? Infinity : budget;
    const reserved = new Set(body.slice().sort((a, b) => priority(a) - priority(b)).slice(0, room));
    const extra = todoRows.slice(0, room - reserved.size);
    if (todos && firstTodo && !expanded) {
      const hidden = todos.items.length - 1 - extra.length;
      firstTodo.tail = hidden ? `+${hidden}  /todos` : '/todos';
    }
    rows = body.filter(row => reserved.has(row)).flatMap(row => row === firstTodo ? [row, ...extra] : [row]);
    rows.push(...ranked.slice(0, room - rows.length));
  }
  for (const [i, row] of rows.entries()) {
    const prefix = dim(i === rows.length - 1 ? '└ ' : '│ ');
    const label = fg(row.color, row.label + ' '.repeat(Math.max(0, (chinese ? 4 : 5) - visibleWidth(row.label))));
    const left = `${prefix}${label}  ${row.text}`;
    lines.push(align(left, row.tail && !narrow ? dim(row.tail) : '', 24));
    hitRows.push(row.hit);
  }
  return result;
}
