export function formatSchedulerFooter(tasks, now = Date.now()) {
  const next = tasks
    .filter((task) => task.enabled && task.nextRunAt && Number.isFinite(Date.parse(task.nextRunAt)) && Date.parse(task.nextRunAt) > now)
    .sort((left, right) => Date.parse(left.nextRunAt) - Date.parse(right.nextRunAt))[0];
  if (!next) return undefined;

  const date = new Date(next.nextRunAt);
  const offset = -date.getTimezoneOffset();
  const sign = offset < 0 ? '-' : '+';
  const absoluteOffset = Math.abs(offset);
  const zone = `UTC${sign}${String(Math.floor(absoluteOffset / 60)).padStart(2, '0')}:${String(absoluteOffset % 60).padStart(2, '0')}`;
  const localTime = new Intl.DateTimeFormat(undefined, {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).format(date);
  return `scheduler: next ${localTime} ${zone}`;
}
