import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { ExternalWork } from '../../coordination.ts';
import { registerAskUserQuestionTool } from '../../vendor/ask-user-question/ask-user-question.ts';

export default function questionRepairs(pi: ExtensionAPI): void {
  class TrackedWork extends ExternalWork {
    override holdQuestion(sessionId: string) {
      const release = super.holdQuestion(sessionId);
      pi.events.emit('test:question-work', { action: 'hold', pending: this.pending(sessionId) });
      return () => {
        release();
        pi.events.emit('test:question-work', { action: 'release', pending: this.pending(sessionId) });
      };
    }
  }
  registerAskUserQuestionTool(pi, new TrackedWork(pi));
}
