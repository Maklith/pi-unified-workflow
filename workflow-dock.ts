import type { ExtensionUIContext, Theme } from '@earendil-works/pi-coding-agent';
import { isKeyRelease, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component, type TUI, type TuiMouseEvent } from '@earendil-works/pi-tui';
import { sanitizeTerminalText as clean } from './vendor/todo/tool/sanitize.ts';

// Shared geometry and blue selection treatment adapted from pi-background-tasks.
export const dockOptions = {
  overlay: true, overlayOptions: { anchor: 'bottom-center', width: '96%', maxHeight: '60%', margin: { bottom: 1, left: 1, right: 1 } },
} as const;
// The background dock sizes its own content on every repaint; host clipping would hide controls.
export const backgroundDockOptions = {
  overlay: true, overlayOptions: { anchor: 'bottom-center', width: 118, margin: dockOptions.overlayOptions.margin },
} as const;
const blueBorder = (s: string) => `\x1b[38;2;83;160;215m${s}\x1b[0m`;
const padAnsi = (s: string, w: number) => s + ' '.repeat(Math.max(0, w - visibleWidth(s)));
const blue = (s: string) => `\x1b[48;2;183;223;255m\x1b[38;2;11;70;110m${s}\x1b[0m`;
export type DockButton = [label: string, key: string];
type Target = { key: string } | { id: string };
type Screen = Pick<TUI, 'requestRender'> & { terminal?: Pick<TUI['terminal'], 'rows'> };

/** All coordinates are local to the actual overlay, including its border. */
export class DockFrame {
  private hits: { y: number; start: number; end: number; target: Target }[] = [];
  private pressed?: Target;
  private capacity = 1;
  constructor(private screen: Screen, readonly zh = false, private jobTheme?: Pick<Theme, 'fg' | 'bg'>) {}
  t(zh: string, en: string) { return this.zh ? zh : en; }
  get height() {
    const rows = this.screen.terminal?.rows ?? 64;
    return Math.max(1, Math.floor(this.jobTheme ? rows * .9 : (rows - 1) * .6));
  }
  get rows() { return Math.max(1, this.height - (this.height >= 6 ? 5 : this.height >= 5 ? 4 : 2)); }

  render(width: number, title: string, subtitle: string, body: string[], buttons: DockButton[], ids: string[] = [], selected = -1, detail = false) {
    const inner = Math.max(1, width - 2);
    const theme = this.jobTheme;
    const border = (s: string) => theme ? theme.fg('borderAccent', s) : blueBorder(s);
    const highlight = theme ? (s: string) => theme.bg('selectedBg', s) : blue;
    const heading = (s: string) => theme ? theme.bg('customMessageBg', theme.fg('customMessageText', s)) : blue(s);
    const fit = (s: string) => padAnsi(truncateToWidth(s.replace(/[\r\n\u2028\u2029]+/gu, ' '), inner, '…'), inner);
    const row = (s: string) => border('│') + s + border('│');
    const lines: string[] = [];
    this.hits = [];
    const hit = (start: number, end: number, target: Target) => this.hits.push({ y: lines.length, start: start + 1, end: end + 1, target });
    if (this.height >= 5) lines.push(border(`╭${'─'.repeat(inner)}╮`));
    const back = detail && inner >= 13 ? this.t(' ‹ 返回 ', ' ‹ Back ') : '';
    const close = inner >= 5 ? ' [×] ' : '';
    if (back) hit(0, visibleWidth(back), { key: '\x1b[D' });
    if (close) hit(inner - 5, inner, { key: 'x' });
    const space = Math.max(0, inner - visibleWidth(back + close));
    lines.push(row(heading(back + padAnsi(truncateToWidth(' ' + clean(title), space, '…'), space) + close)));
    if (this.height >= 6) lines.push(row(heading(fit(` ${clean(subtitle)}`))));
    this.capacity = this.rows;
    for (const [i, text] of body.slice(0, this.capacity).entries()) {
      if (ids[i] !== undefined) hit(0, inner, { id: ids[i] });
      const content = fit(text);
      lines.push(row(i === selected ? highlight(clean(content)) : content));
    }
    let footer = '';
    for (const [label, key] of buttons) {
      const start = visibleWidth(footer);
      const text = ` ${label} `;
      if (start + visibleWidth(text) > inner) continue;
      footer += text;
      hit(start, visibleWidth(footer), { key });
    }
    lines.push(row(fit(footer)));
    if (this.height >= 5) lines.push(border(`╰${'─'.repeat(inner)}╯`));
    return lines.slice(0, this.height).map(s => truncateToWidth(s, Math.max(0, width), ''));
  }

