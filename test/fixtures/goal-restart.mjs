import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { ExternalWork } from '../../coordination.ts';
import sessionGoal from '../../extensions/session-goal.ts';

const [sdk, phase] = process.argv.slice(2);
const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = await import(pathToFileURL(sdk));
const cwd = process.cwd();
const agentDir = process.env.PI_CODING_AGENT_DIR;
const sessionManager = phase === 'set' ? SessionManager.create(cwd) : SessionManager.continueRecent(cwd);
const settingsManager = SettingsManager.inMemory();
const objective = 'Verify persistence after exit';
if (phase === 'set') sessionManager.appendMessage({ role: 'user', content: 'Start a saved conversation', timestamp: Date.now() });
const errors = [];
let widget;
const resourceLoader = new DefaultResourceLoader({
  cwd, agentDir, settingsManager, noExtensions: true, noPromptTemplates: true, noThemes: true, noSkills: true, noContextFiles: true,
  extensionFactories: [pi => {
    // Exercise Pi's real reload and command dispatch without sending any model requests.
    const work = new ExternalWork(pi);
    pi.on('session_start', (_, ctx) => work.register('busy', ctx.sessionManager.getSessionId(), () => true));
    sessionGoal(pi, work);
  }],
});
await resourceLoader.reload();
const { session } = await createAgentSession({ cwd, agentDir, resourceLoader, settingsManager, sessionManager });
try {
  await session.bindExtensions({
    onError: error => errors.push(error),
    uiContext: {
      setWidget(key, lines) { if (key === 'pi-unified-session-goal') widget = lines; },
      notify(message, level) { if (level === 'error') errors.push(message); },
    },
  });
  assert.deepEqual(errors, []);
  assert.ok(session.extensionRunner.getCommand('goal'));
  if (phase === 'set') {
    await session.prompt(`/goal ${objective}`);
    assert.equal(widget?.[1], `└─ ${objective}`);
    widget = undefined;
    await session.reload();
    assert.deepEqual(widget, ['Goal', `└─ ${objective}`, '']);
  } else if (phase === 'clear') {
    assert.deepEqual(widget, ['Goal', `└─ ${objective}`, '']);
    await session.prompt('/goal-clear');
    assert.equal(widget, undefined);
  } else {
    assert.equal(widget, undefined);
  }
  assert.deepEqual(errors, []);
  await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
} finally {
  session.dispose();
}
