import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { WorkflowPanel } from '../workflow-panel.ts';
import { ExternalWork } from '../coordination.ts';
import ambientAnthropicAttribution from '../vendor/background/extensions/anthropic-attribution.ts';
import sessionGoal from './session-goal.ts';
import todoExtension from '../vendor/todo/index.ts';
import askUserQuestionExtension from '../vendor/ask-user-question/index.ts';
import backgroundTasksExtension from '../vendor/background/src/extension.ts';
import taskSchedulerExtension from '../vendor/scheduler/src/extension.ts';
import subagentsExtension from '../vendor/subagents/src/index.ts';

/** One entry point for the session goal and the vendored workflow extensions. */
export default async function unifiedWorkflowExtension(pi: ExtensionAPI): Promise<void> {
  const externalWork = new ExternalWork(pi);
  const panel = new WorkflowPanel(pi);
  await backgroundTasksExtension(pi, externalWork, undefined, panel);
  await ambientAnthropicAttribution(pi);
  taskSchedulerExtension(pi, undefined, externalWork, panel);
  subagentsExtension(pi, externalWork, panel);
  askUserQuestionExtension(pi, externalWork);
  sessionGoal(pi, externalWork, panel);
  todoExtension(pi, panel);
}
