import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default async function _backgroundLazyImportSmoke(_pi: ExtensionAPI): Promise<void> {
  const manager = await import('../../vendor/background/src/ui/background-tasks-manager.ts');
  if (typeof manager.BackgroundTasksManager !== 'function') {
    throw new Error('BackgroundTasksManager export is unavailable');
  }
}
