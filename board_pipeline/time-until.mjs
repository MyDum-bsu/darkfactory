const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

function validDateOnly(value) {
  const match = DATE_ONLY.exec(value);
  if (!match) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day;
}

function validIsoTimestamp(value) {
  const match = ISO_TIMESTAMP.exec(value);
  if (!match) return false;
  const [, year, month, day, hour, minute, second = '0', offset] = match;
  if (!validDateOnly(`${year}-${month}-${day}`) || Number(hour) > 23 ||
      Number(minute) > 59 || Number(second) > 59) return false;
  if (offset !== 'Z') {
    const [offsetHour, offsetMinute] = offset.split(':').map(Number);
    if (Math.abs(offsetHour) > 23 || offsetMinute > 59) return false;
  }
  return Number.isFinite(Date.parse(value));
}

export function untilMs(until) {
  if (until === undefined || until === null || until === '') return null;
  if (until instanceof Date) {
    const ms = until.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof until !== 'string') return null;
  const value = until.trim();
  if (DATE_ONLY.test(value)) {
    if (!validDateOnly(value)) return null;
    return Date.parse(`${value}T23:59:59.999Z`);
  }
  return validIsoTimestamp(value) ? Date.parse(value) : null;
}
