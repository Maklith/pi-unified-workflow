import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatSchedulerFooter } from '../vendor/scheduler/src/footer.js';

test('formats the earliest enabled future scheduled execution in the local timezone', () => {
  const now = Date.parse('2032-04-05T06:00:00.000Z');
  const tasks = [
    { enabled: true, nextRunAt: '2032-04-05T09:00:00.000Z' },
    { enabled: false, nextRunAt: '2032-04-05T06:01:00.000Z' },
    { enabled: true, nextRunAt: '2032-04-05T07:00:00.000Z' },
    { enabled: true, nextRunAt: '2032-04-05T05:59:00.000Z' },
  ];
  const date = new Date('2032-04-05T07:00:00.000Z');
  const offset = -date.getTimezoneOffset();
  const zone = `UTC${offset < 0 ? '-' : '+'}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0')}:${String(Math.abs(offset) % 60).padStart(2, '0')}`;
  const local = new Intl.DateTimeFormat(undefined, {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).format(date);
  assert.equal(formatSchedulerFooter(tasks, now), `scheduler: next ${local} ${zone}`);
});

test('clears the scheduler footer when no enabled future run exists', () => {
  const now = Date.parse('2032-04-05T06:00:00.000Z');
  assert.equal(formatSchedulerFooter([], now), undefined);
  assert.equal(formatSchedulerFooter([
    { enabled: false, nextRunAt: '2032-04-05T07:00:00.000Z' },
    { enabled: true, nextRunAt: 'invalid-date' },
    { enabled: true, nextRunAt: '2032-04-05T06:00:00.000Z' },
    { enabled: true },
  ], now), undefined);
});
