import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import { MouseRegion, type Component, type TUI, type TuiMouseEvent, type TuiMouseEventResult } from '@earendil-works/pi-tui';
import { loadUnifiedConfigSection } from './unified-config.ts';
import { ASK_USER_BLOCKED_EVENT, type AskUserBlockedEventPayload } from './vendor/ask-user-question/events.ts';
import { renderPanel, type DockTarget, type PanelState } from './workflow-render.ts';

const KEY = 'pi-unified-workflow';

/** One owner per extension activation. Only active in TUI sessions. */
export class WorkflowPanel {
  private ui?: ExtensionUIContext;
  private tui?: TUI;
  private mounted = false;
  private state: PanelState = {};
  private compact = false;
  private chinese = false;
  private hitRows: (DockTarget | undefined)[] = [];
  private ctx?: ExtensionContext;
  private busy = false;
  readonly docks: Partial<Record<DockTarget['dock'], (ctx: ExtensionContext, id?: string) => Promise<void>>> = {};
  get zh() { return this.chinese; }
  get dockOpen() { return this.busy; }

  async open(target: DockTarget) {
    const ctx = this.ctx;
    const handler = this.docks[target.dock];
    if (!ctx || !handler || this.busy) return;
    this.busy = true;
    try { await handler(ctx, target.id); }
    catch (error) { if (this.ctx === ctx) ctx.ui.notify(String(error), 'error'); }
    finally { if (this.ctx === ctx) this.busy = false; }
  }

  link(child: Component, dock: DockTarget['dock']) {
    return new MouseRegion(child, event => {
      if (event.type !== 'click' || event.button !== 'left' || !this.ui || !this.docks[dock]) return;
      void this.open({ dock });
      return { handled: true };
    });
  }

  get enabled() { return !!this.ui; }

  constructor(pi: ExtensionAPI) {
    let unsubscribe: (() => void) | undefined;
    const reset = () => {
      unsubscribe?.();
      unsubscribe = undefined;
      const ui = this.ui;
      this.ui = undefined;
      this.ctx = undefined;
      this.busy = false;
      this.state = {};
      this.hitRows = [];
      this.tui = undefined;
      if (this.mounted) {
        this.mounted = false;
        ui?.setWidget(KEY, undefined);
      }
    };
    pi.on('session_start', (_, ctx) => {
      reset();
      if (!ctx.hasUI || ctx.mode !== 'tui') return;
      this.ui = ctx.ui;
      this.ctx = ctx;
      const settings = loadUnifiedConfigSection<{ mode?: string; language?: string }>('panel', ctx.cwd, ctx.isProjectTrusted?.() === true);
      this.compact = settings.mode === 'compact';
      this.chinese = settings.language === 'zh' || (settings.language !== 'en' && Intl.DateTimeFormat().resolvedOptions().locale.startsWith('zh'));
      const questions = new Set<string>();
      unsubscribe = pi.events.on(ASK_USER_BLOCKED_EVENT, event => {
        const payload = event as AskUserBlockedEventPayload;
        if (typeof payload?.active !== 'boolean') return;
        const id = payload.toolCallId ?? '';
        if (payload.active) questions.add(id);
        else questions.delete(id);
        this.set('questions', questions.size || undefined);
      });
    });
    pi.on('session_shutdown', reset);
    pi.registerCommand('workflow', {
      description: 'Toggle the workflow panel or choose /workflow compact | full',
      handler: async (args, ctx) => {
        const mode = args.trim();
        if (mode && mode !== 'compact' && mode !== 'full') {
          ctx.ui.notify('/workflow [compact | full]', 'warning');
          return;
        }
        if (!this.ui) return;
        this.compact = mode ? mode === 'compact' : !this.compact;
        this.tui?.requestRender(true);
        if (!this.mounted) ctx.ui.notify(this.chinese ? `工作流面板已切换为${this.compact ? '紧凑' : '完整'}模式，有任务时显示。`
          : `Workflow panel: ${this.compact ? 'compact' : 'full'}. Hidden while idle.`, 'info');
      },
    });
  }

  set<K extends keyof PanelState>(key: K, value: PanelState[K]): void {
    const ui = this.ui;
    if (!ui || this.state[key] === value) return;
    if (value === undefined) delete this.state[key];
    else this.state[key] = value;
    if (!Object.keys(this.state).length) {
      this.mounted = false;
      this.tui = undefined;
      this.hitRows = [];
      ui.setWidget(KEY, undefined);
    } else if (this.mounted) {
      this.tui?.requestRender();
    } else {
      this.mounted = true;
      ui.setWidget(KEY, (tui, theme) => {
        this.tui = tui;
        let pressed: DockTarget | undefined;
        let headerHits: ReturnType<typeof renderPanel>['headerHits'] = [];
        return {
          render: (width: number) => {
            this.state.fleet?.connect(tui);
            const view = renderPanel(this.state, ui.theme ?? theme, width, {
              compact: this.compact, chinese: this.chinese, expanded: ui.getToolsExpanded?.() === true,
              height: tui.terminal.rows, fullscreen: tui.mode === 'fullscreen',
            });
            this.hitRows = view.hitRows;
            headerHits = view.headerHits;
            return view.lines;
          },
          handleMouse: (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
            if (tui.mode !== 'fullscreen' || this.busy) return;
            // Pi synthesizes click on release. A repaint in between may move the rows.
            const hit = event.y === 0 ? headerHits.find(h => event.x >= h.start && event.x < h.end)?.target : this.hitRows[event.y];
            if (event.type === 'press') {
              pressed = event.button === 'left' ? hit : undefined;
              if (pressed) return { handled: true };
            }
            if (event.type === 'drag') pressed = undefined;
            if (event.type !== 'click' || event.button !== 'left') return;
            const target = pressed ?? hit;
            pressed = undefined;
            if (!target) return;
            void this.open(target);
            return { handled: true };
          },
          invalidate() {}, // Every frame reads the live theme and terminal size.
        };
      }, { placement: 'aboveEditor' });
    }
  }
}
