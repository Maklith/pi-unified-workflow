import assert from 'node:assert/strict';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { completionNotificationDelivery, isSuccessfulExit } from '../../vendor/background/src/core/common.ts';
import { applyShellPolicyGuidance, initializeShellPolicy, shellPolicyPromptGuidelines } from '../../vendor/background/src/core/shell-policy.ts';
import { resolveClaudeCodeModelPolicy } from '../../vendor/background/src/core/anthropic-attribution.ts';
import { isStaleContextError } from '../../vendor/background/src/extension.ts';
import { requestOutputViewer, type OutputViewerRequest } from '../../vendor/background/src/core/output-viewer.ts';

export default async function backgroundSmoke(pi: ExtensionAPI): Promise<void> {
  const manager = await import('../../vendor/background/src/ui/background-tasks-manager.ts');
  assert.equal(typeof manager.BackgroundTasksManager, 'function');
  pi.registerCommand('test-background-core', {
    description: 'Verify background process and prompt policy contracts without a provider',
    async handler() {
      assert.equal(completionNotificationDelivery(true), 'steer');
      assert.equal(completionNotificationDelivery(false), 'followUp');
      assert.ok(isSuccessfulExit(0, null));
      for (const [code, signal] of [[null, null], [0, 'SIGTERM'], [null, 'SIGKILL'], [1, null]] as const) {
        assert.equal(isSuccessfulExit(code, signal), false);
      }
      assert.ok(isStaleContextError(Error('This extension ctx is stale after session replacement or reload.')));
      assert.equal(isStaleContextError(Error('render failed')), false);
      const policy = initializeShellPolicy();
      const sections = { intro: 'unchanged' };
      assert.equal(applyShellPolicyGuidance({ systemPrompt: 'default', systemPromptOptions: { sections } }, policy), undefined);
      assert.deepEqual(sections, { intro: 'unchanged' });
      const options = { sections: {}, forceSystemPrompt: 'forced' };
      const event = { systemPrompt: 'forced', systemPromptOptions: options };
      applyShellPolicyGuidance(event, policy);
      applyShellPolicyGuidance(event, policy);
      assert.equal(options.forceSystemPrompt.split('<pi_background_shell_policy>').length, 2);
      assert.ok(options.forceSystemPrompt.includes(shellPolicyPromptGuidelines(policy).join('\n')));
      const id = 'anthropic/claude-new';
      assert.equal(resolveClaudeCodeModelPolicy({ id }).thinkingPolicy, 'fixed-budget');
      assert.equal(resolveClaudeCodeModelPolicy({ id, compat: { forceAdaptiveThinking: true } }).thinkingPolicy, 'adaptive-effort');
      assert.ok(resolveClaudeCodeModelPolicy({ id: 'claude-fable-5-2' }).enforcesThinkingPrefixBinding);
      assert.equal(resolveClaudeCodeModelPolicy({ id: 'claude-fable-5' }).enforcesThinkingPrefixBinding, false);
      let captured!: OutputViewerRequest;
      assert.equal(requestOutputViewer({ emit: (_, data) => { captured = data as OutputViewerRequest; } }), undefined);
      assert.throws(() => captured.register(() => {}), /synchronously/);
    },
  });
}
