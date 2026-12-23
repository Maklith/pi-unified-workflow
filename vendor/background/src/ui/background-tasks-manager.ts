import { existsSync } from 'node:fs';
import type { Theme } from '@earendil-works/pi-coding-agent';
import { formatSize } from '@earendil-works/pi-coding-agent';
import {
  matchesKey,
  truncateToWidth,
  isKeyRelease,
  type TuiMouseEvent,
  type Component,
  type TUI,
} from '@earendil-works/pi-tui';
import type { OutputViewer } from '../core/output-viewer.js';
import { sanitizeTerminalText } from '../../../todo/tool/sanitize.ts';
import { DockFrame, dockButtons } from '../../../../workflow-dock.ts';
import {
  boundedRead,
  compactWhitespace,
  formatCompactNumber,
  formatDuration,
  taskDisplayName,
  truncateChars,
  type BgTaskSnapshot,
} from '../core/common.js';

export interface TaskManagerTheme {
  fg: Theme['fg'];
  bg: Theme['bg'];
}

export type BackgroundTaskForUi = BgTaskSnapshot & { name: string; outputAbsPath: string };
type BgTask = BackgroundTaskForUi;

const STATUS_INTERVAL_MS = 1000;
// Detail-view scrollback reservoir. Larger than the model-facing log cap because
// this is a UI-only read; a local 128KiB tail read per second is negligible and
// gives thousands of lines of scrollback when the user pauses the live tail.
const DETAIL_TAIL_BYTES = 128 * 1024;


function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString();
}

function formatCount(value: number): string {
  return value.toString();
}

function pluralSuffix(count: number): '' | 's' {
  return count === 1 ? '' : 's';
}

function formatExitCodeText(exitCode: BgTask['exitCode']): string {
  return typeof exitCode === 'number' ? ` exit=${formatCount(exitCode)}` : '';
}

function formatPidText(pid: BgTask['pid']): string {
  return typeof pid === 'number' ? ` · pid ${formatCount(pid)}` : '';
}

/** Normalize raw output bytes into display lines, dropping only the trailing empty line from a final newline. */
function toOutputLines(content: string): string[] {
  return content
    .replace(/\r/g, '')
    .split('\n')
    .filter((line, index, array) => line.length > 0 || index < array.length - 1);
}


function statusLabel(status: BgTaskSnapshot['status']): string {
  if (status === 'completed') return 'done';
  if (status === 'failed') return 'error';
  if (status === 'killed') return 'stopped';
  return 'running';
}

function statusColor(
  theme: TaskManagerTheme,
  status: BgTaskSnapshot['status'],
  text = statusLabel(status),
): string {
  if (status === 'completed') return theme.fg('success', text);
  if (status === 'failed') return theme.fg('error', text);
  if (status === 'killed') return theme.fg('warning', text);
  return theme.fg('accent', text);
}

function taskAge(task: BgTask, now = Date.now()): string {
  return formatDuration((task.endTime ?? now) - task.startTime);
}

function formatContextUsage(task: BgTask): string {
  const usage = task.contextUsage;
  if (!usage?.contextWindow) return '—';
  const window = formatCompactNumber(usage.contextWindow);
  if (usage.percent === null || usage.tokens === null) return `?/${window}`;
  return `${usage.percent.toFixed(1)}%/${window}`;
}

function formatContextDetail(task: BgTask): string {
  const usage = task.contextUsage;
  if (!usage?.contextWindow) return 'not reported by this background task';
  const window = formatCompactNumber(usage.contextWindow);
  if (usage.percent === null || usage.tokens === null) return `unknown tokens / ${window} window`;
  return `${usage.percent.toFixed(1)}% of ${window} window (${formatCompactNumber(usage.tokens)} tokens)`;
}

function formatTokenUsage(task: BgTask): string {
  const usage = task.tokenUsage;
  if (!usage || usage.totalTokens <= 0) return '';
  return `tok ${formatCompactNumber(usage.totalTokens)}`;
}