  mouse(event: TuiMouseEvent, key: (data: string) => void, open: (id: string) => void) {
    if (event.type === 'wheel') {
      const delta = event.wheelDelta ?? 0;
      for (let i = 0; i < Math.min(Math.abs(delta), this.capacity); i++) key(delta < 0 ? '\x1b[A' : '\x1b[B');
      return { handled: true };
    }
    const hit = this.hits.find(h => h.y === event.y && event.x >= h.start && event.x < h.end)?.target;
    if (event.type === 'drag') this.pressed = undefined;
    if (event.button !== 'left') return;
    if (event.type === 'press') {
      this.pressed = hit;
      if (hit) return { handled: true };
    }
    if (event.type !== 'click') return;
    const target = this.pressed ?? hit;
    this.pressed = undefined;
    if (!target) return;
    if ('id' in target) open(target.id);
    else key(target.key);
    return { handled: true };
  }
}

export interface DockItem { id: string; label: string; status: string; detail?: string[] }
interface ListOptions {
  title: string;
  zh: boolean;
  items(): DockItem[];
  initial?: string;
  manage?: boolean;
}
export type DockChoice = { id: string } | 'manage' | undefined;

export function showDock(ui: ExtensionUIContext, options: ListOptions) {
  return ui.custom<DockChoice>((tui, theme, _keys, done): Component & { dispose(): void } => {
    const frame = new DockFrame(tui, options.zh);
    const t = frame.t.bind(frame);
    let selected = options.initial;
    let detail: string | undefined;
    let scroll = 0;
    let top = 0;
    const refresh = setInterval(() => tui.requestRender(), 1000);
    function open(id: string) {
      const item = options.items().find(i => i.id === id);
      if (!item) return;
      selected = id;
      if (!item.detail) return done({ id });
      detail = id;
      scroll = 0;
      tui.requestRender();
    }
    function input(data: string) {
      if (isKeyRelease(data)) return;
      if (data === 'x' || data === 'q') return done(undefined);
      if (matchesKey(data, 'escape') || matchesKey(data, 'left')) {
        if (!detail) return done(undefined);
        detail = undefined;
      } else if (data === 'm' && options.manage) return done('manage');
      else {
        const items = options.items();
        const index = Math.max(0, items.findIndex(i => i.id === selected));
        const delta = matchesKey(data, 'down') ? 1 : matchesKey(data, 'up') ? -1 : matchesKey(data, 'pageDown') ? frame.rows : matchesKey(data, 'pageUp') ? -frame.rows : 0;
        if (detail) scroll = Math.max(0, scroll + delta);
        else if (delta) selected = items[Math.max(0, Math.min(items.length - 1, index + delta))]?.id;
        else if (items[index] && (matchesKey(data, 'enter') || matchesKey(data, 'right'))) return open(items[index].id);
      }
      tui.requestRender();
    }
    return {
      dispose() { clearInterval(refresh); }, invalidate() {}, handleInput: input,
      handleMouse: event => frame.mouse(event, input, open),
      render(width) {
        const items = options.items();
        const index = Math.max(0, items.findIndex(i => i.id === selected));
        selected = items[index]?.id;
        const item = items[index];
        if (detail && detail === selected && item?.detail) {
          const lines = item.detail.flatMap(s => wrapTextWithAnsi(clean(s), Math.max(2, width - 4))).map(s => ' ' + s);
          scroll = Math.min(scroll, Math.max(0, lines.length - frame.rows));
          return frame.render(width, item.label, item.status, lines.slice(scroll), dockButtons(frame, true), [], -1, true);
        }
        detail = undefined;
        top = Math.max(0, Math.min(top, index, items.length - frame.rows), index - frame.rows + 1);
        const visible = items.slice(top, top + frame.rows);
        const body = visible.map((r, i) => ` ${i + top === index ? '›' : ' '} ${theme.fg('accent', clean(r.status))}  ${clean(r.label)}`);
        if (!items.length) body.push(theme.fg('dim', t('  当前会话暂无记录', '  No entries in this session')));
        const buttons = dockButtons(frame, false);
        if (options.manage) buttons.splice(1, 0, [t('m 管理', 'm Manage'), 'm']);
        return frame.render(width, options.title, `${item ? index + 1 : 0}/${items.length}  ${item?.label ?? ''}`, body, buttons, visible.map(i => i.id), index - top);
      },
    };
  }, dockOptions);
}

export function dockButtons(frame: DockFrame, detail: boolean): DockButton[] {
  return [detail ? [frame.t('← 返回', '← Back'), '\x1b[D'] : [frame.t('Enter 查看', 'Enter Open'), '\r'],
    ['↑', '\x1b[A'], ['↓', '\x1b[B'], [frame.t('Esc 返回', 'Esc Back'), '\x1b']];
}
