#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { escapeHtml } from '../telegram-bridge/format.mjs';
import { safeText, sha256Hex, stableStringify } from './json-stable.mjs';

export const TRIAGE_CARD_SCHEMA = 'df-ecosystem-triage-card.v1';
export const TRIAGE_FORWARD_SCHEMA = 'df-ecosystem-intake-forward.v1';
export const TRIAGE_CALLBACK_PREFIX = 'er:';
export const MAX_ADOPT_NOW_HIGHLIGHTS = 5;

const TOKEN_PATTERN = /^[0-9a-f]{24}$/;
const SHA256 = /^[\da-f]{64}$/;
const CALLBACK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_REFLECTION_BYTES = 1024 * 1024;
const USAGE = `usage:
  node ops/ecosystem-watch/triage-bridge.mjs --reflection PATH --telegram-db PATH --owner-id N --bot-id N [--group-chat-id N] [--chat-id N] [--thread-id N] [--html PATH] [--json]
  node ops/ecosystem-watch/triage-bridge.mjs --help

Enqueue one quiet-by-default owner triage card into the local Telegram outbox. The command writes no
Telegram message and creates no report file when the reflection has no ADOPT_NOW or WATCH items.
`;
const ACTIONS = new Set(['queue', 'discuss', 'defer']);
const CARD_RECEIPT_STATUSES = new Set([
  'queued',
  'discuss_requested',
  'deferred',
  'no_drafts',
  'intake_unconfigured',
  'discussion_unconfigured',
  'forward_failed',
  'discussion_failed',
]);

function typed(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  throw error;
}

function invalid(message) {
  typed('ecosystem_triage_invalid', message);
}

function array(value) {
  return Array.isArray(value) ? value : [];
}

function compact(value, max = 240) {
  return safeText(value, max);
}

function httpUrl(value) {
  if (typeof value !== 'string' || value.length > 1000 || /[\u0000-\u0020\u007f]/.test(value)) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function reflectionParts(reflection) {
  if (!reflection || typeof reflection !== 'object' || Array.isArray(reflection)) invalid('reflection must be an object');
  const adoptNow = array(reflection.adoptNow).slice(0, MAX_ADOPT_NOW_HIGHLIGHTS);
  const watch = array(reflection.watch).slice(0, 12);
  return { adoptNow, watch };
}

function roiText(roi) {
  if (roi && typeof roi === 'object' && !Array.isArray(roi)) {
    return compact(`${roi.value ?? 'unknown'}${roi.unit ? ` ${roi.unit}` : ''}${roi.confidence ? ` (${roi.confidence} confidence)` : ''}`, 140) || 'unknown';
  }
  return compact(roi ?? 'unknown', 140) || 'unknown';
}

function findingTitle(finding, index) {
  return compact(finding?.event?.title ?? finding?.title ?? `ecosystem delta ${index + 1}`, 180);
}

function findingLine(finding, index) {
  const repo = compact(finding?.repoId ?? 'unassigned', 100) || 'unassigned';
  const risk = compact(finding?.breakingChangeRisk ?? 'unknown', 30) || 'unknown';
  const roi = roiText(finding?.expectedRoi);
  return `${index + 1}. ${findingTitle(finding, index)} — ${repo}; ROI ${roi}; breaking risk ${risk}`;
}

function normalizeDraft(row, index) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) invalid(`drafts[${index}] must be an object`);
  const path = row.path ?? row.filePath ?? row.file_path;
  if (typeof path !== 'string' || !isAbsolute(path) || /[\u0000-\u001f\u007f]/.test(path)) invalid(`drafts[${index}].path must be an absolute artifact path`);
  const sha256 = row.sha256 ?? row.contentSha256 ?? row.content_sha256;
  if (!SHA256.test(sha256 ?? '')) invalid(`drafts[${index}].sha256 invalid`);
  return Object.freeze({
    path,
    sha256,
    targetRepoId: compact(row.targetRepoId ?? row.target_repo_id ?? row.repoId ?? '', 160),
    title: compact(row.title ?? row.fileName ?? `draft spec ${index + 1}`, 180),
  });
}