function formatTokenDetail(task: BgTask): string {
  const usage = task.tokenUsage;
  if (!usage || usage.totalTokens <= 0) return 'not reported by this background task';
  const parts = [
    `input ${formatCompactNumber(usage.input)}`,
    `output ${formatCompactNumber(usage.output)}`,
    `cache read ${formatCompactNumber(usage.cacheRead)}`,
    `cache write ${formatCompactNumber(usage.cacheWrite)}`,
    `total ${formatCompactNumber(usage.totalTokens)}`,
  ];
  return parts.join(' · ');
}

function formatToolUsage(task: BgTask): string {
  const usage = task.toolUsage;
  if (!usage || (usage.total <= 0 && usage.failed <= 0)) return '';
  const total = formatCount(usage.total);
  const failed = formatCount(usage.failed);
  return usage.failed > 0 ? `tools ${total}/${failed} failed` : `tools ${total}`;
}

function formatToolDetail(task: BgTask): string {
  const usage = task.toolUsage;
  if (!usage || (usage.total <= 0 && usage.failed <= 0))
    return 'not reported by this background task';
  const byName = Object.entries(usage.byName)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([name, count]) => `${name} ${formatCount(count)}`);
  const parts = [`${formatCount(usage.total)} total`];
  if (usage.failed > 0) parts.push(`${formatCount(usage.failed)} failed`);
  parts.push(...byName);
  return parts.join(' · ');
}

function shortModelName(model: string): string {
  const slash = model.lastIndexOf('/');
  return slash >= 0 ? model.slice(slash + 1) : model;
}

function formatModel(task: BgTask): string {
  if (!task.model) return '';
  return `model ${shortModelName(task.model)}`;
}

function formatModelDetail(task: BgTask): string {
  if (!task.model) return 'not reported by this background task';
  return task.model;
}

function contextColor(theme: TaskManagerTheme, task: BgTask, text: string): string {
  const percent = task.contextUsage?.percent ?? 0;
  if (percent > 90) return theme.fg('error', text);
  if (percent > 70) return theme.fg('warning', text);
  return theme.fg('dim', text);
}

function sortTasksForUi(tasks: BgTask[]): BgTask[] {
  const rank = (task: BgTask) =>
    task.status === 'running' ? 0 : task.status === 'failed' ? 1 : task.status === 'killed' ? 2 : 3;
  return [...tasks].sort((a, b) => {
    const rankDiff = rank(a) - rank(b);
    if (rankDiff !== 0) return rankDiff;
    return (b.endTime ?? b.startTime) - (a.endTime ?? a.startTime);
  });
}

export type TaskManagerResult = 'closed';

export interface StopAllResult {
  stopped: number;
  failures: string[];
}

export interface TaskManagerOptions {
  zh?: boolean;
  initialTaskId?: string;
  getTasks: () => BgTask[];
  stopTask: (task: BgTask) => Promise<void>;
  stopAllRunning: () => Promise<StopAllResult>;
  rerunTask: (task: BgTask) => Promise<BgTask>;
  showOutputPath: (task: BgTask) => void;
  openOutput?: OutputViewer;
  markSeen: (taskId: string) => void;
  isSeen: (taskId: string) => boolean;
}

export class BackgroundTasksManager implements Component {
  private mode: 'list' | 'detail' = 'list';
  private selectedIndex = 0;
  private listScroll = 0;
  private detailTaskId: string | undefined;
  private showHistory = false;
  private detailLines: string[] = [];
  private detailFollow = true;
  private detailScrollTop = 0;
  private tailBytesRead = 0;
  private tailTotalBytes = 0;
  private tailTruncated = false;
  private tailError: string | undefined;
  private actionMessage: string | undefined;
  private confirmStopAllArmed = false;
  private readonly lastBytesByTask = new Map<string, number>();
  private readonly recentActivityByTask = new Map<string, { delta: number; timestamp: number }>();
  private refreshTimer: NodeJS.Timeout;
  private readonly frame: DockFrame;
  private get bodyRows() { return Math.max(1, this.frame.rows - Number(!!this.actionMessage)); }
  private get listRows() { return Math.max(1, Math.min(14, this.bodyRows - 1)); }
  private get logRows() { return Math.max(1, Math.min(12, this.bodyRows - 1)); }
  private selectedId?: string;
  private infoScroll?: number;

