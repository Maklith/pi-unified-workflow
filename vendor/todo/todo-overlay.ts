/** Visibility and collapse policy for the shared panel, independent of the full todo list. */
import type { WorkflowPanel } from "../../workflow-panel.ts";
import { getMaxWidgetLines, resolveCollapseKey } from "./config.ts";
import { selectTodoCounts } from "./state/selectors.ts";
import { getRenderState } from "./state/store.ts";

export class TodoOverlay {
	private widgetRegistered = false;
	private completedTaskIdsPendingHide = new Set<number>();
	private hiddenCompletedTaskIds = new Set<number>();
	private lastNextId: number | undefined;
	private collapsed = false;

	constructor(private panel: WorkflowPanel) {}

	update(): void {
		const snapshot = this.getSnapshot();
		const visible = snapshot.tasks.filter(t => t.status !== 'deleted' &&
			(t.status !== 'completed' || !this.hiddenCompletedTaskIds.has(t.id)));
		this.widgetRegistered = visible.length > 0;
		this.panel.set('todos', visible.length ? {
			items: visible, ...selectTodoCounts(snapshot), collapsed: this.collapsed,
			limit: getMaxWidgetLines() - 1, shortcut: resolveCollapseKey(),
		} : undefined);
		for (const task of visible) {
			if (task.status === 'completed') this.completedTaskIdsPendingHide.add(task.id);
		}
	}

	resetCompletedDisplayState(): void {
		this.completedTaskIdsPendingHide.clear();
		this.hiddenCompletedTaskIds.clear();
		this.lastNextId = undefined;
	}

	hideCompletedTasksFromPreviousTurn(): void {
		if (this.completedTaskIdsPendingHide.size === 0) return;
		for (const taskId of this.completedTaskIdsPendingHide) {
			this.hiddenCompletedTaskIds.add(taskId);
		}
		this.completedTaskIdsPendingHide.clear();
		this.update();
	}

	toggleCollapse(): void {
		this.collapsed = !this.collapsed;
		this.update();
	}

	isRegistered(): boolean {
		return this.widgetRegistered;
	}

	private getSnapshot() {
		const state = getRenderState();
		if (this.lastNextId !== undefined && state.nextId < this.lastNextId) {
			this.resetCompletedDisplayState();
		}
		this.lastNextId = state.nextId;
		const completedTaskIds = new Set(
			state.tasks.filter((task) => task.status === "completed").map((task) => task.id),
		);
		for (const taskId of this.completedTaskIdsPendingHide) {
			if (!completedTaskIds.has(taskId)) this.completedTaskIdsPendingHide.delete(taskId);
		}
		for (const taskId of this.hiddenCompletedTaskIds) {
			if (!completedTaskIds.has(taskId)) this.hiddenCompletedTaskIds.delete(taskId);
		}
		return { tasks: [...state.tasks], nextId: state.nextId };
	}

	dispose(): void {
		this.panel.set('todos', undefined);
		this.widgetRegistered = false;
		this.collapsed = false;
		this.resetCompletedDisplayState();
	}
}
