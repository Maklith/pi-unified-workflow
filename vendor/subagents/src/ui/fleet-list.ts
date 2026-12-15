/** Live agent and workflow summaries. The shared dock owns navigation and selection. */
import { isKeyRelease, matchesKey, MouseRegion, type Component, type TUI } from '@earendil-works/pi-tui';
import type { ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import type { WorkflowPanel } from '../../../../workflow-panel.ts';
import type { RunRow } from '../../../../workflow-render.ts';
import type { AgentManager } from '../agent-manager.js';
import { agentTree } from './agent-tree.js';
import type { AgentRecord, WidgetMode } from '../types.js';
import { showDock } from '../../../../workflow-dock.ts';
import { runStatus } from '../../../../workflow-render.ts';
import { type AgentActivity, panelAgent, ERROR_STATUSES, formatMs, getDisplayName } from './agent-widget.js';

export interface FleetWorkflow {
  id: string;
  name: string;
  status: 'running' | 'completed' | 'failed' | 'killed' | 'paused';
  doneCount: number;
  totalCount: number;
  phase: string;
  startedAt: number;
  completedAt?: number;
}

export class FleetList {
  private ui?: ExtensionUIContext;
  private tui?: TUI;
  private lastMode?: string;
  private unsubscribe?: () => void;
  private timer?: ReturnType<typeof setInterval>;
  private enabled = true;
  private hasRows = false;
  private finishedAge = new Map<string, number>();
  private workflowSource: () => readonly FleetWorkflow[] = () => [];
  private onMode?: (mode: string) => void;

  constructor(
    private manager: AgentManager,
    private activity: Map<string, AgentActivity>,
    private panel?: WorkflowPanel,
    private showCost = () => false,
    private showModel = () => false,
    private widgetMode: () => WidgetMode = () => "background",
  ) {}

  setEnabled(value: boolean) { this.enabled = value; this.update(); }
  setTuiModeObserver(observer: (mode: string) => void) { this.onMode = observer; }
  setWorkflowSource(source: () => readonly FleetWorkflow[]) { this.workflowSource = source; }

  setUICtx(ui: ExtensionUIContext) {
    if (!this.panel?.enabled || this.ui === ui) return;
    this.unsubscribe?.();
    this.ui = ui;
    this.unsubscribe = ui.onTerminalInput(data => this.handleKey(data));
  }

  // Pi invokes raw input listeners even when a dialog has keyboard focus.
  editorHasFocus() {
    const focused = (this.tui as unknown as { focusedComponent?: { getText?: unknown; setText?: unknown } })?.focusedComponent;
    return !this.panel?.dockOpen && (!focused || (typeof focused.getText === 'function' && typeof focused.setText === 'function'));
  }

  handleKey(data: string) {
    if (!this.enabled || !this.hasRows || !this.panel?.enabled || isKeyRelease(data) || !this.editorHasFocus()) return;
    if (this.ui?.getEditorText() === '' && matchesKey(data, 'down')) {
      void this.panel.open({ dock: 'agents' });
      return { consume: true };
    }
  }

  conversationLink(child: Component, state: { agentId?: string }): Component {
    return new MouseRegion(child, event => {
      if (event.type !== 'click' || event.button !== 'left' || !state.agentId || !this.panel?.enabled || !this.editorHasFocus()) return;
      const record = this.manager.getRecord(state.agentId);
      if (!record || record.workflowId !== undefined) return;
      void this.panel.open({ dock: 'agents', id: record.id });
      return { handled: true };
    });
  }

  markRunning(id: string) { this.finishedAge.delete(id); }
  markFinished(id: string) { if (!this.finishedAge.has(id)) this.finishedAge.set(id, 0); }
  onTurnStart() {
    for (const [id, age] of this.finishedAge) this.finishedAge.set(id, age + 1);
    this.update();
  }

  async openDock(ui: ExtensionUIContext, initial: string | undefined, actions: {
    current(): boolean;
    manage(): Promise<void>;
    workflow(id: string): Promise<void> | void;
    conversation(record: AgentRecord): Promise<void>;
  }) {
    const zh = this.panel?.zh ?? false;
    while (actions.current()) {
      const choice = await showDock(ui, {
        title: zh ? '代理与流程' : 'Agents & workflows', zh, initial, manage: true,
        items: () => [
          ...this.workflowSource().map(run => ({ id: run.id, status: runStatus(run.status, zh),
            label: `${run.name}  ${run.doneCount}/${run.totalCount}  ${run.phase}` })),
          ...agentTree(this.manager.listAgents().filter(a => a.workflowId === undefined)).map(({ record: a, prefix }) => ({
            id: a.id, status: runStatus(a.status, zh),
            label: `${prefix}${a.alias || a.handle || getDisplayName(a.type)}  ${a.description}  ·  ${formatMs((a.completedAt ?? Date.now()) - a.startedAt)}  ·  ${a.id}`,
          })),
        ],
      });
      if (!choice || !actions.current()) return;
      if (choice === 'manage') return actions.manage();
      initial = choice.id;
      if (this.workflowSource().some(run => run.id === choice.id)) await actions.workflow(choice.id);
      else {
        const record = this.manager.getRecord(choice.id);
        if (record) await actions.conversation(record);
      }
    }
  }

  update() {
    if (!this.ui || !this.panel?.enabled) return;
    const now = Date.now();
    const active = (r: { status: string; completedAt?: number }) =>
      ['running', 'queued', 'paused'].includes(r.status) || (r.completedAt != null && now - r.completedAt < 4000);
    const runs = this.enabled ? this.workflowSource().filter(active) : [];
    const rows: RunRow[] = runs.map(run => ({
      id: run.id, workflow: true, status: run.status, name: run.name, detail: run.phase,
      stats: `${run.doneCount}/${run.totalCount} · ${formatMs((run.completedAt ?? now) - run.startedAt)}`,
    }));
    const all = this.manager.listAgents().filter(a => a.workflowId === undefined);
    const mode = this.widgetMode();
    const byId = new Map(all.map(a => [a.id, a]));
    for (const id of this.finishedAge.keys()) if (!byId.has(id)) this.finishedAge.delete(id);
    const visible = new Set<AgentRecord>();
    let ticking = runs.length > 0;
    for (const a of all) {
      if (this.enabled && active(a)) {
        ticking = true;
        // Include settled parents while any descendant is still active.
        for (let p: AgentRecord | undefined = a; p && !visible.has(p); p = p.parentAgentId ? byId.get(p.parentAgentId) : undefined) visible.add(p);
      } else if (!a.parentAgentId && mode !== 'off' && (mode === 'all' || a.isBackground !== false)) {
        if (!a.completedAt) ticking = true;
        else if ((this.finishedAge.get(a.id) ?? 0) >= (ERROR_STATUSES.has(a.status) ? 2 : 1)) continue;
        visible.add(a);
      }
    }
    for (const { record, prefix } of agentTree([...visible].sort((a, b) => a.startedAt - b.startedAt))) {
      rows.push({ ...panelAgent(record, this.showCost(), this.showModel(), this.activity.get(record.id), this.enabled), prefix });
    }
    this.hasRows = rows.length > 0;
    if (ticking && !this.timer) this.timer = setInterval(() => this.update(), 500);
    if (!ticking) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (!this.hasRows) return this.panel.set('fleet', undefined);
    this.panel.set('fleet', { rows, keyboard: this.enabled, connect: tui => {
      this.tui = tui;
      if (tui.mode !== this.lastMode) {
        this.lastMode = tui.mode;
        this.onMode?.(tui.mode);
      }
    } });
  }

  dispose() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.ui = undefined;
    this.tui = undefined;
    this.lastMode = undefined;
    this.hasRows = false;
    this.finishedAge.clear();
    this.panel?.set('fleet', undefined);
  }
}