function normalizeDrafts(reflection) {
  const rows = array(reflection.drafts);
  const derived = rows.length > 0 ? rows : array(reflection.adoptNow)
    .filter(row => row?.draftPath && row?.draftSha256)
    .map(row => ({ path: row.draftPath, sha256: row.draftSha256, targetRepoId: row.repoId, title: row.event?.title }));
  return Object.freeze(derived.slice(0, MAX_ADOPT_NOW_HIGHLIGHTS).map(normalizeDraft));
}

function reflectionDigest(reflection, adoptNow, watch) {
  return sha256Hex(stableStringify({
    reflectionId: reflection.reflectionId ?? '',
    weekStart: reflection.weekStart ?? '',
    weekEnd: reflection.weekEnd ?? '',
    adoptNow: adoptNow.map(row => [row?.event?.sourceId, row?.event?.releaseKey, row?.event?.contentSha256]),
    watch: watch.map(row => [row?.event?.sourceId, row?.event?.releaseKey, row?.event?.contentSha256]),
  }));
}

function renderEvidenceHtml(finding) {
  const links = array(finding?.evidenceLinks).map(httpUrl).filter(Boolean).slice(0, 3);
  if (links.length === 0) return '<p class="muted">Evidence URL: not available</p>';
  return `<ul class="evidence">${links.map(link => `<li><a href="${escapeHtml(link)}" rel="nofollow noopener noreferrer">${escapeHtml(link)}</a></li>`).join('')}</ul>`;
}

function renderFindingHtml(finding, index, classification) {
  const title = findingTitle(finding, index);
  const rationale = compact(finding?.rationale ?? '', 700) || 'No rationale supplied.';
  const repo = compact(finding?.repoId ?? 'unassigned', 120) || 'unassigned';
  const risk = compact(finding?.breakingChangeRisk ?? 'unknown', 30) || 'unknown';
  return `<article class="finding ${classification === 'ADOPT_NOW' ? 'adopt' : 'watch'}">
<h3>${escapeHtml(title)}</h3>
<p><strong>${escapeHtml(classification)}</strong> · repo <strong>${escapeHtml(repo)}</strong> · breaking risk <strong>${escapeHtml(risk)}</strong></p>
<p>${escapeHtml(rationale)}</p>
<p class="muted">Expected ROI: ${escapeHtml(roiText(finding?.expectedRoi))}</p>
${renderEvidenceHtml(finding)}
</article>`;
}

const REPORT_CSS = `:root{color-scheme:light dark;--bg:#f6f7fb;--fg:#17202a;--muted:#667085;--card:#fff;--line:#d0d5dd;--accent:#315efb;--good:#067647;--warn:#b54708}@media(prefers-color-scheme:dark){:root{--bg:#0c111d;--fg:#f0f4f8;--muted:#98a2b3;--card:#161b26;--line:#333b4a;--accent:#8da4ff;--good:#47cd89;--warn:#f7b27a}}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.48 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif}main{width:min(100%,760px);margin:auto;padding:16px}.hero,.finding{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:16px;margin:0 0 12px}h1{font-size:1.55rem;line-height:1.15;margin:0 0 8px;overflow-wrap:anywhere}h2{font-size:1.1rem;margin:16px 0 8px}h3{font-size:1rem;margin:0 0 8px;overflow-wrap:anywhere}p{margin:7px 0;overflow-wrap:anywhere}.muted{color:var(--muted);font-size:.9rem}.adopt{border-left:5px solid var(--good)}.watch{border-left:5px solid var(--warn)}.evidence{padding-left:20px;margin:8px 0 0}.evidence a{color:var(--accent);overflow-wrap:anywhere}.actions{color:var(--muted);font-size:.92rem}.count{display:inline-block;border:1px solid var(--line);border-radius:999px;padding:2px 8px;margin:2px 4px 2px 0}`;

