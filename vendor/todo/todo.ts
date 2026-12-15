/**
 * todo tool + /todos command — thin registration shell.
 *
 * Tool/command identity, schema, types, reducer, store, replay, response
 * envelope, selectors, and view formatters live in the layered modules under
 * `tool/`, `state/`, and `view/`. This file is the package-root registration
 * surface — it mirrors `packages/rpiv-ask-user-question/ask-user-question.ts`
 * which keeps the tool registration at the package root.
 *
 * Public re-exports below preserve the package-root import surface so that
 * `index.ts`, `todo-overlay.ts`, and the global `test/setup.ts` `beforeEach`
 * continue to import from `./todo.js`.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowPanel } from '../../workflow-panel.ts';
import { showDock } from '../../workflow-dock.ts';
import { loadConfig, validateGuidanceFields } from "./config.ts";
import { t } from "./state/i18n-bridge.ts";
import { selectTasksByStatus } from "./state/selectors.ts";
import { applyTaskMutation, changesState } from "./state/state-reducer.ts";
import { commitState, getState, sid } from "./state/store.ts";
import { prepareTodoArguments } from "./tool/normalize-params.ts";
import { buildToolResult } from "./tool/response-envelope.ts";
import {
	COMMAND_NAME,
	ERR_REQUIRES_INTERACTIVE,
	STATE_ENTRY_TYPE,
	type TaskMutationParams,
	TOOL_LABEL,
	TOOL_NAME,
	TodoParamsSchema,
} from "./tool/types.ts";
import { sanitizeTerminalText } from "./tool/sanitize.ts";
import { renderTodoCall, renderTodoResult } from "./view/format.ts";

// ---------------------------------------------------------------------------
// Public re-exports — existing consumers (overlay, tests, index.ts) keep
// importing from `./todo.js`. New code may opt into deeper imports.
// ---------------------------------------------------------------------------

export { isTransitionValid } from "./state/invariants.ts";
export { applyTaskMutation } from "./state/state-reducer.ts";
export { __resetState, getNextId, getTodos, setActiveRenderSession, sid } from "./state/store.ts";
export { deriveBlocks, detectCycle } from "./state/task-graph.ts";
export type { Task, TaskAction, TaskDetails, TaskStatus } from "./tool/types.ts";
export { TOOL_NAME } from "./tool/types.ts";

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

export const DEFAULT_PROMPT_SNIPPET = "Manage a task list to track multi-step progress";
export const DEFAULT_PROMPT_GUIDELINES: string[] = [
	"Use `todo` for complex work with 3+ steps, when the user gives you a list of tasks, or immediately after receiving new instructions to capture requirements. Skip it for single trivial tasks and purely conversational requests.",
	"When starting a task from the todo list, mark it in_progress BEFORE beginning work. Mark it completed IMMEDIATELY when done — never batch completions. Exactly one task in_progress at a time.",
	"Never mark a task completed if tests are failing, the implementation is partial, or you hit unresolved errors — keep it in_progress and create a new task for the blocker instead.",
	"Task status is a 4-state machine: pending → in_progress → completed, plus deleted as a tombstone. Pass activeForm (present-continuous label, e.g. 'researching existing tool') when marking in_progress.",
	'To change a task\'s status, call update with the task id and the target status, e.g. {"action":"update","id":3,"status":"completed"} or {"action":"update","id":3,"status":"in_progress","activeForm":"writing tests"}. status is the field that changes the task; an update without a mutable field (status or another) is rejected.',
	"Use blockedBy to express dependencies (A is blocked by B). On create, pass blockedBy as the initial set. On update, use addBlockedBy / removeBlockedBy (additive merge — do not resend the full array). Cycles are rejected.",
	"To create several independent tasks at once, pass create with tasks: [{subject}, ...]. Do not also pass subject. tasks[] cannot blockedBy each other (ids do not exist until the call commits); create the prerequisite first, then the dependent with blockedBy. Dependency chains stay single-create.",
	"list hides tombstoned (deleted) tasks by default; pass includeDeleted:true to see them. Pass status to filter by a single status.",
	"Subject must be short and imperative (e.g. 'Research existing tool'); description is for long-form detail. activeForm is a present-continuous label shown while in_progress.",
];

export function registerTodoTool(pi: ExtensionAPI, panel?: WorkflowPanel): void {
	const guidance = validateGuidanceFields(loadConfig().guidance);
	pi.registerTool({
		name: TOOL_NAME,
		label: TOOL_LABEL,
		description:
			"Manage a task list for tracking multi-step progress. Actions: create (new task, or several independent tasks at once via tasks[]), update (change status/fields/dependencies), list (all tasks, optionally filtered by status), get (single task details), delete (tombstone), clear (reset all). Status: pending → in_progress → completed, plus deleted tombstone. Use this to plan and track multi-step work like research, design, and implementation.",
		promptSnippet: guidance.promptSnippet ?? DEFAULT_PROMPT_SNIPPET,
		promptGuidelines: guidance.promptGuidelines ?? DEFAULT_PROMPT_GUIDELINES,
		parameters: TodoParamsSchema,
		// Undo a double-encoded tasks[] before Pi validates it (#244 shape).
		prepareArguments: prepareTodoArguments,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const result = applyTaskMutation(getState(sid(ctx)), params.action, params as TaskMutationParams);
			commitState(sid(ctx), result.state);
			const toolResult = buildToolResult(params.action, params as TaskMutationParams, result.state, result.op);
			// Persist the snapshot as a custom entry on the calling session's branch, however the
			// tool was reached: a call made through another tool (`ctx.executeTool`, e.g. codemode)
			// never lands as a standalone `toolResult`, so its `details` alone would not survive
			// replay. Pi's own codemode persists its `store()` the same way.
			if (changesState(result.op)) pi.appendEntry(STATE_ENTRY_TYPE, toolResult.details);
			return toolResult;
		},

		// IDs restart after clear and are local to a session. Only the result
		// has the matching snapshot, so the call header uses the original args.
		renderCall(args, theme, _context) {
			const title = renderTodoCall(args, theme);
			return panel?.link(title, 'todos') ?? title;
		},

		renderResult(result, _opts, theme, context) {
			return renderTodoResult(result, theme, context?.isError);
		},
	});
}

// ---------------------------------------------------------------------------
// /todos slash command
// ---------------------------------------------------------------------------

export function registerTodosCommand(pi: ExtensionAPI, panel?: WorkflowPanel): void {
	const show = async (ctx: ExtensionContext, initial?: string) => {
		const session = sid(ctx);
		const zh = panel?.zh ?? false;
		const labels = zh ? { pending: '待办', in_progress: '进行中', completed: '完成', deleted: '删除' }
			: { pending: 'Pending', in_progress: 'Active', completed: 'Done', deleted: 'Deleted' };
		await showDock(ctx.ui, {
			title: zh ? '待办' : 'Todos', zh, initial,
			items() {
				const groups = selectTasksByStatus(getState(session));
				return [...groups.inProgress, ...groups.pending, ...groups.completed].map(task => ({
					id: String(task.id), status: labels[task.status], label: `#${task.id} ${task.subject}`,
					detail: [task.subject, task.description, task.activeForm, task.owner && `${zh ? '负责人' : 'Owner'}  ${task.owner}`,
						task.blockedBy?.length && `${zh ? '依赖' : 'Blocked by'}  ${task.blockedBy.map(id => `#${id}`).join(', ')}`,
						task.metadata && JSON.stringify(task.metadata)].filter((value): value is string => !!value),
				}));
			},
		});
	};
	if (panel) panel.docks.todos = show;
	const open = async (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return ctx.ui.notify(t("command.requires_interactive", ERR_REQUIRES_INTERACTIVE), "error");
		if (panel?.enabled) return panel.open({ dock: 'todos' });
		if (ctx.mode === 'tui') return show(ctx);
		ctx.ui.notify(getState(sid(ctx)).tasks.filter(task => task.status !== 'deleted')
			.map(task => `#${task.id} [${task.status}] ${sanitizeTerminalText(task.subject)}`).join('\n') || 'No todos', 'info');
	};
	for (const name of ['todo', COMMAND_NAME]) {
		pi.registerCommand(name, { description: 'Open todos', handler: (_, ctx) => open(ctx) });
	}
	pi.registerShortcut('alt+t', { description: 'Open todos', handler: open });
}
