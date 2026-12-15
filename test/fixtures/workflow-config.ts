import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { ProjectTrustStore } from '@earendil-works/pi-coding-agent';
import scheduler from '../../vendor/scheduler/src/extension.ts';
import * as settings from '../../vendor/subagents/src/settings.ts';
import * as questions from '../../vendor/ask-user-question/config.ts';
import * as todo from '../../vendor/todo/config.ts';
import { parseBackgroundTasksConfig } from '../../vendor/background/src/core/config.ts';
import { BackgroundTaskRegistry } from '../../vendor/background/src/core/registry.ts';
import { buildDelegateResultPackage } from '../../vendor/background/src/core/delegate/result-package.ts';

export default function expose(pi: ExtensionAPI): void {
  pi.events.emit('test:workflow-config', {
    ProjectTrustStore, scheduler, settings, questions, todo, parseBackgroundTasksConfig,
    BackgroundTaskRegistry, buildDelegateResultPackage,
  });
}
