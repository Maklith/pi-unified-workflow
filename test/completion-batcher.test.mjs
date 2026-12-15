import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CompletionBatcher } from '../vendor/background/src/core/completion-batcher.ts';

function message(id, status = 'completed') {
  return {
    customType: 'background-task-notification', display: true,
    content: `<background-task-notification><task-id>${id}</task-id><status>${status}</status></background-task-notification>`,
    details: { id, status, notified: true },
  };
}
const wake = { deliverAs: 'followUp', triggerTurn: true };
const displayOnly = { ...wake, triggerTurn: false };

function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  const batcher = new CompletionBatcher((record, options) => sent.push({ record, options }));
  return { sent, batcher, tick: ms => t.mock.timers.tick(ms) };
}

test('one follow-up contains all completions across a busy run, including an overlapping idle window', async t => {
  const { sent, batcher, tick } = setup(t);
  const records = Array.from({ length: 10 }, (_, i) => message(String(i), ['completed', 'failed', 'killed'][i % 3]));
  const receipts = [batcher.enqueue(records[0], wake)];
  tick(100);
  batcher.agentStarted();
  for (const record of records.slice(1)) {
    tick(1000);
    receipts.push(batcher.enqueue(record, wake));
  }
  assert.equal(sent.length, 0);
  batcher.agentEnded();
  tick(1000);
  assert.deepEqual(await Promise.all(receipts), Array(10).fill(true));
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].options, wake);
  assert.equal(sent[0].record.content, records.map(m => m.content).join('\n'));
  assert.deepEqual(sent[0].record.details.tasks, records.map(m => m.details));
});

test('idle batches use a fixed deadline, independent wake modes and original singleton format', async t => {
  const { sent, batcher, tick } = setup(t);
  const single = message('solo');
  batcher.enqueue(message('A'), wake);
  tick(299);
  batcher.enqueue(message('B'), wake);
  const receipt = batcher.enqueue(single, displayOnly);
  assert.equal(sent.length, 0);
  tick(1);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].record.details.tasks.map(task => task.id), ['A', 'B']);
  batcher.agentStarted();
  tick(299);
  assert.equal(await receipt, true);
  assert.deepEqual(sent[1], { record: single, options: displayOnly });
  batcher.agentEnded();
  assert.equal(sent.length, 2);
});

test('shutdown cancels pending receipts and timers without sending to another session', async t => {
  const { sent, batcher, tick } = setup(t);
  batcher.agentStarted();
  const a = batcher.enqueue(message('a'), wake);
  const b = batcher.enqueue(message('b'), displayOnly);
  batcher.close();
  batcher.agentEnded();
  tick(1000);
  assert.deepEqual(await Promise.all([a, b, batcher.enqueue(message('c'), wake)]), [false, false, false]);
  assert.equal(sent.length, 0);
});

test('a synchronous host failure rejects every receipt and leaves later batches usable', async () => {
  let attempts = 0;
  const batcher = new CompletionBatcher(() => { if (++attempts === 1) throw new Error('send failed'); });
  batcher.agentStarted();
  const checks = ['a', 'b'].map(id => assert.rejects(batcher.enqueue(message(id), wake), /send failed/));
  batcher.agentEnded();
  await Promise.all(checks);
  batcher.agentStarted();
  const next = batcher.enqueue(message('c'), wake);
  batcher.agentEnded();
  assert.equal(await next, true);
  assert.equal(attempts, 2);
});
