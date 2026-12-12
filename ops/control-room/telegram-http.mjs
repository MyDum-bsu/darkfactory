import { join } from 'node:path';
import { writerAvailable } from './board-observer.mjs';
import { envelope, hash, operations } from './telegram-contract.mjs';
import { emptyOps, killSwitchState, openTelegramPort } from './telegram-store.mjs';

const root = '/api/telegram/receipts';
const enabled = value => typeof value === 'string' && /^[!-~]{1,512}$/.test(value);
const single = (req, name) => req.headersDistinct?.[name]?.length === 1 ? req.headers[name] : null;

export function telegramSurface({ directory, killSwitchPath = join(directory, 'kill-switch'),
  token, herdrToken, legacyToken, now, readBody, equal, headers, checkBoard, projects }) {
  let port;
  const configured = Boolean(token || herdrToken);
  const distinct = !equal(token, herdrToken) && !equal(token, legacyToken) && !equal(herdrToken, legacyToken);
  const telegram = distinct && enabled(token);
  const herdr = distinct && enabled(herdrToken);
  const open = () => port ??= openTelegramPort({ directory, killSwitchPath, now });

  function snapshot(healthy) {
    if (!telegram && !herdr) return emptyOps();
    try {
      return open().snapshot(healthy && telegram);
    } catch { return emptyOps(); }
  }

  async function admission(project) {
    const start = now();
    let timer;
    try {
      const observed = await Promise.race([checkBoard(project), new Promise(resolve => {
        timer = setTimeout(() => resolve(false), 5000);
        timer.unref();
      })]);
      const tasks = Array.isArray(observed) ? observed : observed?.ok === true && observed.tasks;
      if (!Array.isArray(tasks)) return null;
      return { boardCheckedAt: start, writerFree: writerAvailable(tasks, project, projects) };
    } catch { return null; } finally { clearTimeout(timer); }
  }

  async function handle(req, res, url) {
    const reply = (code, data, extra) => {
      res.writeHead(code, headers({ 'Cache-Control': 'no-store', ...extra }));
      res.end(JSON.stringify(data));
    };
    const error = (code, message, extra) => reply(code, { error: message }, extra);
    const op = operations.get(url.pathname);
    const lookup = url.pathname === root || url.pathname.startsWith(root + '/');
    if (!op && !lookup) return error(404, 'not_found');
    if (req.method !== (lookup ? 'GET' : 'POST')) return error(405, 'method_not_allowed', { Allow: lookup ? 'GET' : 'POST' });
    if (!telegram && !herdr) return error(403, 'port_disabled');
    const auth = single(req, 'authorization');
    const secret = auth?.startsWith('Bearer ') ? auth.slice(7) : null;
    const client = telegram && equal(secret, token) ? 'telegram' : herdr && equal(secret, herdrToken) ? 'herdr' : null;
    if (!client) return error(401, 'unauthorized');
    if (client === 'herdr' && op && op !== 'answers') return error(403, 'operation_forbidden');
    if (lookup) {
      const query = url.pathname === root;
      const key = query ? url.searchParams.get('key') : url.pathname.slice(root.length + 1);
      if (!hash(key) || url.searchParams.size !== (query ? 1 : 0)) return error(400, 'invalid_key');
      try {
        const receipt = open().receipt(key);
        return receipt ? reply(200, receipt) : error(404, 'receipt_missing');
      } catch { return error(503, 'port_unavailable'); }
    }
    const key = single(req, 'idempotency-key');
    if (!hash(key) || url.search) return error(400, 'invalid_key');
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(single(req, 'content-type') ?? '') ||
        req.headers['content-encoding'] != null) return error(415, 'json_required');
    let request;
    try {
      const text = await readBody(req, 16 * 1024, { onDestroy(e) {
        error(e.code === 'body_read_timeout' ? 408 : 413, e.code, { Connection: 'close' });
        return true;
      } });
      request = JSON.parse(text);
      if (text.includes('\uFFFD') || !envelope(request, op, key)) return error(400, 'invalid_request');
    } catch {
      if (!res.writableEnded) error(400, 'invalid_request');
      return;
    }
    try {
      const db = open();
      // Replays and readback continue when Board or the switch is down.
      const checked = db.receipt(key) || killSwitchState(killSwitchPath) !== false
        ? null : await admission(request.payload.project);
      const result = db.submit(request, { operation: op, key, client, ...checked });
      return reply(200, result);
    } catch (e) {
      return e.message === 'idempotency_conflict' ? error(409, 'idempotency_conflict') : error(503, 'port_unavailable');
    }
  }
  return { configured, distinct, snapshot, handle, close() { port?.close(); port = undefined; } };
}
