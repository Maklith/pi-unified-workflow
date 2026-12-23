# Pi Unified Workflow

English | [简体中文](README.zh-CN.md)

A single Pi extension unifying session goals, todos, interactive questions, background jobs, scheduled prompts, and subagents under one workflow panel.

## Pi Unified plugin series

This package is part of the **Pi Unified plugin series**. Each plugin is published independently:

- [`pi-unified-workflow`](https://github.com/Maklith/pi-unified-workflow): this repository; goals, todos, questions, background jobs, schedules, and subagents.
- [`pi-unified-render`](https://github.com/Maklith/pi-unified-render): code cards, local path interactions, image previews, and clipboard screenshots.

## Install

Requires Node.js >= 22.19.0 and Pi (tested with Pi 1.10.0).

```sh
pi install npm:pi-unified-workflow
```

Run `/reload` in an open Pi session to activate it.

For local development from this repository:

```sh
npm ci
pi install .
```

> Register only the repository root; loading standalone extensions under `vendor/` separately will cause duplicate commands and tools.

## Features and commands

| Area | Commands & shortcuts | Tools |
| --- | --- | --- |
| **Session goals** | `/goal [text]`, `/goal-resume`, `/goal-clear` | `goal_set`, `goal_resume`, `goal_done` |
| **Workflow panel** | `/workflow`, `/workflow full`, `/workflow compact` | — |
| **Todos** | `/todo`, `/todos` (`Alt+T`, `Ctrl+Shift+T` to collapse) | `todo` |
| **Questions** | Interactive selector UI | `ask_user_question` |
| **Background jobs** | `/bg [cmd]`, `/tasks` (`Shift+↓`), `/jobs`, `/logs <id>`, `/kill <id>` | `bg_run`, `bg_delegate`, `bg_result`, `bg_status`, `bg_logs`, `bg_kill`, `fusion_*` |
| **Schedules** | `/cron list\|get\|run\|enable\|disable\|delete` | `scheduler_*` |
| **Subagents & workflows** | `/agents`, `/agents manage` (`Alt+A`) | `Agent`, `SubagentWorkflow` |

## Workflow panel

The panel above the editor aggregates the active goal, todo progress, background jobs, next schedule, and running agents, and hides automatically when empty.

```text
Workflow  ·  ━━────── 1/3  ·  Jobs 1  ·  Runs 1              Click to view
│ Goal   Prepare the release                                         /goal
│ Now    Verify the terminal layout                                 /todos
│ Next   Update the docs
│ Jobs   1 running  ·  Regression tests                             Shift↓
└ Agent  running  Review  Check the changes                            12s
```

- **Navigation:** Use `↑`/`↓` and `Enter` (or click in Pi fullscreen mode) to open and inspect todos, jobs, or agents; press `Esc` to go back or close.
- **Background jobs:** In `/tasks`, press `Enter` for logs, `i` for details, or `c` for the output path. If an extension registers a viewer on `pi-background-tasks:output-viewer:v1`, `o` opens the selected output. Wake notifications are batched for up to 300 ms and queued for the next turn boundary, without waiting for the entire agent run to end. Background tasks are bundled; update Workflow rather than installing a second copy.
- **Session goals:** Goals persist per session across `/reload`, `--resume`, and `--continue`, pause on abort or provider error, and wait for active subagents, background jobs, and pending schedules before automatically continuing.

## Configuration

Settings are read from `<agentDir>/pi-unified-workflow.json` (default `~/.pi/agent/pi-unified-workflow.json`) and can be overridden per trusted project in `.pi/pi-unified-workflow.json`. Run `/reload` after changes.

```json
{
  "panel": { "mode": "full", "language": "auto" },
  "subagents": { "widgetMode": "all", "maxConcurrent": 4 },
  "todo": { "maxWidgetLines": 12 },
  "askUserQuestion": { "collapseKey": "ctrl+]", "notesKey": "n" },
  "background": {
    "features": ["process", "delegate", "fusion", "attested", "attribution"],
    "dockShortcut": "shift+down",
    "footerDisplay": "all"
  },
  "scheduler": {}
}
```

- `panel.mode`: `"full"` (default) or `"compact"`.
- `panel.language`: `"auto"` (default, Simplified Chinese on Chinese locales and English otherwise), `"zh"`, or `"en"`.
- `background.footerDisplay`: `"all"` (default) shows active and unread finished jobs, `"running"` shows only active jobs, and `"off"` hides the jobs row. `PI_BG_FOOTER_DISPLAY` takes precedence. This does not disable `/tasks`, completion notifications or goal tracking.
- `background.features`: Must include `"process"`. Remove `"attribution"` to disable the Anthropic subscription OAuth provider override in the parent session.

## Development

```sh
npm test
npm run test:lazy-load
```

If `test:lazy-load` skips SDK checks, set `PI_SDK_PATH` to `@earendil-works/pi-coding-agent/dist/index.js` and rerun.

## License and credits

Original integration code is licensed under the [MIT License](LICENSE). Bundled upstream extensions (`pi-background-tasks`, `@amaster.ai/pi-task-scheduler`, `@tintinweb/pi-subagents`, `@juicesharp/rpiv-ask-user-question`, and `@juicesharp/rpiv-todo`) retain their respective licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).