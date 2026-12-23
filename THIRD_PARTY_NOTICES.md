# Third-party source notices

Pi Unified Workflow bundles and modifies source from the five Pi extensions below. The [unified entry point](extensions/index.ts) loads these local copies directly. The versions identify the upstream baselines. The original license texts and copyright notices remain with each component. These notices do not assign a single license to the whole repository.

## Bundled extensions

| Local source | Upstream and version | License and attribution | Changes in Pi Unified Workflow |
| --- | --- | --- | --- |
| [Background jobs](vendor/background/) | [ismailsaleekh/pi-background-tasks](https://github.com/ismailsaleekh/pi-background-tasks) · [pi-background-tasks 2.8.0](https://www.npmjs.com/package/pi-background-tasks/v/2.8.0) | [ISC](vendor/background/LICENSE) · Copyright (c) 2026 · Ismail (package author) | Adapted settings, session work tracking, the shared jobs panel, output viewer controls and completion batching to Unified. The Anthropic rules have a separate credit below. |
| [Scheduler](vendor/scheduler/) | [TGYD-helige/pi, packages/pi-task-scheduler](https://github.com/TGYD-helige/pi/tree/5b151499998ebf733a0efab5229e71b2d188a3e2/packages/pi-task-scheduler) · `@amaster.ai/pi-task-scheduler` 0.1.2-beta.15 | [Apache-2.0](vendor/scheduler/LICENSE) · TGYD-helige/pi contributors | Adapted TypeScript imports, session coordination, configuration, storage refresh, scheduler ownership and manual runs. Added a footer and updated tests. Modified upstream files carry change notices. |
| [Subagents and workflows](vendor/subagents/) | [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents/tree/e9bd10502cd512288642bd8a97c169042a2310b9) · `@tintinweb/pi-subagents` 0.26.2 | [MIT](vendor/subagents/LICENSE) · Copyright (c) 2026 tintinweb | Integrated settings, session work tracking, scheduling and completion delivery. Replaced the bundled workflow skill with shorter inline help. |
| [Interactive questions](vendor/ask-user-question/) | [juicesharp/rpiv-mono, packages/rpiv-ask-user-question](https://github.com/juicesharp/rpiv-mono/tree/ce6d3530410812ca504ec294995581a52170f9e1/packages/rpiv-ask-user-question) · `@juicesharp/rpiv-ask-user-question` 2.15.0 | [MIT](vendor/ask-user-question/LICENSE) · Copyright (c) 2026 juicesharp | Integrated settings and session coordination. Adapted answer handling, keyboard input and RPC fallback. |
| [Todos](vendor/todo/) | [juicesharp/rpiv-mono, packages/rpiv-todo](https://github.com/juicesharp/rpiv-mono/tree/ce6d3530410812ca504ec294995581a52170f9e1/packages/rpiv-todo) · `@juicesharp/rpiv-todo` 2.15.0 | [MIT](vendor/todo/LICENSE) · Copyright (c) 2026 juicesharp | Integrated settings and adapted task state, selectors and display formatting. |

The bundled background, scheduler, subagent and todo modules now also supply status and navigation to the [shared terminal panel](workflow-panel.ts). The panel reads the question extension's existing events. The [shared window frame](workflow-dock.ts) adapts the background module's border and selection styling under its [ISC license](vendor/background/LICENSE). Todo, background and agent lists share keyboard and mouse controls. These replace the separate todo widget and notification list, agent widgets and duplicate running-agent menu. The agent window links to the existing conversation viewer and workflow inspector.

## Anthropic system-prompt sanitization rules

The [background package](vendor/background/package.json) already includes an Anthropic provider extension. Its [implementation](vendor/background/src/core/anthropic-attribution.ts) incorporates two line-prefix rules from [ravshansbox/pi-anthropic-sps at 3a27cb3](https://github.com/ravshansbox/pi-anthropic-sps/blob/3a27cb3f8a2ddf62ee6219357c09a24e33e47cfc/index.ts). Earlier exact-match rules came from [17409b5](https://github.com/ravshansbox/pi-anthropic-sps/commit/17409b5615f0ec0625776bc5434f92f2c55e3fd0). Copyright (c) 2026 Ravshan. The [original notice and full MIT license](vendor/background/THIRD_PARTY_NOTICES.md) are included unchanged.

The credit to `pi-anthropic-sps` covers the two filtering rules. They remove whole lines starting with either of two Pi documentation prefixes from outgoing Anthropic system text. Pi Unified Workflow does not install `pi-anthropic-sps` separately. The [parent-session entry point](vendor/background/extensions/anthropic-attribution.ts) follows `background.features`. The [child entry point](vendor/background/extensions/anthropic-attribution-child.ts) is loaded separately for isolated Anthropic runs managed by the background package.

## Scope

These notices cover source bundled under `vendor/`. Dependencies installed by npm and peer libraries supplied by Pi are listed separately in [package.json](package.json) and retain their own licenses. Keep the applicable licenses and nested notices with redistributed copies.