  constructor(
    private readonly tui: Pick<TUI, 'requestRender'> & { terminal: Pick<TUI['terminal'], 'rows'> },
    private readonly theme: TaskManagerTheme,
    private readonly done: (result: TaskManagerResult) => void,
    private readonly options: TaskManagerOptions,
  ) {
    this.frame = new DockFrame(tui, options.zh, theme);
    if (options.initialTaskId) {
      this.detailTaskId = options.initialTaskId;
      this.mode = 'detail';
      this.options.markSeen(options.initialTaskId);
      void this.refreshTail();
    } else {
      const allTasks = options.getTasks();
      const hasRunning = allTasks.some((task) => task.status === 'running');
      const hasFinished = allTasks.some((task) => task.status !== 'running');
      if (!hasRunning && hasFinished) this.showHistory = true;
    }
    this.refreshTimer = setInterval(() => {
      if (this.mode === 'detail') void this.refreshTail();
      this.tui.requestRender();
    }, STATUS_INTERVAL_MS);
  }

  dispose(): void {
    clearInterval(this.refreshTimer);
  }

  invalidate(): void {
    this.tui.requestRender();
  }

  handleMouse(event: TuiMouseEvent) {
    return this.frame.mouse(event, data => this.handleInput(data), id => {
      const index = this.currentTasks().findIndex(task => task.id === id);
      if (index < 0) return;
      this.confirmStopAllArmed = false;
      this.selectedId = id;
      this.selectedIndex = index;
      this.openDetail(id);
    });
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return;
    const stopAllKey = data === 'a' || data === 'A' || data === 'K';
    if (!stopAllKey) this.confirmStopAllArmed = false;
    this.actionMessage = undefined;

    if (this.mode === 'detail' && matchesKey(data, 'escape')) return this.handleDetailInput('\x1b[D');
    if (
      matchesKey(data, 'escape') ||
      data === 'q' ||
      data === 'Q' ||
      data === 'x' ||
      data === 'X'
    ) {
      this.close();
      return;
    }

    if (this.mode === 'detail') {
      this.handleDetailInput(data);
      return;
    }
    this.handleListInput(data);
  }

  render(width: number): string[] {
    const boxWidth = Math.max(1, width);
    return this.mode === 'detail' ? this.renderDetail(boxWidth) : this.renderList(boxWidth);
  }

  private close(): void {
    this.done('closed');
  }

