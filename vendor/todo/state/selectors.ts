import type { Task } from "../tool/types.ts";
import type { TaskState } from "./state.ts";

/** Tasks excluding deleted tombstones — the canonical "what's visible". */
export function selectVisibleTasks(state: TaskState): readonly Task[] {
	return state.tasks.filter((t) => t.status !== "deleted");
}

/** Group visible tasks for the dock and progress counts. */
export interface TasksByStatus {
	pending: readonly Task[];
	inProgress: readonly Task[];
	completed: readonly Task[];
}
export function selectTasksByStatus(state: TaskState): TasksByStatus {
	const visible = selectVisibleTasks(state);
	return {
		pending: visible.filter((t) => t.status === "pending"),
		inProgress: visible.filter((t) => t.status === "in_progress"),
		completed: visible.filter((t) => t.status === "completed"),
	};
}

/** Count all tasks, including completed rows already hidden from the panel. */
export function selectTodoCounts(state: TaskState) {
	const visible = selectVisibleTasks(state);
	return { total: visible.length, completed: visible.filter(t => t.status === 'completed').length };
}
