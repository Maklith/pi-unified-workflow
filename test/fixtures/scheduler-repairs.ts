import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { ExternalWork } from '../../coordination.ts';
import schedulerExtension from '../../vendor/scheduler/src/extension.ts';
import { PersistentTaskScheduler } from '../../vendor/scheduler/src/index.ts';
import { FileSchedulerLock, JsonScheduledTaskStore } from '../../vendor/scheduler/src/stores.ts';

// Load the scheduler through Pi's own TS loader and SDK resolution.
export default function register(pi: ExtensionAPI): void {
  pi.registerCommand('test-scheduler-repairs', {
    description: 'Expose the loaded scheduler to the isolated Node test harness',
    async handler(_args, ctx) {
      Object.assign(ctx, {
        ExternalWork, schedulerExtension, FileSchedulerLock, JsonScheduledTaskStore, PersistentTaskScheduler,
      });
    },
  });
}