  private handleListInput(data: string): void {
    const tasks = this.currentTasks();
    this.followSelection(tasks);
    if (tasks.length === 0) {
      if (data === 'h' || data === 'H') {
        this.showHistory = !this.showHistory;
        this.tui.requestRender();
      }
      return;
    }
    if (matchesKey(data, 'up')) {
      this.selectedIndex = Math.max(0, this.selectedIndex - 1);
      this.ensureSelectionVisible();
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, 'down')) {
      this.selectedIndex = Math.min(tasks.length - 1, this.selectedIndex + 1);
      this.ensureSelectionVisible();
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, 'pageUp')) {
      this.selectedIndex = Math.max(0, this.selectedIndex - this.listRows);
      this.ensureSelectionVisible();
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, 'pageDown')) {
      this.selectedIndex = Math.min(tasks.length - 1, this.selectedIndex + this.listRows);
      this.ensureSelectionVisible();
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, 'return') || matchesKey(data, 'right')) {
      const task = tasks[this.selectedIndex];
      if (!task) return;
      this.openDetail(task.id);
      return;
    }
    if (data === 'k') {
      const task = tasks[this.selectedIndex];
      if (task) void this.stopTaskFromUi(task);
      return;
    }
    if (data === 'K' || data === 'a' || data === 'A') {
      void this.stopAllFromUi();
      return;
    }
    if (data === 'R') {
      const task = tasks[this.selectedIndex];
      if (task) void this.rerunTaskFromUi(task);
      return;
    }
    if (data === 'o' || data === 'O') {
      const task = tasks[this.selectedIndex];
      if (task) void this.openOutputFromUi(task);
      return;
    }
    if (data === 'c' || data === 'C') {
      const task = tasks[this.selectedIndex];
      if (task) this.showOutputPathFromUi(task);
      return;
    }
    if (data === 'h' || data === 'H') {
      this.showHistory = !this.showHistory;
      this.selectedIndex = 0;
      this.selectedId = undefined;
      this.listScroll = 0;
      this.tui.requestRender();
    }
  }

  private handleDetailInput(data: string): void {
    const task = this.detailTask();
    if (data === 'i') {
      this.infoScroll = this.infoScroll === undefined ? 0 : undefined;
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, 'left')) {
      this.mode = 'list';
      this.detailTaskId = undefined;
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, 'up')) {
      this.scrollDetail(-1);
      return;
    }
    if (matchesKey(data, 'down')) {
      this.scrollDetail(1);
      return;
    }
    if (matchesKey(data, 'pageUp')) {
      this.scrollDetail(-this.logRows);
      return;
    }
    if (matchesKey(data, 'pageDown')) {
      this.scrollDetail(this.logRows);
      return;
    }
    if (data === 'r') {
      this.detailFollow = true;
      this.detailScrollTop = 0;
      void this.refreshTail();
      return;
    }
    if (data === 'R' && task) {
      void this.rerunTaskFromUi(task);
      return;
    }
    if (data === 'k' && task) {
      void this.stopTaskFromUi(task);
      return;
    }
    if ((data === 'o' || data === 'O') && task) void this.openOutputFromUi(task);
    if ((data === 'c' || data === 'C') && task) {
      this.showOutputPathFromUi(task);
    }
  }

  private currentTasks(): BgTask[] {
    const allTasks = this.options.getTasks();
    let visible = this.showHistory
      ? allTasks
      : allTasks.filter((task) => task.status === 'running');
    if (
      !this.showHistory &&
      visible.length === 0 &&
      allTasks.some((task) => task.status !== 'running')
    ) {
      this.showHistory = true;
      visible = allTasks;
    }
    return sortTasksForUi(visible);
  }

  private detailTask(): BgTask | undefined {
    return this.options.getTasks().find((task) => task.id === this.detailTaskId);
  }

  private openDetail(taskId: string): void {
    this.detailTaskId = taskId;
    this.mode = 'detail';
    this.infoScroll = undefined;
    this.detailLines = [];
    this.detailFollow = true;
    this.detailScrollTop = 0;
    this.tailError = undefined;
    this.options.markSeen(taskId);
    void this.refreshTail();
    this.tui.requestRender();
  }

  private followSelection(tasks: BgTask[]): void {
    const index = tasks.findIndex(t => t.id === this.selectedId);
    if (index >= 0) this.selectedIndex = index;
    this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, tasks.length - 1));
  }

  private ensureSelectionVisible(): void {
    this.selectedId = this.currentTasks()[this.selectedIndex]?.id;
    if (this.selectedIndex < this.listScroll) this.listScroll = this.selectedIndex;
    if (this.selectedIndex >= this.listScroll + this.listRows)
      this.listScroll = this.selectedIndex - this.listRows + 1;
  }

  private async stopTaskFromUi(task: BgTask): Promise<void> {
    if (task.status !== 'running') {
      this.actionMessage = `${taskDisplayName(task)} is ${task.status}; nothing to stop.`;
      this.tui.requestRender();
      return;
    }
    this.actionMessage = `Stopping ${taskDisplayName(task)}…`;
    this.tui.requestRender();
    try {
      await this.options.stopTask(task);
      this.actionMessage = `Stopped ${taskDisplayName(task)}.`;
    } catch (error) {
      this.actionMessage = `Stop failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    this.tui.requestRender();
  }

  private async stopAllFromUi(): Promise<void> {
    const running = this.options.getTasks().filter((task) => task.status === 'running');
    if (running.length === 0) {
      this.actionMessage = 'No running background tasks to stop.';
      this.tui.requestRender();
      return;
    }
    if (!this.confirmStopAllArmed) {
      this.confirmStopAllArmed = true;
      this.actionMessage = `Press a/K again to stop all ${formatCount(running.length)} running task${pluralSuffix(running.length)}.`;
      this.tui.requestRender();
      return;
    }

    this.confirmStopAllArmed = false;
    this.actionMessage = `Stopping ${formatCount(running.length)} running task${pluralSuffix(running.length)}…`;
    this.tui.requestRender();
    try {
      const result = await this.options.stopAllRunning();
      this.actionMessage =
        result.failures.length > 0
          ? `Stopped ${formatCount(result.stopped)}; ${formatCount(result.failures.length)} failed: ${result.failures.join('; ')}`
          : `Stopped ${formatCount(result.stopped)} running task${pluralSuffix(result.stopped)}.`;
    } catch (error) {
      this.actionMessage = `Stop-all failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    this.tui.requestRender();
  }

  private async rerunTaskFromUi(task: BgTask): Promise<void> {
    this.actionMessage = `Rerunning ${taskDisplayName(task)}…`;
    this.tui.requestRender();
    try {
      const rerun = await this.options.rerunTask(task);
      this.showHistory = false;
      const tasks = this.currentTasks();
      const index = tasks.findIndex((candidate) => candidate.id === rerun.id);
      if (index >= 0) {
        this.selectedIndex = index;
        this.ensureSelectionVisible();
      }
      this.actionMessage = `Reran as ${taskDisplayName(rerun)} (${rerun.id}).`;
    } catch (error) {
      this.actionMessage = `Rerun failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    this.tui.requestRender();
  }

  private async openOutputFromUi(task: BgTask): Promise<void> {
    if (!this.options.openOutput) return;
    try {
      await this.options.openOutput(task.id);
      if (task.status !== 'running') this.options.markSeen(task.id);
      const name = sanitizeTerminalText(taskDisplayName(task));
      this.actionMessage = this.frame.t(`已打开输出：${name}`, `Opened output of ${name}.`);
    } catch (error) {
      const reason = sanitizeTerminalText(error instanceof Error ? error.message : String(error));
      this.actionMessage = this.frame.t(`打开失败：${reason}`, `Open failed: ${reason}`);
    }
    this.tui.requestRender();
  }

  private showOutputPathFromUi(task: BgTask): void {
    this.options.showOutputPath(task);
    this.actionMessage = `Output path shown for ${taskDisplayName(task)}.`;
    this.tui.requestRender();
  }

  /** Scroll the detail output window. Scrolling up pauses the live tail; reaching the bottom resumes it. */
  private scrollDetail(delta: number): void {
    if (this.infoScroll !== undefined) {
      this.infoScroll = Math.max(0, this.infoScroll + delta);
      this.tui.requestRender();
      return;
    }
    const maxTop = Math.max(0, this.detailLines.length - this.logRows);
    if (maxTop === 0) return;
    if (this.detailFollow) {
      this.detailFollow = false;
      this.detailScrollTop = maxTop;
    }
    this.detailScrollTop = Math.min(maxTop, Math.max(0, this.detailScrollTop + delta));
    if (this.detailScrollTop >= maxTop) {
      this.detailFollow = true;
      this.detailScrollTop = 0;
      void this.refreshTail();
    }
    this.tui.requestRender();
  }

  private async refreshTail(): Promise<void> {
    const task = this.detailTask();
    if (!task) return;
    // While the user has scrolled up, the buffer is frozen so their view stays stable.
    if (!this.detailFollow) return;
    try {
      if (!existsSync(task.outputAbsPath)) {
        this.detailLines = [];
        this.tailBytesRead = 0;
        this.tailTotalBytes = 0;
        this.tailTruncated = false;
        this.tailError = `Output file not found: ${task.outputPath}`;
        this.tui.requestRender();
        return;
      }
      const read = await boundedRead(task.outputAbsPath, DETAIL_TAIL_BYTES, true);
      if (task.id !== this.detailTaskId || !this.detailFollow) return;
      this.detailLines = toOutputLines(read.content);
      this.tailBytesRead = read.bytesRead;
      this.tailTotalBytes = read.totalBytes;
      this.tailTruncated = read.truncated;
      this.tailError = undefined;
    } catch (error) {
      this.tailError = `Output read failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    this.tui.requestRender();
  }

  private activityLabel(task: BgTask): string {
    if (task.status !== 'running') return '';
    const now = Date.now();
    const previous = this.lastBytesByTask.get(task.id);
    this.lastBytesByTask.set(task.id, task.bytesWritten);
    if (previous !== undefined && task.bytesWritten > previous) {
      const delta = task.bytesWritten - previous;
      this.recentActivityByTask.set(task.id, { delta, timestamp: now });
      return `+${formatSize(delta)} ↑`;
    }
    const recent = this.recentActivityByTask.get(task.id);
    if (recent && now - recent.timestamp < 3000) return `+${formatSize(recent.delta)} ↑`;
    return '';
  }

  private renderList(width: number): string[] {
    const tasks = this.currentTasks();
    this.followSelection(tasks);
    this.ensureSelectionVisible();
    this.listScroll = Math.min(this.listScroll, Math.max(0, tasks.length - this.listRows));

    const allTasks = this.options.getTasks();
    const allRunning = allTasks.filter((task) => task.status === 'running').length;
    const historyCount = allTasks.length - allRunning;
    const unseenFailed = allTasks.filter(
      (task) => task.status === 'failed' && !this.options.isSeen(task.id),
    ).length;
    const unseenStopped = allTasks.filter(
      (task) => task.status === 'killed' && !this.options.isSeen(task.id),
    ).length;
    const unseenDone = allTasks.filter(
      (task) => task.status === 'completed' && !this.options.isSeen(task.id),
    ).length;
    const unread = unseenFailed + unseenStopped + unseenDone;
    const subtitleParts = this.showHistory
      ? [`${formatCount(allRunning)} active`, `${formatCount(historyCount)} history`]
      : allRunning > 0
        ? [`${formatCount(allRunning)} active shell${pluralSuffix(allRunning)}`]
        : ['No active shells'];
    if (unseenFailed) subtitleParts.push(`${formatCount(unseenFailed)} failed`);
    if (unseenStopped) subtitleParts.push(`${formatCount(unseenStopped)} stopped`);
    if (unseenDone) subtitleParts.push(`${formatCount(unseenDone)} done`);
    if (unread) subtitleParts.push(`${formatCount(unread)} unread`);
    const subtitle = subtitleParts.join(' · ');

    const visible = tasks.slice(this.listScroll, this.listScroll + this.listRows);
    const body: string[] = [];
    if (tasks.length === 0) {
      const message =
        allTasks.length === 0
          ? '  No background tasks in this session.'
          : this.showHistory
            ? '  No background tasks in this view.'
            : '  No running background tasks. Press h to show recent history.';
      body.push(this.theme.fg('dim', message));
    } else {
      const maxNameWidth = Math.max(12, width - 78);
      for (let i = 0; i < visible.length; i++) {
        const task = visible[i];
        if (!task) continue;
        const index = this.listScroll + i;
        const selected = index === this.selectedIndex;
        const pointer = selected ? '›' : ' ';
        const unseen = task.status !== 'running' && !this.options.isSeen(task.id);
        const unreadMark = unseen ? this.theme.fg('warning', '●') : ' ';
        const rawName = truncateChars(taskDisplayName(task), maxNameWidth);
        const name =
          task.status === 'failed'
            ? this.theme.fg('error', rawName)
            : task.status === 'killed'
              ? this.theme.fg('warning', rawName)
              : task.status === 'completed'
                ? this.theme.fg('success', rawName)
                : this.theme.fg('text', rawName);
        const status = statusColor(this.theme, task.status, statusLabel(task.status));
        const runtime = taskAge(task);
        const size = formatSize(task.bytesWritten);
        const context = formatContextUsage(task);
        const contextText = ` ${contextColor(this.theme, task, `ctx ${context}`)}`;
        const model = formatModel(task);
        const modelText = model ? ` ${this.theme.fg('dim', model)}` : '';
        const tokenUsage = formatTokenUsage(task);
        const tokenText = tokenUsage ? ` ${this.theme.fg('dim', tokenUsage)}` : '';
        const toolUsage = formatToolUsage(task);
        const toolText = toolUsage ? ` ${this.theme.fg('dim', toolUsage)}` : '';
        const activity = this.activityLabel(task);
        const activityText = activity ? ` ${this.theme.fg('warning', activity)}` : '';
        const exit =
          task.status !== 'running' ? this.theme.fg('dim', formatExitCodeText(task.exitCode)) : '';
        const row = ` ${pointer} ${unreadMark} ${name} ${this.theme.fg('dim', task.id)} ${this.theme.fg('dim', '·')} ${status}${exit} ${this.theme.fg('dim', `${runtime} ${size}`)}${contextText}${modelText}${tokenText}${toolText}${activityText}`;
        body.push(row);
      }
    }
    if (this.actionMessage) body.push(this.theme.fg('warning', `  ${this.actionMessage}`));
    const buttons = dockButtons(this.frame, false);
    buttons.splice(1, 0, [this.frame.t('h 历史', 'h History'), 'h']);
    if (this.options.openOutput) buttons.splice(1, 0, [this.frame.t('o 输出', 'o Output'), 'o']);
    buttons.push([this.frame.t('c 路径', 'c Path'), 'c']);
    body.push(this.theme.fg('dim', this.frame.t(' k 停止 · a 全部停止 · R 重跑', ' k stop · a stop all · R rerun')));
    const summary = this.frame.zh ? `运行 ${allRunning} · 历史 ${historyCount} · 未读 ${unread}` : subtitle;
    return this.frame.render(width, this.frame.t('后台任务', 'Background tasks'),
      `${tasks.length ? this.selectedIndex + 1 : 0}/${tasks.length}  ${summary}`, body, buttons,
      visible.map(task => task.id), tasks.length ? this.selectedIndex - this.listScroll : -1);
  }

  private renderDetail(width: number): string[] {
    const task = this.detailTask();
    if (!task) {
      this.mode = 'list';
      return this.renderList(width);
    }
    const name = taskDisplayName(task);
    const body = this.infoScroll === undefined ? this.renderLogs() : this.renderInfo(task, width);
    const buttons = dockButtons(this.frame, true);
    if (this.options.openOutput) buttons.splice(1, 0, [this.frame.t('o 输出', 'o Output'), 'o']);
    buttons.splice(1, 0, [this.infoScroll !== undefined ? this.frame.t('i 日志', 'i Logs') : this.frame.t('i 信息', 'i Info'), 'i']);
    buttons.push([this.frame.t('r 刷新', 'r Refresh'), 'r'], [this.frame.t('c 路径', 'c Path'), 'c']);
    if (this.infoScroll !== undefined) {
      this.infoScroll = Math.min(this.infoScroll, Math.max(0, body.length - this.bodyRows));
      body.splice(0, this.infoScroll);
    }
    if (this.actionMessage) body.unshift(this.theme.fg('warning', ` ${this.actionMessage}`));
    const subtitle = `${task.id} · ${task.status} · ${taskAge(task)} · ${this.frame.t('k 停止 · R 重跑', 'k stop · R rerun')}`;
    return this.frame.render(width, name, subtitle, body, buttons, [], -1, true);
  }

  private renderInfo(task: BgTask, width: number) {
    const name = taskDisplayName(task);
    const status = statusColor(this.theme, task.status);
    const exit = formatExitCodeText(task.exitCode);
    const body: string[] = [
      ` ${this.theme.fg('toolTitle', 'Name:')} ${this.theme.fg('accent', name)}`,
      ` ${this.theme.fg('toolTitle', 'ID:')} ${this.theme.fg('accent', task.id)}`,
      ` ${this.theme.fg('toolTitle', 'Status:')} ${status}${this.theme.fg('dim', exit)}`,
      ` ${this.theme.fg('toolTitle', 'Runtime:')} ${taskAge(task)}${this.theme.fg('dim', formatPidText(task.pid))}`,
      ` ${this.theme.fg('toolTitle', 'Started:')} ${formatTime(task.startTime)}${task.endTime ? this.theme.fg('dim', ` · ended ${formatTime(task.endTime)}`) : ''}`,
      ` ${this.theme.fg('toolTitle', 'Output:')} ${this.theme.fg('accent', task.outputPath)}`,
    ];
    if (task.description && compactWhitespace(task.description) !== compactWhitespace(name)) {
      body.push(
        ` ${this.theme.fg('toolTitle', 'Description:')} ${truncateToWidth(task.description, Math.max(1, width - 16))}`,
      );
    }
    const modelDetail = formatModelDetail(task);
    body.push(
      ` ${this.theme.fg('toolTitle', 'Model:')} ${task.model ? this.theme.fg('accent', modelDetail) : this.theme.fg('dim', modelDetail)}`,
    );
    const context = formatContextDetail(task);
    body.push(
      ` ${this.theme.fg('toolTitle', 'Context:')} ${contextColor(this.theme, task, context)}`,
    );
    body.push(
      ` ${this.theme.fg('toolTitle', 'Tokens:')} ${this.theme.fg('dim', formatTokenDetail(task))}`,
    );
    body.push(
      ` ${this.theme.fg('toolTitle', 'Tools:')} ${this.theme.fg('dim', formatToolDetail(task))}`,
    );
    body.push(
      ` ${this.theme.fg('toolTitle', 'Command:')} ${truncateToWidth(task.command, Math.max(1, width - 13))}`,
    );
    if (task.error) body.push(` ${this.theme.fg('error', `Error: ${task.error}`)}`);
    return body;
  }

  private renderLogs() {
    const maxTop = Math.max(0, this.detailLines.length - this.logRows);
    const start = this.detailFollow ? maxTop : Math.min(this.detailScrollTop, maxTop);
    const lines = this.detailLines.slice(start, start + this.logRows).map(line => this.theme.fg('toolOutput', line));
    if (this.tailError) return [this.theme.fg('error', this.tailError)];
    if (!lines.length) return [this.theme.fg('dim', this.frame.t(' 暂无输出', ' No output yet'))];
    lines.push(this.theme.fg('dim', this.outputStatusLine()));
    return lines;
  }

  private outputStatusLine(): string {
    const total = this.detailLines.length;
    if (!this.detailFollow && total > 0) {
      const maxTop = Math.max(0, total - this.logRows);
      const start = Math.min(this.detailScrollTop, maxTop);
      const end = Math.min(total, start + this.logRows);
      return `lines ${formatCount(start + 1)}\u2013${formatCount(end)} of ${formatCount(total)} · ↑/↓ PgUp/PgDn scroll · ↓ at bottom follows`;
    }
    const suffix = this.tailTruncated ? ` of ${formatSize(this.tailTotalBytes)}` : '';
    return `following tail ${formatSize(this.tailBytesRead)}${suffix} · ↑ scroll`;
  }
}
