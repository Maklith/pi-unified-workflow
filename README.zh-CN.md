# Pi Unified Workflow

[English](README.md) | 简体中文

一个 Pi 扩展，把会话目标、待办清单、交互提问、后台任务、定时提示和子代理放在同一会话中。Goal 会等待当前会话的工作结束，再自动继续。

## 安装与更新

需要 Node.js 22.19.0 或更高版本、npm 和 Pi。已在 Pi 1.10.0 上测试。进入仓库根目录，安装依赖并将本地目录注册到 Pi。

```sh
npm ci
pi install .
```

在已打开的 Pi 会话里执行 `/reload`，再用 `/goal` 查看当前目标。已经注册过此目录时，更新代码后执行 `/reload` 即可。依赖锁文件变化时先运行 `npm ci`。

Pi 从 [extensions/index.ts](extensions/index.ts) 加载源码，无需构建。项目的 `.npmrc` 让 npm 跳过自动安装 peer 依赖，Pi 运行时提供 SDK、TUI 和 TypeBox。只需注册仓库根目录，重复加载 `vendor/` 中的独立插件会造成命令或工具冲突。

## 常用操作

| 需求 | 在 Pi 中操作 |
| --- | --- |
| 设置或替换目标 | `/goal 修复导出失败的问题，运行测试并汇报结果` |
| 查看、恢复、清除目标 | `/goal`、`/goal-resume`、`/goal-clear` |
| 查看待办清单 | `/todo` 或 `/todos`，由 `todo` 工具维护任务、状态和依赖 |
| 在选项中作出选择 | 代理调用 `ask_user_question`，支持单选、多选和自定义回答 |
| 后台执行命令 | `/bg --name "Run tests" npm test` |
| 管理后台任务 | `/bg` 或 `/tasks` 打开任务列表，`/jobs` 列出任务，`/logs <id>` 查看输出，`/kill <id>` 停止任务 |
| 定时发送提示 | 例如请代理“30 分钟后提醒我检查构建”，用 `/cron list` 查看计划 |
| 管理定时任务 | `/cron get <id>`、`/cron run <id>`、`/cron disable <id>`、`/cron enable <id>`、`/cron delete <id>` |
| 查看子代理和工作流 | `/agents` 查看运行记录，`/agents manage` 打开管理界面，工具为 `Agent` 和 `SubagentWorkflow` |

## 工作流面板

编辑器上方的面板集中显示目标、待办进度、后台任务、下一次计划和代理。标题行优先提示待回答问题、失败和暂停。面板跟随 Pi 主题，无内容时自动隐藏。

```text
工作流  ·  ━━────── 1/3  ·  后台 1  ·  代理与流程 1             单击查看
│ 目标  准备发布                                                    /goal
│ 当前  验证终端布局                                               /todos
│ 待办  更新文档
│ 后台  1 运行  ·  回归测试                                        Shift↓
└ 代理  运行  Review  检查变更                                        12s
```

- `/workflow` 切换视图，直到重载或切换会话。`/workflow compact` 只显示摘要和一行优先事项。`/workflow full` 恢复自适应列表，展开 Pi 工具输出可查看更多行。
- Pi 全屏模式下，单击待办、后台或代理行、标题栏对应计数或聊天中对应工具卡片的标题，即可打开列表。点击待办或代理行时会选中该项。普通模式下，鼠标由终端接管。
- 用 `↑`、`↓` 选择，单击列表行或按 `Enter` 查看详情。按 `Esc` 返回列表，再按一次关闭。列表也支持滚轮和可点击的操作栏。
- `panel.mode` 可设为 `full`（默认）或 `compact`。`panel.language` 可设为 `zh`、`en` 或 `auto`（默认，中文系统环境显示中文，其他环境显示英文）。修改配置后执行 `/reload`。

| 窗口 | 命令 | 默认快捷键 | 常用操作 |
| --- | --- | --- | --- |
| 待办 | `/todo`、`/todos` | `Alt+T` | 查看任务详情和依赖。`Ctrl+Shift+T` 折叠面板里的待办行。 |
| 后台任务 | `/bg`、`/tasks`、`/bg-tasks` | `Shift+↓` | 按 `h` 切换历史，进入任务查看日志，按 `i` 查看任务信息。`/bg <command>` 仍用于启动任务。 |
| 代理与工作流 | `/agents` | `Alt+A` | 进入对话或工作流，按 `m` 或执行 `/agents manage` 打开管理菜单。Pi 保留会话期间可查看已完成的代理对话。 |

启用运行列表且有记录显示时，在空输入框按 `↓` 也能打开代理窗口。定时计划仍用 `/cron list` 查看。

## Goal 的保存和自动继续

每个会话只保留一个目标。目标面板位于编辑器上方。代理可以用 `goal_set` 设置目标，用 `goal_resume` 恢复暂停的目标，完成任务或确实需要用户输入时调用 `goal_done` 停止自动继续。

- **重载和重启**。`/reload` 或用 `/resume`、`pi --resume`、`pi --continue` 重新打开同一个已保存会话时，目标和暂停状态都会恢复。活动目标会在空闲后继续。每次出现 `Session goal continuation.` 都会启动一轮模型调用，消耗当前模型的额度。
- **暂停和清除**。中止运行或模型服务报错会暂停目标。用 `/goal-resume` 恢复。`/goal-clear` 和 `goal_done` 会删除保存的目标，聊天历史中仍可能保留目标文字。
- **保存范围**。每次变更都会写入 `<agentDir>/state/pi-unified-workflow/goals/`，以会话文件路径和会话 ID 共同标识。新会话、分叉及复制到其他路径的会话不会继承目标。`--no-session` 仅支持本次进程内重载。旧版只保存在内存中的目标需要重新设置一次。
- **等待条件**。当前轮次、排队消息、子代理、工作流、后台任务及待投递通知都可能推迟下一轮。已启用的定时任务从计时开始就会阻止 Goal 继续，直到对应轮次结束，或待执行的计划被禁用或删除。若目标一直等待，先看 `/jobs`、`/agents` 和 `/cron list`。周期计划只要仍有下一次执行，就会持续阻止自动继续。