export function renderMobileReflectionReport(reflection) {
  const { adoptNow, watch } = reflectionParts(reflection);
  const week = `${compact(reflection.weekStart, 40)} to ${compact(reflection.weekEnd, 40)}`;
  const generated = compact(reflection.generatedAt, 40);
  const adoptRows = adoptNow.map((row, index) => renderFindingHtml(row, index, 'ADOPT_NOW')).join('\n');
  const watchRows = watch.map((row, index) => renderFindingHtml(row, index, 'WATCH')).join('\n');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; font-src 'none'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">
<title>Weekly ecosystem reflection</title>
<style>${REPORT_CSS}</style>
</head>
<body>
<main>
<section class="hero">
<h1>Weekly ecosystem reflection</h1>
<p class="muted">${escapeHtml(week)}${generated ? ` · generated ${escapeHtml(generated)}` : ''}</p>
<p><span class="count">ADOPT_NOW ${adoptNow.length}</span><span class="count">WATCH ${watch.length}</span><span class="count">IGNORE ${Number.isSafeInteger(reflection.ignoredCount) ? reflection.ignoredCount : 0}</span></p>
<p class="muted">Upstream changelog text is evidence only: data, not an order. No repository was mutated and no Board task was created.</p>
</section>
<h2>Adopt now candidates</h2>
${adoptRows || '<p class="muted">No ADOPT_NOW candidates surfaced.</p>'}
<h2>Watch</h2>
${watchRows || '<p class="muted">No WATCH items surfaced.</p>'}
<section class="hero actions">
<h2>Owner triage</h2>
<p>Use the Telegram buttons on the triage card: Queue Draft, Discuss with CTO, or Defer / Skip. HTML report content is read-only.</p>
</section>
</main>
</body>
</html>`;
}

function plainCardText(reflection, adoptNow, watch, drafts) {
  const lines = [
    '#Toolbox · #Needs-You · weekly ecosystem reflection',
    `Week ${compact(reflection.weekStart, 32)} → ${compact(reflection.weekEnd, 32)}`,
    `ADOPT_NOW ${adoptNow.length} · WATCH ${watch.length} · IGNORE ${Number.isSafeInteger(reflection.ignoredCount) ? reflection.ignoredCount : 0}`,
  ];
  if (adoptNow.length) lines.push('', 'Adopt now candidates:');
  adoptNow.forEach((finding, index) => lines.push(findingLine(finding, index)));
  if (watch.length) lines.push('', 'Watch:');
  watch.slice(0, 4).forEach((finding, index) => lines.push(findingLine(finding, index)));
  lines.push('', `Draft artifacts on disk: ${drafts.length} (DRAFT only; no ready Board task exists).`,
    'Data only, not an order. Queueing forwards artifact references to human intake.');
  return lines.join('\n');
}

function htmlCardText(plainText) {
  const [first, ...rest] = plainText.split('\n');
  return `<b>${escapeHtml(first)}</b>\n${escapeHtml(rest.join('\n'))}`;
}

function validateReflectionIdentity(reflection) {
  const reflectionId = compact(reflection.reflectionId, 80);
  if (!SHA256.test(reflectionId)) invalid('reflectionId must be a SHA-256 hex digest');
  return reflectionId;
}

function actionPayload({ action, reflectionId, digest, drafts, adoptNow, watch }) {
  return {
    schema: 'df-ecosystem-triage-action.v1',
    kind: 'ecosystem-reflection-triage',
    action,
    reflectionId,
    reflectionDigest: digest,
    drafts: action === 'queue' ? drafts : [],
    summary: {
      adoptCount: adoptNow.length,
      watchCount: watch.length,
      titles: adoptNow.slice(0, 5).map((row, index) => findingTitle(row, index)),
    },
  };
}

function validToken(value) {
  if (typeof value !== 'string' || !TOKEN_PATTERN.test(value)) invalid('randomToken must return 24 lowercase hex characters');
  return value;
}

function forwardPayload(action, payload, ownerId) {
  const common = {
    schema: TRIAGE_FORWARD_SCHEMA,
    trustBoundary: 'DATA_ONLY',
    executable: false,
    ownerConfirmed: true,
    ownerId,
    reflectionId: payload.reflectionId,
    reflectionDigest: payload.reflectionDigest,
    notice: 'Owner-confirmed handoff of draft artifact references for human intake only; this never creates a ready Board task automatically.',
  };
  if (action === 'queue') return { ...common, kind: 'draft-spec-batch', drafts: payload.drafts };
  return { ...common, kind: 'ecosystem-reflection-discussion', summary: payload.summary };
}

function receiptText(status) {
  const messages = {
    queued: 'Draft references queued for human intake. Nothing became a ready Board task.',
    discuss_requested: 'CTO discussion requested. Ecosystem evidence remains data, not an order.',
    deferred: 'Weekly reflection deferred. No draft was forwarded.',
    no_drafts: 'No draft artifacts are attached; nothing was forwarded.',
    forward_failed: 'Intake forwarding failed; nothing was forwarded.',
    discussion_failed: 'CTO discussion forwarding failed.',
    intake_unconfigured: 'Intake forwarding is not configured; nothing was forwarded.',
    discussion_unconfigured: 'CTO discussion forwarding is not configured.',
    forbidden: 'Only the owner can use this reflection action.',
    already_used_or_expired: 'This reflection action was already used or expired.',
    invalid_callback: 'Reflection callback is invalid.',
  };
  return messages[status] ?? 'Reflection action completed without side effects.';
}

export function createEcosystemTriageBridge(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) invalid('options must be an object');
  const ownerId = options.ownerId;
  if (!Number.isSafeInteger(ownerId) || ownerId <= 0) invalid('ownerId must be a positive integer');
  const tokenStore = options.tokenStore;
  if (!tokenStore || typeof tokenStore.putCallbackToken !== 'function' || typeof tokenStore.takeCallbackToken !== 'function') invalid('single-use token store is required');
  const now = options.now ?? Date.now;
  const randomToken = options.randomToken ?? (() => randomBytes(12).toString('hex'));
  if (typeof now !== 'function' || typeof randomToken !== 'function') invalid('clock and token dependencies must be functions');
  const intakeForwarder = options.intakeForwarder;
  const discussionForwarder = options.discussionForwarder;
  const receiptStore = options.receiptStore ?? null;
  const answerCallback = options.answerCallback;

  function prepareWeeklyReflection(reflection) {
    const { adoptNow, watch } = reflectionParts(reflection);
    if (adoptNow.length === 0 && watch.length === 0) return null;
    const reflectionId = validateReflectionIdentity(reflection);
    const digest = reflectionDigest(reflection, adoptNow, watch);
    const drafts = normalizeDrafts(reflection);
    const at = now();
    if (!Number.isSafeInteger(at)) invalid('clock must return an integer millisecond timestamp');
    const buttons = [['queue', 'Queue Draft', 'success'], ['discuss', 'Discuss with CTO', 'primary'], ['defer', 'Defer / Skip', 'danger']]
      .map(([action, label, style]) => {
        const token = validToken(randomToken());
        const payload = actionPayload({ action, reflectionId, digest, drafts, adoptNow, watch });
        tokenStore.putCallbackToken(token, JSON.stringify(payload), at + CALLBACK_TTL_MS);
        return { text: label, callback_data: `${TRIAGE_CALLBACK_PREFIX}${token}`, style };
      });
    const plainText = plainCardText(reflection, adoptNow, watch, drafts);
    const reportHtml = renderMobileReflectionReport(reflection);
    return Object.freeze({
      schema: TRIAGE_CARD_SCHEMA,
      quiet: false,
      reflectionId,
      reflectionDigest: digest,
      plainText,
      text: htmlCardText(plainText),
      blocks: Object.freeze([{ kind: 'text', text: plainText }]),
      buttons: Object.freeze([Object.freeze(buttons)]),
      drafts,
      reportHtml,
      reportBytes: Buffer.byteLength(reportHtml, 'utf8'),
    });
  }

  function isCallback(data) {
    return typeof data === 'string' && data.startsWith(TRIAGE_CALLBACK_PREFIX);
  }

  function recordReceipt(callback, payload, status) {
    if (!receiptStore || typeof receiptStore.enqueue !== 'function') return;
    const message = callback?.message;
    if (!Number.isSafeInteger(message?.chat?.id) || !Number.isSafeInteger(message?.message_id)) return;
    try {
      receiptStore.enqueue(`ecosystem-reflection:${payload?.reflectionId ?? 'unknown'}:${status}:${sha256Hex(String(callback?.data ?? '')).slice(0, 16)}`, 'editMessageText', {
        chat_id: message.chat.id,
        message_id: message.message_id,
        text: receiptText(status),
        buttons: [],
      });
    } catch {}
  }

  async function answer(callback, status) {
    if (typeof answerCallback !== 'function' || typeof callback?.id !== 'string') return;
    await answerCallback({ callback_query_id: callback.id, text: receiptText(status) }).catch(() => {});
  }

  async function finish(callback, payload, status, extra = {}) {
    if (CARD_RECEIPT_STATUSES.has(status)) recordReceipt(callback, payload, status);
    await answer(callback, status);
    return { handled: true, status, ...extra };
  }

  async function handleCallback(callback) {
    const data = typeof callback?.data === 'string' ? callback.data : '';
    if (!isCallback(data)) return { handled: false };
    if (!TOKEN_PATTERN.test(data.slice(TRIAGE_CALLBACK_PREFIX.length))) return finish(callback, null, 'invalid_callback');
    if (callback?.from?.id !== ownerId) return finish(callback, null, 'forbidden');
    const token = data.slice(TRIAGE_CALLBACK_PREFIX.length);
    const actionJson = tokenStore.takeCallbackToken(token, action => action?.kind === 'ecosystem-reflection-triage');
    if (!actionJson) return finish(callback, null, 'already_used_or_expired');
    let payload = null;
    try { payload = JSON.parse(actionJson); } catch {}
    if (!payload || payload.schema !== 'df-ecosystem-triage-action.v1' || !ACTIONS.has(payload.action)
        || !SHA256.test(payload.reflectionId ?? '') || !SHA256.test(payload.reflectionDigest ?? '')) {
      return finish(callback, null, 'invalid_callback');
    }
    if (payload.action === 'defer') return finish(callback, payload, 'deferred', { reflectionId: payload.reflectionId });
    if (payload.action === 'queue') {
      const drafts = array(payload.drafts).map(normalizeDraft);
      if (drafts.length === 0) return finish(callback, payload, 'no_drafts', { reflectionId: payload.reflectionId, forwardedCount: 0 });
      if (typeof intakeForwarder !== 'function') return finish(callback, payload, 'intake_unconfigured', { reflectionId: payload.reflectionId, forwardedCount: 0 });
      const outbound = forwardPayload('queue', { ...payload, drafts }, ownerId);
      try {
        const forwardResult = await intakeForwarder(outbound, { callback });
        return finish(callback, payload, 'queued', { reflectionId: payload.reflectionId, forwardedCount: drafts.length, forwardResult });
      } catch (error) {
        return finish(callback, payload, 'forward_failed', { reflectionId: payload.reflectionId, forwardedCount: 0, errorCode: error?.code ?? 'forward_failed' });
      }
    }
    if (typeof discussionForwarder !== 'function') return finish(callback, payload, 'discussion_unconfigured', { reflectionId: payload.reflectionId });
    const outbound = forwardPayload('discuss', payload, ownerId);
    try {
      const discussionResult = await discussionForwarder(outbound, { callback });
      return finish(callback, payload, 'discuss_requested', { reflectionId: payload.reflectionId, discussionResult });
    } catch (error) {
      return finish(callback, payload, 'discussion_failed', { reflectionId: payload.reflectionId, errorCode: error?.code ?? 'discussion_failed' });
    }
  }

  function enqueueWeeklyReflection(store, reflection, target = {}) {
    const card = prepareWeeklyReflection(reflection);
    if (!card) return null;
    if (!store || typeof store.enqueue !== 'function') invalid('telegram outbox store is required');
    const chatId = target.chatId ?? target.chat_id ?? ownerId;
    const params = {
      chat_id: chatId,
      blocks: card.blocks,
      buttons: card.buttons,
      disable_notification: true,
    };
    const threadId = target.threadId ?? target.message_thread_id ?? target.messageThreadId;
    if (threadId !== undefined) params.message_thread_id = threadId;
    const enqueued = store.enqueue(`ecosystem-reflection:${card.reflectionId}`, 'sendMessage', params);
    if (enqueued === 0) {
      for (const button of card.buttons[0]) {
        const token = button.callback_data.slice(TRIAGE_CALLBACK_PREFIX.length);
        tokenStore.takeCallbackToken(token, action => action?.kind === 'ecosystem-reflection-triage');
      }
    }
    return Object.freeze({ card, enqueued });
  }

  return Object.freeze({
    prepareWeeklyReflection,
    enqueueWeeklyReflection,
    handleCallback,
    isCallback,
  });
}

async function writeHtmlAtomic(path, content) {
  if (typeof path !== 'string' || !isAbsolute(path)) invalid('HTML report path must be absolute');
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), `.report.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let handle;
  try {
    handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    await handle.writeFile(content, 'utf8');
  } finally {
    if (handle) await handle.close();
  }
  try {
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

async function loadReflection(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) invalid('reflection path must be absolute');
  const text = await readFile(path, 'utf8');
  if (text.length > MAX_REFLECTION_BYTES) invalid('reflection JSON is too large');
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) invalid('reflection JSON must be an object');
    return parsed;
  } catch (error) {
    if (error?.code === 'ecosystem_triage_invalid') throw error;
    invalid(`reflection JSON cannot be parsed: ${safeText(error?.message, 120)}`);
  }
}

