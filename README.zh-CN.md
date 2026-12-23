# Pi Unified Workflow

[English](README.md) | 简体中文

一个整合会话目标、待办清单、交互提问、后台任务、定时提示和子代理的 Pi 扩展，并在统一面板中集中展示。

## Pi Unified 插件系列

本插件属于 **Pi Unified 插件系列**，功能以独立 Pi 插件发布：

- [`pi-unified-workflow`](https://github.com/Maklith/pi-unified-workflow)：本仓库，目标、待办、交互提问、后台任务、定时提示和子代理。
- [`pi-unified-render`](https://github.com/Maklith/pi-unified-render)：代码卡片、本地路径交互、图片预览和剪贴板截图。

## 安装

需要 Node.js >= 22.19.0 和 Pi（已在 Pi 1.10.0 测试）。

```sh
pi install npm:pi-unified-workflow
```

在已打开的 Pi 会话中执行 `/reload` 即可生效。

从本地仓库开发安装：

```sh
npm ci
pi install .
```

> 只需注册仓库根目录；单独加载 `vendor/` 下的独立扩展会导致命令和工具冲突。

## 功能与命令

| 模块 | 命令与快捷键 | 工具 |
| --- | --- | --- |
| **会话目标** | `/goal [text]`、`/goal-resume`、`/goal-clear` | `goal_set`、`goal_resume`、`goal_done` |
| **工作流面板** | `/workflow`、`/workflow full`、`/workflow compact` | — |
| **待办清单** | `/todo`、`/todos`（`Alt+T`，`Ctrl+Shift+T` 折叠面板待办） | `todo` |
| **交互提问** | 交互式选项弹窗 | `ask_user_question` |
| **后台任务** | `/bg [cmd]`、`/tasks`（`Shift+↓`）、`/jobs`、`/logs <id>`、`/kill <id>` | `bg_run`、`bg_delegate`、`bg_result`、`bg_status`、`bg_logs`、`bg_kill`、`fusion_*` |
| **定时计划** | `/cron list\|get\|run\|enable\|disable\|delete` | `scheduler_*` |
| **子代理与工作流** | `/agents`、`/agents manage`（`Alt+A`） | `Agent`、`SubagentWorkflow` |

## 工作流面板

编辑器上方的面板集中展示当前目标、待办进度、后台任务、下一次计划和代理状态，无内容时自动隐藏。

```text
工作流  ·  ━━────── 1/3  ·  后台 1  ·  代理与流程 1             单击查看
│ 目标  准备发布                                                    /goal
│ 当前  验证终端布局                                               /todos
│ 待办  更新文档
│ 后台  1 运行  ·  回归测试                                        Shift↓
└ 代理  运行  Review  检查变更                                        12s
```

- **导航操作**：用 `↑`、`↓` 和 `Enter`（或在 Pi 全屏模式下直接点击）打开并查看待办、后台或代理详情；按 `Esc` 返回或关闭。
- **后台任务**：在 `/tasks` 中按 `Enter` 看日志，按 `i` 查看详情，按 `c` 查看输出路径。仅当其他扩展通过 `pi-background-tasks:output-viewer:v1` 注册查看器时，才可按 `o` 打开输出。需要唤醒的通知最多合并 300 毫秒，随后排入下一轮，当前工具批次结束后即可送达，无需等待整次运行结束。后台模块随 Workflow 更新，无需另装独立插件。
- **会话目标**：目标状态按会话持久化保存，支持 `/reload`、`--resume` 和 `--continue` 恢复；在中止或服务报错时暂停，并在子代理、后台任务和待执行计划完成后自动继续。

## 配置

全局配置读取自 `<agentDir>/pi-unified-workflow.json`（默认 `~/.pi/agent/pi-unified-workflow.json`），受信任项目可在 `.pi/pi-unified-workflow.json` 覆盖。修改后执行 `/reload`。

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

- `panel.mode`：`"full"`（默认）或 `"compact"`。
- `panel.language`：`"auto"`（默认，简体中文系统显示中文，其他显示英文）、`"zh"` 或 `"en"`。
- `background.footerDisplay`：`"all"`（默认）显示运行中及未读的已结束任务，`"running"` 只显示运行中任务，`"off"` 隐藏后台任务栏。环境变量 `PI_BG_FOOTER_DISPLAY` 优先级更高。此设置不影响 `/tasks`、完成通知或目标跟踪。
- `background.features`：必须包含 `"process"`；如需关闭主会话的 Anthropic 订阅 OAuth 接管，移除 `"attribution"` 即可。

## 开发与测试

```sh
npm test
npm run test:lazy-load
```

若 `test:lazy-load` 跳过 SDK 用例，请设置环境变量 `PI_SDK_PATH` 指向 `@earendil-works/pi-coding-agent/dist/index.js` 后重新运行。

## 许可与致谢

本仓库原创整合代码采用 [MIT 协议](LICENSE) 开源。内置的上游扩展源码（`pi-background-tasks`、`@amaster.ai/pi-task-scheduler`、`@tintinweb/pi-subagents`、`@juicesharp/rpiv-ask-user-question`、`@juicesharp/rpiv-todo`）保留各自原有协议，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。