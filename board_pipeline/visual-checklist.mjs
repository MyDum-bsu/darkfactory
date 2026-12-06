export const REQUIRED_VIEWS = Object.freeze(['1440x900', '390x844']);
const text = v => typeof v === 'string' && v.trim().length > 0 && v.length <= 240 && !/[\x00-\x1f\x7f]/.test(v);
const count = v => Number.isSafeInteger(v) && v >= 0;

export function validChecklist(list) {
  return Array.isArray(list) && list.length === REQUIRED_VIEWS.length && REQUIRED_VIEWS.every(view => {
    const row = list.find(item => item?.viewport === view);
    return row && Object.keys(row).length === 6 && typeof row.png === 'string' && /^[a-f0-9]{64}$/.test(row.png) &&
      [row.action, row.expected, row.observed].every(text) && count(row.consoleErrors);
  });
}
export const flowsPass = list => list.every(row => row.expected === row.observed && row.consoleErrors === 0);
