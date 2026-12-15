import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { ExternalWork } from '../../coordination.ts';
import sessionGoal from '../../extensions/session-goal.ts';
import taskSchedulerExtension from '../../vendor/scheduler/src/extension.ts';

function within<T>(promise: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([promise, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), 4_000);
  })]).finally(() => clearTimeout(timer));
}

// Run through the same Pi loader as the installed extension so its vendor SDK dependencies resolve.
export default function registerSchedulerGoalIntegration(loaderPi: ExtensionAPI): void {
  loaderPi.registerCommand('test-scheduler-goal', {
    description: 'Regression check for the scheduler and Goal lifecycle',
    async handler() {
      const cwd = await mkdtemp(path.join(os.tmpdir(), 'pi-scheduler-goal-'));
      const sessionId = 'scheduler-goal-integration';
      let idle = true;
      const messages: string[] = [];
      const handlers = new Map<string, Array<(event: object, ctx: unknown) => unknown>>();
      const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
      const tools = new Map<string, (id: string, params: object, ...rest: unknown[]) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>>();
      const ctx = {
        cwd,
        model: {},
        sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined, getEntries: () => [] },
        isIdle: () => idle,
        hasPendingMessages: () => false,
        ui: { notify() {}, setStatus() {}, setWidget() {} },
      };
      const emit = async (name: string, event = {}) => {
        for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
      };
      let markDispatched: () => void;
      let markContinued: () => void;
      const dispatched = new Promise<void>((resolve) => { markDispatched = resolve; });
      const continued = new Promise<void>((resolve) => { markContinued = resolve; });
      const pi = {
        on(name: string, handler: NonNullable<ReturnType<typeof handlers.get>>[number]) {
          handlers.set(name, [...(handlers.get(name) ?? []), handler]);
        },
        registerCommand(name: string, command: { handler: NonNullable<ReturnType<typeof commands.get>> }) {
          commands.set(name, command.handler);
        },
        registerTool(tool: { name: string; execute: NonNullable<ReturnType<typeof tools.get>> }) {
          tools.set(tool.name, tool.execute);
        },
        appendEntry() {},
        sendUserMessage(prompt: string) {
          idle = false;
          messages.push(prompt);
          markDispatched();
        },
        sendMessage(message: { content: string }) {
          assert.equal(idle, true);
          idle = false;
          messages.push(message.content);
          if (messages.includes('scheduled dispatch')) markContinued();
        },
      } as unknown as ExtensionAPI;
      const work = new ExternalWork(pi);
      taskSchedulerExtension(pi, { dataDir: cwd }, work);
      sessionGoal(pi, work);
      const command = (name: string, args = '') => commands.get(name)!(args, ctx);
      const create = async (type: string, schedule: string, enabled = true) => {
        const result = await tools.get('scheduler_create')!('create', { type, schedule, enabled, prompt: 'scheduled dispatch' }, undefined, undefined, ctx);
        assert.equal(result.isError ?? false, false, result.content[0]?.text);
        return JSON.parse(result.content[0]!.text);
      };

      try {
        await emit('session_start');
        await create('once', '+10m', false);
        assert.equal(work.pending(sessionId), false, 'disabled schedule is not a blocker');
        const once = await create('once', '+10m');
        const interval = await create('interval', '10m');
        await command('goal', 'verify cancellation');
        await setImmediate();
        assert.deepEqual(messages, []);
        await command('cron', `disable ${once.id}`);
        await setImmediate();
        assert.deepEqual(messages, [], 'the interval is still armed');
        await command('cron', `delete ${interval.id}`);
        await setImmediate();
        assert.deepEqual(messages, ['Session goal continuation.']);
        await command('goal-clear');
        idle = true;
        await emit('agent_settled');
        messages.length = 0;

        await create('once', '+2s');
        await command('goal', 'verify natural dispatch');
        await setImmediate();
        assert.deepEqual(messages, [], 'the waiting timer prevents continuation');
        await within(dispatched, 'The one-shot timer did not dispatch');
        assert.deepEqual(messages, ['scheduled dispatch']);
        assert.equal(work.pending(sessionId), true, 'the scheduled turn owns the gate after dispatch');
        idle = true;
        await emit('agent_settled');
        await within(continued, 'Goal did not resume after the scheduled turn');
        assert.deepEqual(messages, ['scheduled dispatch', 'Session goal continuation.']);
      } finally {
        await emit('session_shutdown');
        await rm(cwd, { recursive: true, force: true });
      }
    },
  });
}