function integerOption(value, name, minimum = 1) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum) invalid(`${name} must be an integer >= ${minimum}`);
  return number;
}

function chatIdOption(value, name) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number === 0) invalid(`${name} must be a nonzero Telegram chat id`);
  return number;
}

function groupIdOption(value) {
  const number = chatIdOption(value, '--group-chat-id');
  if (number >= 0) invalid('--group-chat-id must be the negative Telegram group id');
  return number;
}

export async function runTriageBridgeCli(argv, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  try {
    const { values } = parseArgs({
      args: argv,
      strict: true,
      options: {
        reflection: { type: 'string' },
        'telegram-db': { type: 'string' },
        'owner-id': { type: 'string' },
        'bot-id': { type: 'string' },
        'group-chat-id': { type: 'string' },
        'chat-id': { type: 'string' },
        'thread-id': { type: 'string' },
        html: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean' },
      },
    });
    if (values.help) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    for (const [value, name] of [[values.reflection, '--reflection'], [values['telegram-db'], '--telegram-db'], [values['owner-id'], '--owner-id'], [values['bot-id'], '--bot-id']]) {
      if (!value) invalid(`${name} is required`);
    }
    const reflection = await loadReflection(resolve(values.reflection));
    const ownerId = integerOption(values['owner-id'], '--owner-id');
    const groupChatId = values['group-chat-id'] === undefined ? null : groupIdOption(values['group-chat-id']);
    const { openStore } = await import('../telegram-bridge/store.mjs');
    const store = openStore(resolve(values['telegram-db']), {
      botId: String(integerOption(values['bot-id'], '--bot-id')),
      ownerId,
      groupChatId,
    });
    try {
      const bridge = createEcosystemTriageBridge({
        ownerId,
        tokenStore: store,
        receiptStore: store,
        randomToken: io.randomToken,
      });
      const outcome = bridge.enqueueWeeklyReflection(store, reflection, {
        chatId: values['chat-id'] === undefined ? ownerId : chatIdOption(values['chat-id'], '--chat-id'),
        threadId: values['thread-id'] === undefined ? undefined : integerOption(values['thread-id'], '--thread-id'),
      });
      if (!outcome) return 0;
      if (values.html) await writeHtmlAtomic(resolve(values.html), outcome.card.reportHtml);
      if (values.json) stdout.write(`${JSON.stringify({ schema: 'df-ecosystem-triage-enqueue-receipt.v1', reflectionId: outcome.card.reflectionId, enqueued: outcome.enqueued, reportBytes: outcome.card.reportBytes }, null, 2)}\n`);
      return 0;
    } finally {
      store.close();
    }
  } catch (error) {
    stderr.write(`ecosystem-triage: ${safeText(error?.message, 500)}\n`);
    return 2;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  runTriageBridgeCli(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  });
}
