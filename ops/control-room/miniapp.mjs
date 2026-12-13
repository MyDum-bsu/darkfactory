import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { SECURITY_HEADERS } from './origin-guard.mjs';
import { factoryProject } from '../telegram-bridge/v2/config.mjs';
import { mobileSnapshot } from '../telegram-bridge/v2/html-report.mjs';

const endpoint = '/api/miniapp/snapshot';
const assets = new Map([
  ['/miniapp/', ['text/html', new URL('./miniapp/index.html', import.meta.url)]],
  ['/miniapp/telegram-web-app.js', ['text/javascript', new URL('./telegram-web-apps.js', import.meta.resolve('@twa-dev/sdk'))]],
  ...['client.mjs', 'dashboard.mjs', 'dashboard.css'].map(file =>
    ['/miniapp/' + file, [file.endsWith('.css') ? 'text/css' : 'text/javascript', new URL('./miniapp/' + file, import.meta.url)]]),
]);

export function validInitData(data, { token, ownerId }, now) {
  if (typeof token !== 'string' || !/^[1-9]\d*:[\w-]+$/.test(token) ||
      !Number.isSafeInteger(ownerId) || ownerId <= 0 || !Number.isFinite(now) ||
      typeof data !== 'string' || !data.length || data.length > 8192) return false;
  try {
    const fields = new Map();
    // Reject ambiguous query encodings, duplicate keys and injected lines.
    for (const item of data.split('&')) {
      const i = item.indexOf('=');
      const key = item.slice(0, i);
      const value = decodeURIComponent(item.slice(i + 1).replaceAll('+', ' '));
      if (i <= 0 || !/^[a-z][a-z0-9_]*$/.test(key) || fields.has(key) || /[\x00-\x1f]/.test(value)) return false;
      fields.set(key, value);
    }
    const hash = fields.get('hash');
    if (!/^[a-f0-9]{64}$/.test(hash)) return false;
    fields.delete('hash');
    const check = [...fields.keys()].sort().map(k => k + '=' + fields.get(k)).join('\n');
    const secret = createHmac('sha256', 'WebAppData').update(token).digest();
    const mac = createHmac('sha256', secret).update(check).digest();
    if (!timingSafeEqual(mac, Buffer.from(hash, 'hex'))) return false;
    const date = fields.get('auth_date');
    const age = Math.floor(now / 1000) - Number(date);
    return /^[1-9]\d{0,11}$/.test(date) && age >= 0 && age <= 300 &&
      JSON.parse(fields.get('user'))?.id === ownerId;
  } catch { return false; }
}

// This handler also owns a dedicated loopback listener. Never delegate an
// unmatched request on the public port to the aggregator's private router.
export function miniappHandler({ snapshot, now, config }) {
  return async (req, res) => {
    const reply = (status, body, type = 'application/json') => {
      res.writeHead(status, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store',
        'Content-Type': type + '; charset=utf-8' });
      res.end(type === 'application/json' ? JSON.stringify(body) : body);
    };
    try {
      const path = req.url;
      if (req.method !== 'GET') return reply(405, { error: 'method_not_allowed' });
      const asset = assets.get(path);
      if (asset) return reply(200, await readFile(asset[1]), asset[0]);
      if (path !== endpoint) return reply(404, { error: 'not_found' });
      const auth = req.headersDistinct.authorization;
      if (auth?.length !== 1 || !auth[0].startsWith('tma ') || !validInitData(auth[0].slice(4), config, now())) {
        return reply(403, { error: 'forbidden' });
      }
      const data = await snapshot();
      return reply(200, mobileSnapshot({ config, now, log: () => {} }, data));
    } catch { return reply(503, { error: 'unavailable' }); }
  };
}

export function miniappConfig(env) {
  const projects = (env.TELEGRAM_OPS_PROJECTS ?? 'darkfactory').split(',').map(s => s.trim());
  const id = env.TELEGRAM_OWNER_USER_ID;
  return { projects: projects.filter(factoryProject), token: env.TELEGRAM_BOT_TOKEN,
    ownerId: /^[1-9]\d*$/.test(id) ? Number(id) : null,
    runsFile: env.TELEGRAM_OPS_RUNS_FILE ?? env.TELEGRAM_OPS_ASTRA_FILE,
    portToken: env.TELEGRAM_OPS_PORT_TOKEN, asrToken: env.TELEGRAM_ASR_TOKEN };
}
