# Pi Unified Workflow

English | [简体中文](README.zh-CN.md)

A single Pi extension for session goals, todos, interactive questions, background jobs, scheduled prompts, and subagents. Goals automatically continue once work in the current session has settled.

## Install and update

Requires Node.js 22.19.0 or later, npm, and Pi. Tested with Pi 1.10.0. From the repository root, install dependencies and register this local package with Pi:

```sh
npm ci
pi install .
```

In an open Pi session, run `/reload` to load the extension, then `/goal` to view the current goal. If this directory is already registered, reload after updating the code. Run `npm ci` whenever the dependency lockfile changes.

Pi loads the source directly from [extensions/index.ts](extensions/index.ts) without a build step. The project `.npmrc` skips automatic peer dependency installation because Pi supplies its SDK, TUI, and TypeBox at runtime. Register the repository root only. Loading the standalone extensions under `vendor/` separately can register duplicate commands and tools.

## Common tasks

| Task | Pi command or tool |
| --- | --- |
| Set or replace a goal | `/goal Investigate the export failure, run the tests, and report the result` |
| View, resume, or clear a goal | `/goal`, `/goal-resume`, `/goal-clear` |
| View and manage todos | `/todo` or `/todos` and the `todo` tool |
| Choose from options | The agent calls `ask_user_question` for single-select, multi-select, or custom answers |
| Run a background command | `/bg --name "Run tests" npm test` |
| Inspect background jobs | `/bg` or `/tasks` opens the job list. `/jobs` lists jobs, `/logs <id>` shows output, and `/kill <id>` stops a job |
| Schedule a reminder | Ask “Remind me to check the build in 30 minutes” and inspect schedules with `/cron list` |
| Manage scheduled tasks | `/cron get <id>`, `/cron run <id>`, `/cron disable <id>`, `/cron enable <id>`, `/cron delete <id>` |
| Manage subagents and workflows | Open `/agents` for runs, `/agents manage` for settings, or use the `Agent` and `SubagentWorkflow` tools |

## Workflow panel

One panel above the editor shows the goal, todo progress, background jobs, next schedule and agents. The heading highlights open questions, failures and pauses. It hides when empty and follows the Pi theme.

```text
Workflow  ·  ━━────── 1/3  ·  Jobs 1  ·  Runs 1              Click to view
│ Goal   Prepare the release                                         /goal
│ Now    Verify the terminal layout                                 /todos
│ Next   Update the docs
│ Jobs   1 running  ·  Regression tests                             Shift↓
└ Agent  running  Review  Check the changes                            12s
```

- `/workflow` toggles the view until reload or session change. `/workflow compact` shows the summary and one priority row. `/workflow full` restores the adaptive list. Expand Pi tool output to see more rows in full mode.
- In Pi fullscreen mode, click a todo, job or agent row, a count in the heading, or the corresponding tool card title to open the list. Clicking a todo or agent row selects that item. In regular mode the terminal handles the mouse.
- Use `↑` and `↓` to select a row. Click the row or press `Enter` to inspect it. Press `Esc` to return to the list and again to close. The list also has clickable controls and supports the mouse wheel.
- Set `panel.mode` to `full` (default) or `compact`. `panel.language` accepts `zh`, `en` or `auto` (default, Chinese for a Chinese system locale and English otherwise). Run `/reload` after changing settings.

| Window | Command | Default shortcut | Inside the window |
| --- | --- | --- | --- |
| Todos | `/todo`, `/todos` | `Alt+T` | Inspect details and dependencies. `Ctrl+Shift+T` collapses the panel's todo rows. |
| Background jobs | `/bg`, `/tasks`, `/bg-tasks` | `Shift+↓` | `h` toggles history. Open a job for logs and use `i` for task information. `/bg <command>` still starts a job. |
| Agents and workflows | `/agents` | `Alt+A` | Open a conversation or workflow. Use `m` or `/agents manage` for management. Completed conversations remain available while Pi retains the session. |

With the run list enabled and runs visible, `↓` in an empty editor opens the agents window. Use `/cron list` for schedules.

## Session goals

Each session has one goal. The panel above the editor shows it. The agent can set a goal with `goal_set`, resume a paused goal with `goal_resume`, and call `goal_done` when the work is complete or genuinely needs user input.

- **Reload and restart.** The goal and its paused state are restored by `/reload` or when you reopen the *same saved session* with `/resume`, `pi --resume`, or `pi --continue`. Active goals continue when the session becomes idle. Each `Session goal continuation.` triggers another model turn and uses the current model's quota.
- **Pause and clear.** An abort or provider error pauses the goal. Use `/goal-resume` to resume it. `/goal-clear` and `goal_done` remove the saved goal, although its text may remain in the chat history.
- **Persistence scope.** Each change is saved under `<agentDir>/state/pi-unified-workflow/goals/`, keyed by both the session file path and session ID. New sessions, forks, and copies at another path do not inherit goals. `--no-session` supports reloads within the current process only. Goals from the older memory-only implementation must be set again.
- **What can delay a goal.** The current turn, queued messages, subagents, workflows, background jobs, and undelivered notifications can defer continuation. An enabled schedule blocks continuation as soon as its timer is armed. The goal waits until the scheduled turn finishes or the pending schedule is disabled or deleted. If a goal appears stuck, inspect `/jobs`, `/agents`, and `/cron list`. A recurring schedule continues to block while another run is armed.

