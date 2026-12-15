import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { ExternalWork } from '../../coordination.ts';
import background from '../../vendor/background/src/extension.ts';

export default async function backgroundActivity(pi: ExtensionAPI) {
  const work = new ExternalWork(pi);
  await background(pi, work);
  pi.registerCommand('test-pending', {
    description: 'Read the real session activity gate.',
    async handler(_, ctx) {
      ctx.ui.notify(String(work.pending(ctx.sessionManager.getSessionId())), 'info');
    },
  });
}
