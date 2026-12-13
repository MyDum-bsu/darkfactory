import { setTimeout as delay } from 'node:timers/promises';

const fault = code => Object.assign(new Error(code), { code });

export function createQuietDigest({ store, timeZone, publish }) {
  const clock = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const pref = `cockpit:digest:${store.kvGet('group_chat_id')}:enabled`;
  const enabled = () => store.kvGet(pref) === true;
  async function tick(date = new Date()) {
    if (!enabled()) return;
    const p = Object.fromEntries(clock.formatToParts(date).map(({type,value}) => [type,value]));
    const slot = { '07:30': 'morning', '20:30': 'evening' }[`${p.hour}:${p.minute}`];
    if (!slot) return;
    const key = `cockpit:digest:${p.year}-${p.month}-${p.day}:${slot}`;
    if (store.kvGet(key) !== undefined) return;
    // Claim after rendering, immediately before the first external send. An
    // interrupted/ambiguous Telegram send cannot safely be retried by a timer.
    const receipt = await publish(`${slot} digest`, () => enabled() && store.kvClaim(key, 'sending'));
    if (receipt) store.kvSet(key, 'delivered');
  }
  return {
    tick,
    async command(arg) {
      if (arg === 'now') { await publish('On-demand digest'); return 'Digest published.'; }
      if (arg === 'on' || arg === 'off') store.kvSet(pref, arg === 'on');
      else if (arg) throw fault('use_digest_on_off_now');
      return `Scheduled digests: ${enabled() ? 'on' : 'off'}.`;
    },
    async run(signal) {
      while (!signal.aborted) {
        try { await tick(); } catch { console.error('digest_delivery_failed'); }
        await delay(15_000, undefined, { signal }).catch(() => {});
      }
    },
  };
}
