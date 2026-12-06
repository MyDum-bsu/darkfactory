import { randomBytes } from 'node:crypto';

const prefix = 'local:owner-preview:';
const fail = code => { throw Object.assign(new Error(code), { code }); };

// observe is the narrow controller port. Outbox acknowledgment and callback
// arbitration use the same database as inbound deduplication (BEGIN IMMEDIATE).
export function createPreviewStore({ db, transaction, prepareRows, insertOutbox, identity }) {
  db.exec(`CREATE TABLE IF NOT EXISTS release_previews(
    id TEXT PRIMARY KEY, subject TEXT NOT NULL, token TEXT UNIQUE NOT NULL, message INTEGER,
    delivered INTEGER, expires INTEGER, decision TEXT) STRICT`);
  const { ownerId, botId } = identity;
  const isJob = job => job.job_key.startsWith(prefix);

  function observe(subject) {
    const { window_id: id, sha, base_sha, target, preview_url, windowMs } = subject;
    const url = URL.parse(preview_url);
    if (!/^[a-f0-9]{64}$/.test(id) || ![sha, base_sha].every(x => typeof x === 'string' && /^[a-f0-9]{40}$/.test(x)) ||
        !/^[a-z0-9][a-z0-9_.-]{0,39}$/.test(target) || !url || !['http:', 'https:'].includes(url.protocol) ||
        url.username || url.password || !Number.isSafeInteger(windowMs) || windowMs < 1) fail('preview_subject_invalid');
    const checklist = subject.checklist;
    const serialized = JSON.stringify({ window_id: id, sha, base_sha, target, preview_url, windowMs, checklist });
    return transaction(() => {
      const row = db.prepare('SELECT * FROM release_previews WHERE id=?').get(id);
      if (!row) {
        const token = randomBytes(16).toString('hex');
        const jobKey = prefix + id;
        const steps = (checklist ?? []).map(row => `${row.viewport}: ${row.action}\nExpected: ${row.expected}\nObserved: ${row.observed}\nConsole errors: ${row.consoleErrors}; PNG: ${row.png}`).join('\n');
        const rows = prepareRows(jobKey, 'sendMessage', { chat_id: ownerId,
          text: `#Needs-You · Owner preview\n${target}\nSHA ${sha}\nBase ${base_sha}\n${preview_url}\n${steps}\nWindow: ${windowMs / 60000} min from delivery. Return requests rework. Accept continues to release checks; it does not grant deployment permission.`,
          buttons: [[{ text: 'Return for rework', callback_data: `pv:${token}:return` },
            { text: 'Accept preview', callback_data: `pv:${token}:accept` }]] });
        if (rows.length !== 1) fail('preview_card_too_large');
        db.prepare('INSERT INTO release_previews(id,subject,token) VALUES(?,?,?)').run(id, serialized, token);
        insertOutbox.run(jobKey, 0, 'sendMessage', ownerId, JSON.stringify(rows[0].wire));
      } else if (row.subject !== serialized) fail('preview_subject_changed');
      if (!row?.message) {
        if (db.prepare('SELECT status FROM outbox_queue WHERE job_key=?').get(prefix + id)?.status === 'failed') fail('preview_delivery_unconfirmed');
        return { receipt: null, decision: null };
      }
      let decision = row.decision;
      if (decision === null && Date.now() > row.expires) {
        decision = 'timeout';
        db.prepare('UPDATE release_previews SET decision=? WHERE id=? AND decision IS NULL').run(decision, id);
      }
      return { receipt: { ...subject, channel: 'owner', message_id: row.message, delivered_at: row.delivered, expires_at: row.expires }, decision };
    });
  }

  function sent(job, result) {
    transaction(() => {
      const id = job.job_key.slice(prefix.length);
      const row = db.prepare('SELECT subject,message FROM release_previews WHERE id=?').get(id);
      if (!row || row.message !== null) return;
      const delivered = result?.date * 1000;
      const expires = delivered + JSON.parse(row.subject).windowMs;
      const confirmed = result?.chat?.id === ownerId && result.chat.type === 'private' && job.chat_id === ownerId &&
        Number.isSafeInteger(result.message_id) && result.message_id > 0 && Number.isSafeInteger(result.date) &&
        delivered > 0 && delivered <= Date.now() && Number.isSafeInteger(expires);
      if (confirmed) db.prepare('UPDATE release_previews SET delivered=?,expires=?,message=? WHERE id=?').run(delivered, expires, result.message_id, id);
      db.prepare('UPDATE outbox_queue SET status=? WHERE id=?').run(confirmed ? 'sent' : 'failed', job.id);
    });
  }

  function callback(query) {
    const match = /^pv:([0-9a-f]{32}):(return|accept)$/.exec(query.data);
    if (!match || query.from?.id !== ownerId || query.message?.chat?.type !== 'private' || query.message.chat.id !== ownerId ||
        String(query.message.from?.id) !== botId || query.message.from.is_bot !== true || !Number.isSafeInteger(query.message.message_id)) return;
    db.prepare(`UPDATE release_previews SET decision=? WHERE token=? AND message=? AND decision IS NULL AND expires>=?`)
      .run(match[2], match[1], query.message.message_id, Date.now());
  }

  return { observe, callback, sent, isJob, claim: job => !isJob(job) ||
    db.prepare("UPDATE outbox_queue SET status='sending' WHERE id=? AND status='pending'").run(job.id).changes === 1 };
}