## Background jobs, schedules, and workflows

Background output is written to `.pi/tasks/` in the working directory. Completion notifications that request a follow-up during an agent run are batched at `agent_end`. While idle, notifications are grouped for 300 ms from the first notification. Display-only notifications use a separate batch. Tasks with notifications disabled remain silent. Pi's global `followUpMode` is unchanged.

`bg_run` defaults to `surviveReload: false`. Opt in with `/bg --survive-reload <command>` to keep an ordinary shell process across a same-process Pi reload. Reopening Pi after exit restores the goal, but cannot reattach to an earlier shell process.

`bg_delegate` defaults to `autoDeliver: "never"`. Retrieve its result with `bg_result`. `when_small` and `always` may attach verified answers up to 48 KiB. For larger answers, `always` attaches only an artifact reference, size, and SHA-256.

The workflow panel shows the next pending schedule for the current session. A scheduler in `standby` is read-only and refreshes its store when it takes over. Manual runs require an active scheduler and an enabled, idle task. Scheduled subagents respect the background concurrency limit, skip ticks while queued or running, and do not replay interrupted one-shot runs.

Workflow tools include concise inline help. `workflowToolExposure` supports `inline` and `deferred`. The retired `skill` value falls back to `inline`. This package does not include the `workflow-authoring` skill.

**Anthropic requests.** The bundled `pi-background-tasks` extension enables its `attribution` provider by default. It requires Anthropic subscription OAuth, applies Claude Code identity and cache settings, and removes lines starting with two known Pi documentation prefixes from the outgoing system prompt. The [filtering rules](vendor/background/THIRD_PARTY_NOTICES.md) come from `pi-anthropic-sps` and run without a separate installation. They do not filter user messages or requests to other providers.

To disable the whole provider override for the parent session, remove `attribution` from `background.features` below and run `/reload`. If `PI_BG_FEATURES` is set, change that instead and restart Pi. This also removes `/claude-cache`. Isolated Anthropic runs launched by the background package for delegate, Fusion and attested tasks still load their own provider override.

## Configuration

Global settings are read from `<agentDir>/pi-unified-workflow.json`. `<agentDir>` defaults to `~/.pi/agent` and can be changed with `PI_CODING_AGENT_DIR`. Trusted projects may override global options in `.pi/pi-unified-workflow.json`. Run `/reload` after changing settings.

```json
{
  "panel": { "mode": "full", "language": "auto" },
  "subagents": { "widgetMode": "all", "maxConcurrent": 4 },
  "todo": { "maxWidgetLines": 12 },
  "askUserQuestion": { "collapseKey": "ctrl+]", "notesKey": "n" },
  "background": {
    "features": ["process", "delegate", "fusion", "attested", "attribution"],
    "dockShortcut": "shift+down"
  },
  "scheduler": {}
}
```

- Project settings are read at extension activation only when the stored project trust decision permits them or a global default always trusts projects. The scheduler uses the live session trust decision.
- `todo` and `askUserQuestion` merge unified settings over legacy config, including individual `guidance` fields. Legacy files are not migrated or deleted.
- `subagents` overlays legacy files independently for global and project scopes. `/agents` writes to a unified section when one exists in the selected scope. Otherwise it uses the legacy `subagents.json`. Resetting a value reveals the next fallback.
- `background.features` accepts an array or comma-separated string and must include `process`. `PI_BG_FEATURES` and `PI_BG_DOCK_SHORTCUT` override settings files.
- `scheduler.dataDir` overrides the legacy storage directory. Injected runtime options take precedence. Changing directories does not move existing scheduled tasks.

## Development and tests

```sh
npm test
npm run test:lazy-load
```

`npm test` runs the regression suite in [test/](test/), covering goal lifecycle, notification batching, scheduling, subagents, interactive questions, todos, and configuration. `npm run test:lazy-load` runs extension-loading and Pi SDK integration tests, including goal reload and cross-process restore.

If the tests report `Set PI_SDK_PATH`, set `PI_SDK_PATH` to the absolute path of your installed `@earendil-works/pi-coding-agent/dist/index.js` and rerun them. Check the test summary's `skipped` count to confirm the SDK integration tests actually ran.

| Path | Purpose |
| --- | --- |
| [extensions/session-goal.ts](extensions/session-goal.ts) | Goal panel, persistence, and automatic continuation |
| [coordination.ts](coordination.ts), [work-adapters.ts](work-adapters.ts) | Coordinate external work and session idleness |
| [workflow-panel.ts](workflow-panel.ts), [workflow-render.ts](workflow-render.ts) | Manage panel state, layout and agent navigation |
| [unified-config.ts](unified-config.ts), [config-trust.ts](config-trust.ts) | Read, write, and merge settings and enforce project trust |
| [vendor/](vendor/) | Locally adapted upstream source, locales, package metadata, and license information |

## Credits and licenses

This project adapts source from `pi-background-tasks`, `@amaster.ai/pi-task-scheduler`, `@tintinweb/pi-subagents`, `@juicesharp/rpiv-ask-user-question` and `@juicesharp/rpiv-todo`. See [third-party source notices](THIRD_PARTY_NOTICES.md) for upstream projects, versions, license texts and local changes.

Some upstream docs and scripts describe standalone releases. Use the root [package.json](package.json) and unified entry point when maintaining this repository.