## 后台任务、调度与工作流

后台输出保存在工作目录的 `.pi/tasks/`。运行期间需要跟进的完成通知会在 `agent_end` 合并。空闲时从第一条通知起合并 300 毫秒内的结果。仅展示的通知独立合并，关闭通知的任务保持静默。Pi 的全局 `followUpMode` 保持原值。

`bg_run` 的 `surviveReload` 默认关闭。普通 shell 任务可用 `/bg --survive-reload <command>` 在同一进程重载时保留。退出 Pi 后重新打开会话只能恢复 Goal，无法接管先前的 shell 进程。

`bg_delegate` 的 `autoDeliver` 默认为 `never`，通过 `bg_result` 获取结果。`when_small` 和 `always` 可附带不超过 48 KiB 的已验证回答。超出时 `always` 只附文件引用、大小及 SHA-256。

工作流面板显示本会话最近一次待执行的计划。处于 `standby` 的调度器只读，接管后会重新读取存储。手动触发要求调度器活动、任务已启用且空闲。定时子代理遵守后台并发限制，排队或运行期间跳过重复触发，中断的一次性任务不会自动重放。

工作流工具提供简短内联帮助。`workflowToolExposure` 支持 `inline` 和 `deferred`，旧值 `skill` 回退到 `inline`。本插件未附带 `workflow-authoring` 技能。

**Anthropic 请求。** 内置的 `pi-background-tasks` 默认启用 `attribution`，接管 Anthropic 请求。它要求使用 Anthropic 订阅 OAuth，设置 Claude Code 身份和缓存策略，并在发送前删除系统提示中以两种特定 Pi 文档前缀开头的整行。[过滤规则](vendor/background/THIRD_PARTY_NOTICES.md) 取自 `pi-anthropic-sps`，本项目没有额外安装该插件。这两条规则不处理用户消息或其他提供商的请求。

如需关闭主会话的整套 Anthropic 接管逻辑，从下方 `background.features` 中移除 `attribution` 后执行 `/reload`。如果设置了 `PI_BG_FEATURES`，请改该环境变量并重启 Pi。关闭后 `/claude-cache` 也会消失。后台模块为委派、Fusion 和带证明的任务启动的隔离 Anthropic 子进程仍会单独加载这套逻辑。

## 配置

全局配置位于 `<agentDir>/pi-unified-workflow.json`。`<agentDir>` 默认是 `~/.pi/agent`，可以用 `PI_CODING_AGENT_DIR` 指定。受信任项目可在 `.pi/pi-unified-workflow.json` 覆盖同名选项。修改后执行 `/reload`。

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

- 扩展加载时依据已保存的项目信任决定或全局始终信任设置读取项目配置。调度器使用当前会话的信任决定。
- `todo` 和 `askUserQuestion` 在旧配置之上合并统一配置，`guidance` 按字段合并。旧文件不会自动迁移或删除。
- `subagents` 在全局和项目两个范围分别合并。`/agents` 优先写入当前范围已有的统一配置节，否则写入旧版 `subagents.json`。重置选项后会使用下一层的值。
- `background.features` 接受数组或逗号分隔字符串，必须包含 `process`。`PI_BG_FEATURES` 和 `PI_BG_DOCK_SHORTCUT` 优先于文件设置。
- `scheduler.dataDir` 可覆盖旧配置的存储目录。运行时注入的选项优先。修改目录不会自动移动原有任务。

## 开发与测试

```sh
npm test
npm run test:lazy-load
```

`npm test` 运行 [test/](test/) 下的回归测试，覆盖 Goal 生命周期、通知合并、定时任务、子代理、提问、待办和配置。`npm run test:lazy-load` 单独运行加载与 SDK 集成测试，包括重载及跨进程恢复。

若测试输出出现 `Set PI_SDK_PATH`，请把环境变量 `PI_SDK_PATH` 设为已安装的 `@earendil-works/pi-coding-agent/dist/index.js` 的绝对路径，再执行测试。检查汇总中的 `skipped`，确认 SDK 用例实际运行。

| 路径 | 作用 |
| --- | --- |
| [extensions/session-goal.ts](extensions/session-goal.ts) | 目标面板、存储及自动继续 |
| [coordination.ts](coordination.ts)、[work-adapters.ts](work-adapters.ts) | 协调会话中的外部任务与空闲状态 |
| [workflow-panel.ts](workflow-panel.ts)、[workflow-render.ts](workflow-render.ts) | 管理面板状态、布局和代理导航 |
| [unified-config.ts](unified-config.ts)、[config-trust.ts](config-trust.ts) | 配置读写、合并和项目信任 |
| [vendor/](vendor/) | 经本地适配的上游源码、语言资源、包元数据和许可信息 |

## 源码来源与许可

本项目基于 `pi-background-tasks`、`@amaster.ai/pi-task-scheduler`、`@tintinweb/pi-subagents`、`@juicesharp/rpiv-ask-user-question` 和 `@juicesharp/rpiv-todo` 的源码进行修改和整合。各模块的上游项目、版本、许可全文和本地改动见[第三方源码声明](THIRD_PARTY_NOTICES.md)。

部分上游文档与脚本面向独立发布版本。维护本插件时，以根目录的 [package.json](package.json) 和统一入口为准。
