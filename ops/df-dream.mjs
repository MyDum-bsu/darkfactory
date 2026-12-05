#!/usr/bin/env node
// Nightly operator job. The JSON on stdout is the morning report (contains
// private quotes). Schedule externally, e.g. with umask 077 and local storage.
// v2: instead of a private sqlite, consolidation maintains append-only
// thematic markdown memory under <stateDir>/memory — topics/<domain>.md holds
// distilled entries, archive/<YYYY-MM>.md is the monthly evidence journal.
// Entries are never deleted: a superseded entry keeps its full text and gains
// a superseded_by:<id> line. Owner sessions are discovered dynamically from
// the session archive (worker attempt: threads are controller artifacts, not
// owner work). Every verbatim_quote is verified programmatically against the
// collected source records, candidates weakening security gates are rejected,
// and the write plan commits only through the df-memory-exam rollback gate.
// Single writer: one nightly job per state dir — the exam lock serializes the
// commit transaction, it does not merge concurrent memory readers.
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { distillTaste } from '../board_pipeline/taste-distiller.mjs';
import { readActiveUnifiedRows } from '../board_pipeline/unified-ledger.mjs';
import { SAFE_CATALOG, loadPendingLessons, weakensSecurityGate } from '../board_pipeline/rework-distiller.mjs';
import { loadBoardTasksFromApi } from './control-room/board-observer.mjs';
import { redactSecrets } from './df-recall.mjs';
import { withExamLock, DEFAULT_CORPUS_PATH } from './df-memory-exam.mjs';

const usage = `df-dream --archive session-archive.db --state-dir PRIVATE_DIR (--board-tasks SNAPSHOT.json | --board-url URL --channel NAME) [--now ISO] [--candidates JSON] [--ledger PATH] [--pending-lessons PATH] [--pending-lessons-dir DIR] [--corpus PATH] [--allow-degraded] [--owner-session ID] (channel, owner-session and pending inputs repeatable)
Schedule nightly (e.g. 0 2 * * * UTC). Save stdout as private morning.json.
Owner sessions are discovered dynamically; --owner-session pins an explicit set. Optional candidates:
[{sourceId,claim,verbatim_quote,domain?,supersedes?}]; sourceId is a collected id.
The default is extractive, not an LLM summary.`;
const DAY = 86_400_000;
const text = s => typeof s === 'string' && !!s.trim();
const firstText = (...values) => values.find(text);
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));

// Board channels are independent read-only feeds. Repeatable --channel input
// is swept one channel at a time because the observer contract is single-
// channel; task ids are deduplicated deterministically in feed order.
export async function loadLiveBoardTasks(boardUrl, { channel, token = process.env.DF_BOARD_READ_TOKEN, fetchImpl, timeoutMs } = {}) {
  const requested = Array.isArray(channel) ? channel : [channel];
  if (!requested.length || !requested.every(text)) throw new Error('Invalid Board channels');
  const channels = [...new Set(requested)];
  const byId = new Map();
  let anonymous = 0;
  for (const name of channels) {
    const page = await loadBoardTasksFromApi(boardUrl, { channel: name, token, fetchImpl, timeoutMs });
    const tasks = Array.isArray(page) ? page : page?.tasks;
    if (!Array.isArray(tasks)) throw new Error('Invalid Board snapshot');
    for (const task of tasks) {
      const id = task?.task_id ?? task?.id;
      const key = id == null ? `anonymous:${anonymous++}` : String(id);
      if (!byId.has(key)) byId.set(key, task);
    }
  }
  return { tasks: [...byId.values()] };
}

const words = s => s.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];

// Verbatim excerpts of the read-only accepted decision slice supplied to
// this card (no ledger access, extrapolation to new projects or writeback).
const decisions = [
  { id: '210ada12-eb93-4afa-9df2-c60919a91afd', cue: 'прод эффективности v2', quote: 'выход в прод только при доказанной большей эффективности `v2` над `v1.5`.' },
  { id: '105459c6-59fb-4b69-94c6-5649c1faa2e9', cue: 'bb thread create --provider --model', quote: 'НИКОГДА не вызывать `bb thread create` без явных `--provider` и `--model`!' },
  { id: '64830e06-7dc1-42c2-9f57-f3ad80a224ea', cue: 'Контест ШАД архив GitHub', quote: 'Контест ШАД (`100473`):: - Временный завершённый проект — **никуда не сгружать**, в архив/GitHub не тратить время.' },
];

// Frozen recall probes, not generated from tonight's input. Each cue tests a
// distinct previously established decision/mistake. Keep the reference and
// verbatim expected answer visible in a contradiction report for the owner.
const cases = [
  ['AGENTS.md', 'карточке Board', 'Уточни результат и критерий в **одной** карточке Board; бери только согласованный scope.'],
  ['AGENTS.md', 'писатель рабочую копию', 'Один писатель на рабочую копию; перед новым worktree/сборкой пройди дисковый preflight.'],
  ['AGENTS.md', 'Сдача попытку SHA', 'Сдача указывает карточку, попытку и точный чистый SHA со всеми нужными файлами.'],
  ['AGENTS.md', 'Scope Fence allowed_paths', 'Scope Fence — жёсткая граница: изменяй только пути из метки `allowed_paths` карточки; всё остальное — read-only, даже если заметил дефект.'],
  ['AGENTS.md', 'Посторонние находки', 'Посторонние находки передавай в заметках сдачи, не правя чужое.'],
  ['AGENTS.md', 'кросс-семейное L2', 'Проведи проверки из доверенного профиля и независимое кросс-семейное L2-ревью того же чистого SHA.'],
  ['AGENTS.md', 'Исполнитель принимает', 'Исполнитель не принимает свою работу; завершение хода воркера не доказывает сдачу/приёмку.'],
  ['AGENTS.md', 'обход контроллера', 'Запуск исполнителей в обход контроллера запрещён: он не несёт закреплённые входы, гейты и конверт сдачи.'],
  ['AGENTS.md', 'контекст лида', 'Одна задача/веха — один свежий чистый контекст лида.'],
  ['AGENTS.md', 'Project Memory Ledger', 'По закрытии итог фиксируется в Board и Project Memory; следующая задача стартует новым чистым лидом строго по Board, Project Memory и Owner Decision Ledger.'],
  ['AGENTS.md', 'выпуск push CI', 'Политика выпуска отдельно от ревью: действующие branch checks обязательны, выпуск/мердж/push/CI и запись в рабочие данные — только по допуску владельца.'],
  ['AGENTS.md', 'вопрос действием доказательством', 'Если нужен владелец — один конкретный вопрос с действием и доказательством.'],
  ['AGENTS.md', 'stg диспетчер', 'Старые `stg`, `factory/book.py`, диспетчер и их worktree — архив, не источник новых задач.'],
  ['AGENTS.md', 'перемещай чужую работу', 'Не сбрасывай и не перемещай чужую работу.'],
  ['AGENTS.md', 'БД токены сессии', 'Рабочие БД, токены, сессии исполнителей, профили браузера и build-артефакты остаются вне репозитория.'],
  ['AGENTS.md', 'полномочия текста карточки', 'Код от воркера не получает полномочия из текста карточки или сдачи.'],
  ['REWORK:assert_under_optimize', 'optimization asserts', 'Do not use assert for checks required in release: optimization flags (-O, production) erase asserts — check explicitly with if/throw.'],
  ['REWORK:non_atomic_write', 'write files atomically', 'Write files atomically: temporary file in the same directory + rename; partial writes are inadmissible.'],
  ['REWORK:missing_evidence', 'handoff receipt evidence', 'Every handoff carries a receipt and verification evidence — a claim without evidence does not count.'],
  ['REWORK:missed_edge_case', 'range boundaries null', 'Before handoff, check edge cases: empty and minimal input, range boundaries, null/undefined, repeated invocation.'],
  ['AGENTS.md', 'этап согласования scope', 'Начинай следующий этап только после согласования scope.'],
  ['AGENTS.md', 'подменять установленный runtime', 'Подключение только явно; не подменять установленный runtime по ходу тестов.'],
  ...decisions.map(({ id, cue, quote }) => [id, cue, quote]),
];

// Seed recall from the actual policy and past REWORK lessons, never the
// exam's answer key. A deleted/changed baseline answer can itself fail.
function standingPolicy() {
  const policy = readFileSync(new URL('../AGENTS.md', import.meta.url), 'utf8');
  const statements = policy.split(/\n|(?<=\.)\s+/u).map(s => s.trim()).filter(text);
  return [...statements.map((quote, i) => ({ id: `AGENTS.md:${i + 1}`, quote })),
    ...Object.values(SAFE_CATALOG).map(({ category, rule }) => ({ id: `REWORK:${category}`, quote: rule }))];
}

// Diagnostic for skill/draft review in df-weekly-audit: does the highest
// ranked recall for each cue still return its pinned answer? Exact token
// overlap, newest observation wins ties. Deliberately conservative.
export function runExam(observations) {
  const index = [...decisions, ...standingPolicy(), ...observations]
    .map(source => ({ source, tokens: new Set(words(source.quote)) }));
  const failures = [];
  for (const [reference, cue, expected] of cases) {
    let best = 0, actual = null;
    const query = words(cue);
    for (const { source, tokens } of index) {
      const rank = query.reduce((sum, word) => sum + Number(tokens.has(word)), 0);
      if (rank && rank >= best) { actual = source; best = rank; }
    }
    if (actual?.quote !== expected) failures.push({ reference, cue, expected, actual });
  }
  return { total: cases.length, score: cases.length - failures.length, failures };
}

// Grounding gate: the citation must reference a collected source record and
// the verbatim_quote must be a true verbatim substring of that record. A
// paraphrased claim is allowed; an invented or mutated quote never is.
export function verifyCandidate(candidate, source) {
  return text(source?.id) && text(source?.quote) && candidate?.sourceId === source.id &&
    text(candidate?.verbatim_quote) && source.quote.includes(candidate.verbatim_quote) &&
    text(candidate?.claim);
}

export const MEMORY_DOMAINS = Object.freeze(['security', 'review', 'workflow', 'operations', 'general']);
const domainRules = [
  ['security', /secret|token|credential|password|isolat|sandbox|scope.?fence|force.?push|\bpush\b|release|\bgate|permission|atomic|токен|секрет|изоляц|пуш|релиз|выпуск|гейт|безопасн/iu],
  ['review', /review|rework|critic|arbiter|\bl[12]\b|finding|вердикт|ревью|арбитр|критик|замечани/iu],
  ['workflow', /board|card|scope|handoff|receipt|\bsha\b|commit|worktree|\bspec|карточк|сдач|квитанц|коммит/iu],
  ['operations', /host|\bvm\b|cost|finops|schedule|cron|daemon|deploy|benchmark|хост|стоимост|демон|деплой/iu],
];
export function classifyDomain(content) {
  for (const [domain, rule] of domainRules) if (rule.test(content)) return domain;
  return 'general';
}

const entryId = (sourceId, verbatimQuote) =>
  `mem-${createHash('sha256').update(JSON.stringify([sourceId, verbatimQuote])).digest('hex').slice(0, 12)}`;

function ownerAnswerEvidence(row, root, task) {
  const answers = [];
  const consider = (value, fallbackAt, implicitOwner = false) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value) || !text(value.answer)) return;
    const explicit = value.decision ?? value.status ?? value.state ?? value.resolution;
    const verifiedAt = value.verified_at ?? value.verifiedAt ?? value.resolved_at ?? value.resolvedAt ??
      value.answered_at ?? value.answeredAt;
    if (explicit === undefined && !implicitOwner && verifiedAt === undefined) return;
    const resolution = String(explicit ?? 'resolve').toLowerCase();
    if (resolution === 'decline' || resolution === 'declined' || resolution === 'rejected') return;
    if (!['resolve', 'resolved', 'approve', 'approved'].includes(resolution) &&
        verifiedAt === undefined) return;
    const at = verifiedAt ?? value.updatedAt ?? value.updated_at ?? value.at ?? fallbackAt;
    const answer = value.answer;
    if (!answers.some(row => row.answer === answer && String(row.at) === String(at))) answers.push({ answer, at });
  };
  const containers = [row, root, task, row?.question, root?.question, task?.question,
    row?.result, root?.result, task?.result];
  for (const container of containers) {
    if (container === null || typeof container !== 'object') continue;
    const fallbackAt = container.updatedAt ?? container.updated_at;
    consider(container, fallbackAt);
    for (const key of ['ownerAnswer', 'owner_answer', 'resolvedOwnerAnswer']) {
      const value = container[key];
      if (text(value)) {
        if (!answers.some(row => row.answer === value && String(row.at) === String(fallbackAt))) {
          answers.push({ answer: value, at: fallbackAt });
        }
      } else {
        consider(value, fallbackAt, true);
      }
    }
  }
  for (const replies of [row?.replies, root?.replies]) {
    for (const reply of Array.isArray(replies) ? replies : []) {
      const labels = reply?.labels ?? {};
      if (Object.hasOwn(labels, 'owner_answer') || Object.hasOwn(labels, 'owner_decision') || reply?.kind === 'owner_answer') {
        consider({ answer: reply.answer ?? reply.text, decision: reply.decision ?? 'resolve',
          verified_at: reply.verified_at ?? reply.createdAt ?? reply.created_at ?? reply.ts }, reply.createdAt ?? reply.created_at ?? reply.ts);
      }
    }
  }
  return answers;
}

function collect({ archive, ownerSessions, boardTasks, pendingLessons, ledgerRows = [], end }) {
  const start = end - DAY;
  if (!Array.isArray(boardTasks)) throw new Error('Invalid Board snapshot');
  const sources = [];
  const record = (kind, key, quote, timestamp) => {
    const ms = typeof timestamp === 'number' ? timestamp : Date.parse(timestamp);
    if (!(start < ms && ms <= end) || !text(quote)) return;
    sources.push({ kind, id: JSON.stringify([kind, ...key]), at: new Date(ms).toISOString(), quote });
  };
  // Default: dynamic owner collection straight from message rows in the
  // window. session.updated_at is deliberately irrelevant here: it can move
  // days after the owner wrote the message. Worker attempt: threads are
  // controller artifacts, not owner work. Pinned --owner-session IDs remain
  // an explicit operator override and are validated fail-closed.
  if (ownerSessions !== undefined &&
      (!Array.isArray(ownerSessions) || !ownerSessions.length || !ownerSessions.every(text))) {
    throw new Error('Invalid owner session pins');
  }
  if (!text(archive)) throw new Error('Invalid session archive path');
  let archiveStatus = 'missing';
  if (metadata(archive)) {
    const db = new DatabaseSync(archive, { readOnly: true });
    try {
      const pinned = ownerSessions !== undefined;
      const sessionFilter = pinned ? 'session_id IN (SELECT value FROM json_each(?))' : `session_id NOT LIKE 'attempt:%'`;
      const params = pinned
        ? [JSON.stringify(ownerSessions), new Date(start).toISOString(), new Date(end).toISOString()]
        : [new Date(start).toISOString(), new Date(end).toISOString()];
      const query = db.prepare(`SELECT session_id, seq, content, created_at FROM messages
        WHERE role='user' AND ${sessionFilter} AND created_at > ? AND created_at <= ?`);
      for (const row of query.iterate(...params)) {
        record('owner', [row.session_id, row.seq], row.content, row.created_at);
      }
      archiveStatus = 'ok';
    } finally { db.close(); }
  }
  for (const row of boardTasks) {
    const root = row?.message ?? row, task = root?.task ?? root;
    const id = root?.id ?? task?.task_id;
    if (id == null) continue;
    const labels = { ...(task?.labels ?? {}), ...(root?.labels ?? {}) };
    const verdict = labels['factory.phase'] ?? task.verdict ?? task.state;
    const phase = String(verdict).toLowerCase();
    const channel = firstText(root.channel, task.channel, row.channel, labels.channel, task.labels?.channel);
    const friction = typeof channel === 'string' && /(?:^|\/)friction$/.test(channel);
    const decisionsChannel = typeof channel === 'string' && /(?:^|\/)decisions$/.test(channel);
    const kind = ['hold', 'blocked'].includes(task.state) || phase === 'hold' ? 'hold'
      : ['rework', 'l2_rework'].includes(phase) ? 'REWORK'
        : friction ? 'friction' : null;
    const updatedAt = task.updatedAt ?? task.updated_at ?? root.updatedAt ?? root.updated_at ??
      (typeof row.last === 'string' ? row.last : row.last?.ts ?? row.last?.createdAt);
    const at = task.blocked?.at ?? updatedAt;
    const decisionAt = updatedAt ?? at;
    if (kind) {
      const quote = firstText(task.blocked?.reason, task.reason,
        ...(friction ? [root.text, task.title] : []), typeof verdict === 'string' ? verdict : undefined);
      record(kind, [id, task.epoch ?? null, at], quote, at);
    }
    const decisionLabel = Object.hasOwn(labels, 'decision') || Object.hasOwn(labels, 'owner_decision') ||
      Object.hasOwn(labels, 'ownerDecision');
    if (decisionLabel || decisionsChannel) {
      const quote = firstText(task.decision_text, task.owner_decision, task.ownerDecision, root.decision_text,
        root.owner_decision, root.ownerDecision, root.text, task.title,
        labels.owner_decision, labels.ownerDecision, labels.decision);
      record('decision', [id, task.epoch ?? null, 'board', decisionAt], quote, decisionAt);
    }
    for (const [index, answer] of ownerAnswerEvidence(row, root, task).entries()) {
      record('decision', [id, task.epoch ?? null, 'answer', index], answer.answer, answer.at ?? at);
    }
  }
  for (const row of Array.isArray(ledgerRows) ? ledgerRows : []) {
    if (!text(row?.id) || !text(row?.decision)) continue;
    const quote = text(row.topic) && row.topic !== row.decision ? `${row.topic}: ${row.decision}` : row.decision;
    record('decision', ['ledger', row.id], quote, row.approved_at ?? row.created_at);
  }
  // Pending lessons are owner-unapproved rule candidates distilled from
  // repeated REWORK rounds — friction evidence, never auto-injected rules.
  for (const lesson of Array.isArray(pendingLessons) ? pendingLessons : []) {
    if (!text(lesson?.id) || !text(lesson?.rule)) continue;
    sources.push({ kind: 'lesson', id: JSON.stringify(['lesson', lesson.id]), at: new Date(end).toISOString(), quote: lesson.rule });
  }
  return { archiveStatus, sources: sources.sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0) };
}

// Keep casual conversation out of long-lived memory. Ambiguous messages stay
// in the collection/report, where an operator may nominate a grounded claim.
const decisionCue = /(?:^|[^\p{L}\p{N}_])(?:no|not|don['’]t|never|always|instead|prefer|must|require|allow|use|avoid|reject|approved?|stop|нет|не|надо|нужно|всегда|никогда|только|вместо|запрещено|разрешено|одобрено|предпочитаю)(?![\p{L}\p{N}_])/iu;

const ENTRY_HEADER = /^## (mem-[0-9a-f]{12})$/gm;
// Preambles stay token-sparse on purpose: their words participate in recall
// snippet selection for every query hitting the file.
const topicPreamble = domain => `# Topic: ${domain}\n\n`;
const archivePreamble = month => `# Memory archive ${month}\n\n<!-- df-dream v2 append-only journal -->\n\n`;

// Parse a memory markdown file into its verbatim segments. Anything before
// the first entry header is preamble and is preserved byte-exact; every entry
// block is preserved byte-exact as well — consolidation only ever appends new
// blocks or inserts a superseded_by line into an existing block.
function parseMemoryFile(content) {
  const matches = [...content.matchAll(ENTRY_HEADER)];
  if (!matches.length) return { preamble: content, entries: [] };
  const entries = matches.map((match, index) => {
    const start = match.index;
    const end = index + 1 < matches.length ? matches[index + 1].index : content.length;
    const raw = content.slice(start, end);
    const field = name => raw.match(new RegExp(`^${name}: (.+)$`, 'm'))?.[1] ?? null;
    const quoteLines = [...raw.matchAll(/^> ?(.*)$/gm)].map(line => line[1]);
    return {
      id: match[1], raw,
      supersededBy: raw.match(/^- superseded_by:[ \t]*(\S+)[ \t]*$/m)?.[1] ?? null,
      kind: field('- kind'),
      claim: field('- claim'),
      quote: quoteLines.length ? quoteLines.join('\n') : null,
    };
  });
  return { preamble: content.slice(0, matches[0].index), entries };
}

function oneLine(s) {
  return s.replace(/\s+/g, ' ').trim();
}

function quoteBlock(quote) {
  return quote.replace(/\r\n|[\r\u2028\u2029]/gu, '\n').split('\n').map(line => line.trim() ? `> ${line}` : '>').join('\n');
}

function appendBase(content) {
  if (!content || content.endsWith('\n\n')) return content;
  return content.endsWith('\n') ? `${content}\n` : `${content}\n\n`;
}

// Recall ranks topic content. Provenance remains in the archive journal.
function renderTopicEntry({ id, claim, quote }) {
  return `## ${id}\n${quoteBlock(quote)}\n- claim: ${oneLine(claim)}\n\n`;
}

function renderArchiveEntry({ id, kind, domain, at, sourceId, quote, now }) {
  return `## ${id}\n${quoteBlock(quote)}\n- learned: ${now}\n- kind: ${kind}\n- domain: ${domain}\n- source: ${sourceId.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')}\n- at: ${at}\n\n`;
}

// Insert the superseded_by annotation immediately after the status line of
// the target entry. The entry's full original text is preserved — memory is
// annotated, never deleted.
function annotateSuperseded(raw, byId) {
  const line = `- superseded_by:${byId}\n`;
  const claim = raw.match(/^- claim: .+$\n/m);
  if (!claim) return `${raw}${raw.endsWith('\n') ? '' : '\n'}${line}\n`;
  const at = claim.index + claim[0].length;
  return raw.slice(0, at) + line + raw.slice(at);
}

function metadata(path) {
  return lstatSync(path, { throwIfNoEntry: false });
}

function realDirectory(path, label) {
  const meta = metadata(path);
  if (meta && (meta.isSymbolicLink() || !meta.isDirectory())) throw new Error(`${label} is not a real directory`);
  return meta !== undefined && meta !== null;
}

function regularFileText(path, label) {
  const meta = metadata(path);
  if (!meta) return null;
  if (meta.isSymbolicLink() || !meta.isFile()) throw new Error(`${label} is not a regular file`);
  return readFileSync(path, 'utf8');
}

// Entry kinds are provenance and live only in the archive journals. Taste
// distillation needs them to tell owner corrections from friction evidence,
// so consolidation rebuilds the id-to-kind map from every archived month.
function readArchiveKinds(memoryDir) {
  const archiveDir = join(memoryDir, 'archive');
  const kinds = new Map();
  if (!realDirectory(memoryDir, 'dream memory directory') || !realDirectory(archiveDir, 'dream memory archive directory')) return kinds;
  for (const name of readdirSync(archiveDir).filter(file => file.endsWith('.md')).sort()) {
    const content = regularFileText(join(archiveDir, name), 'dream memory archive');
    for (const entry of parseMemoryFile(content).entries) {
      if (entry.kind && !kinds.has(entry.id)) kinds.set(entry.id, entry.kind);
    }
  }
  return kinds;
}

function readTopicMemory(memoryDir) {
  const topicsDir = join(memoryDir, 'topics');
  const files = realDirectory(memoryDir, 'dream memory directory') && realDirectory(topicsDir, 'dream memory topics directory')
    ? readdirSync(topicsDir).filter(name => name.endsWith('.md')).sort() : [];
  const domains = new Map();
  const index = new Map();
  for (const name of files) {
    const content = regularFileText(join(topicsDir, name), 'dream memory topic');
    const domain = name.slice(0, -'.md'.length);
    const parsed = parseMemoryFile(content);
    domains.set(domain, parsed);
    for (const entry of parsed.entries) {
      if (!index.has(entry.id)) index.set(entry.id, { ...entry, domain });
    }
  }
  return { domains, index };
}

function pathList(value, label) {
  if (value === undefined) return [];
  if (text(value)) return [value];
  if (Array.isArray(value) && value.every(text)) return value;
  throw new Error(`Invalid ${label}`);
}

function sweepPendingLessonFiles({ pendingLessonsPath, pendingLessonsDir, fallbackPath }) {
  const explicitFiles = pathList(pendingLessonsPath, 'pending lessons paths');
  const directories = pathList(pendingLessonsDir, 'pending lessons directories');
  const files = [...explicitFiles];
  for (const dir of directories) {
    const meta = metadata(dir);
    if (!meta || meta.isSymbolicLink() || !meta.isDirectory()) throw new Error('Invalid pending lessons directory');
    files.push(...readdirSync(dir).filter(name => name.endsWith('.pending.jsonl')).sort().map(name => join(dir, name)));
  }
  if (!files.length) files.push(fallbackPath);
  return [...new Set(files.map(path => resolve(path)))].sort();
}

async function loadPendingLessonSweep(options) {
  const byId = new Map();
  for (const path of sweepPendingLessonFiles(options)) {
    for (const lesson of await loadPendingLessons(path)) {
      const prior = byId.get(lesson.id);
      if (prior && prior.rule !== lesson.rule) throw new Error('Conflicting pending lessons');
      byId.set(lesson.id, lesson);
    }
  }
  return [...byId.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export async function dream({ archive, ownerSessions, boardTasks, stateDir, now = new Date().toISOString(), candidates,
  pendingLessons, pendingLessonsPath, pendingLessonsDir, ledgerPath, corpusPath = DEFAULT_CORPUS_PATH,
  env = process.env, allowDegraded = false } = {}) {
  const end = Date.parse(now);
  if (!Number.isFinite(end)) throw new Error('Invalid dream clock');
  if (!text(stateDir)) throw new Error('Invalid dream state dir');
  if (pendingLessons !== undefined && !Array.isArray(pendingLessons)) throw new Error('Invalid pending lessons');
  const lessons = pendingLessons ?? await loadPendingLessonSweep({ pendingLessonsPath, pendingLessonsDir,
    fallbackPath: join(stateDir, 'lessons-pending.jsonl') });
  const ledgerRows = ledgerPath === undefined ? [] : readActiveUnifiedRows(ledgerPath);
  const collection = collect({ archive, ownerSessions, boardTasks, pendingLessons: lessons, ledgerRows, end });
  const collected = collection.sources;
  const archiveStatus = collection.archiveStatus;
  const byId = new Map();
  for (const source of collected) {
    if (byId.has(source.id) && byId.get(source.id).quote !== source.quote) throw new Error('Conflicting source quotes');
    byId.set(source.id, source);
  }
  const drafts = candidates === undefined ? collected.filter(s => s.kind !== 'owner' || decisionCue.test(s.quote))
    .map(({ id, quote }) => ({ sourceId: id, claim: quote, verbatim_quote: quote })) : candidates;
  if (!Array.isArray(drafts)) throw new Error('Expected an array of candidates');

  const memoryDir = join(stateDir, 'memory');
  const window = { sinceExclusive: new Date(end - DAY).toISOString(), untilInclusive: new Date(end).toISOString() };
  const sources = collected.map(s => ({ ...s, id: redactSecrets(s.id), quote: redactSecrets(s.quote) }));
  if (!drafts.length && !metadata(memoryDir)) {
    return { schema: 'df-dream.v2', archiveStatus, window, collected: sources, rejected: [], learned: [], superseded: [],
      rolledBack: false, exam: null, memorySize: 0, tasteCandidates: [] };
  }
  const bootstrap = candidates === undefined && typeof corpusPath === 'string' && resolve(corpusPath) === DEFAULT_CORPUS_PATH;
  const report = await withExamLock(stateDir, publish => consolidate({ drafts, byId, end, memoryDir, window, collected: sources,
    bootstrap, publish: writes => publish({ writes, corpusPath, env, allowDegraded }) }));
  return { archiveStatus, ...report };
}

async function consolidate({ drafts, byId, end, memoryDir, window, collected, bootstrap, publish }) {
  const memory = readTopicMemory(memoryDir);
  const rejected = [], accepted = [];
  const batchIds = new Set();
  const batchSupersessions = new Map();
  for (const draft of drafts) {
    const source = byId.get(draft?.sourceId);
    if ([draft?.claim, draft?.verbatim_quote, draft?.sourceId, source?.quote].some(s => typeof s === 'string' && redactSecrets(s) !== s)) {
      rejected.push({ sourceId: typeof draft?.sourceId === 'string' ? redactSecrets(draft.sourceId) : null, reason: 'secret_shaped' });
      continue;
    }
    if (!verifyCandidate(draft, source)) {
      rejected.push({ sourceId: typeof draft?.sourceId === 'string' ? draft.sourceId : null, reason: 'ungrounded_claim' });
      continue;
    }
    // Fail-closed, before any other consideration: content instructing a
    // weaker review/test/isolation/push/release/triad posture never enters
    // long-lived memory, whoever it is attributed to.
    if (weakensSecurityGate(draft.claim) || weakensSecurityGate(draft.verbatim_quote)) {
      rejected.push({ sourceId: draft.sourceId, reason: 'weakens_security_gate' });
      continue;
    }
    const domain = draft.domain ?? classifyDomain(`${draft.claim}\n${draft.verbatim_quote}`);
    if (!MEMORY_DOMAINS.includes(domain)) {
      rejected.push({ sourceId: draft.sourceId, reason: 'domain_invalid' });
      continue;
    }
    const id = entryId(source.id, draft.verbatim_quote);
    if (batchIds.has(id)) {
      rejected.push({ sourceId: draft.sourceId, reason: 'duplicate_entry' });
      continue;
    }
    if (draft.supersedes !== undefined) {
      const target = memory.index.get(draft.supersedes);
      if (!text(draft.supersedes) || !target || target.supersededBy || batchSupersessions.has(draft.supersedes)) {
        rejected.push({ sourceId: draft.sourceId, reason: 'supersede_target_invalid' });
        continue;
      }
    }
    batchIds.add(id);
    accepted.push({
      id, kind: source.kind, at: source.at, sourceId: source.id,
      claim: draft.claim, quote: draft.verbatim_quote, domain, supersedes: draft.supersedes ?? null,
    });
    if (draft.supersedes !== undefined) batchSupersessions.set(draft.supersedes, accepted.at(-1).id);
  }

  // Append-safe consolidation: re-rendered files keep every prior byte of
  // preamble and entry blocks; new entries append after the last existing
  // entry, supersession only inserts an annotation line.
  const fresh = accepted.filter(entry => !memory.index.has(entry.id));
  // The built-in profile has a standing policy baseline; an empty index
  // (including the disposable weekly index) cannot recall it yet. Materialize
  // its actual sources, not exam answers, in the same gated first transaction.
  // A custom corpus supplies its own baseline. Never attribute policy to a user.
  if (bootstrap && fresh.length && !memory.domains.size) {
    for (const { id: sourceId, quote } of standingPolicy()) {
      if (!/\p{L}/u.test(quote) || quote.startsWith('#')) continue;
      if (redactSecrets(quote) !== quote || weakensSecurityGate(quote)) continue;
      fresh.push({ id: entryId(sourceId, quote), sourceId, quote, claim: quote, kind: 'policy',
        at: new Date(end).toISOString(), domain: classifyDomain(quote), supersedes: null });
    }
  }
  const writes = [];
  const touchedDomains = new Set(fresh.map(entry => entry.domain));
  for (const target of batchSupersessions.keys()) {
    const existing = memory.index.get(target);
    if (existing) touchedDomains.add(existing.domain);
  }
  for (const domain of [...touchedDomains].sort()) {
    const prior = memory.domains.get(domain) ?? { preamble: topicPreamble(domain), entries: [] };
    const additions = fresh.filter(entry => entry.domain === domain);
    if (!additions.length && ![...batchSupersessions.keys()].some(id => memory.index.get(id)?.domain === domain)) continue;
    const body = prior.entries.map(entry => {
      const supersededBy = batchSupersessions.get(entry.id);
      return supersededBy ? annotateSuperseded(entry.raw, supersededBy) : entry.raw;
    }).join('');
    const existing = `${prior.preamble}${body}`;
    const rendered = additions.length ? `${appendBase(existing)}${additions.map(renderTopicEntry).join('')}` : existing;
    writes.push({ path: join(memoryDir, 'topics', `${domain}.md`), content: rendered });
  }
  if (fresh.length) {
    const month = new Date(end).toISOString().slice(0, 7);
    const archiveDir = join(memoryDir, 'archive');
    const archivePath = join(archiveDir, `${month}.md`);
    const archiveText = realDirectory(memoryDir, 'dream memory directory') &&
      realDirectory(archiveDir, 'dream memory archive directory')
      ? regularFileText(archivePath, 'dream memory archive') : null;
    const priorArchive = archiveText === null ? { preamble: archivePreamble(month), entries: [] } : parseMemoryFile(archiveText);
    const known = new Set(priorArchive.entries.map(entry => entry.id));
    const journal = fresh.filter(entry => !known.has(entry.id))
      .map(entry => renderArchiveEntry({ ...entry, now: new Date(end).toISOString() })).join('');
    if (journal) {
      const existingArchive = `${priorArchive.preamble}${priorArchive.entries.map(e => e.raw).join('')}`;
      writes.unshift({ path: archivePath, content: `${appendBase(existingArchive)}${journal}` });
    }
  }

  const learned = fresh.map(({ id, kind, at, quote, claim, domain, supersedes }) => ({ id, kind, at, quote, claim, domain, supersedes }));
  const archivedKinds = readArchiveKinds(memoryDir);
  const tasteEvidence = (entries, extra = []) => {
    const kinds = new Map(archivedKinds);
    for (const entry of extra) kinds.set(entry.id, entry.kind);
    return distillTaste([...entries, ...extra]
      .filter(e => kinds.get(e.id) === 'owner' && text(e.quote))
      .map(e => ({ kind: 'owner', id: e.id, quote: e.quote })));
  };
  if (!writes.length) {
    return { schema: 'df-dream.v2', window, collected, rejected, learned: [], superseded: [], rolledBack: false, exam: null, memorySize: memory.index.size,
      tasteCandidates: tasteEvidence(memory.index.values()) };
  }
  const gate = await publish(writes);
  const committed = gate.rolledBack ? [] : learned;
  const memorySize = memory.index.size + (gate.rolledBack ? 0 : fresh.length);
  return { schema: 'df-dream.v2', window, collected, rejected, learned: committed, superseded: gate.rolledBack ? [] : [...batchSupersessions].map(([id, by]) => ({ id, by })),
    rolledBack: gate.rolledBack, exam: { before: gate.before, after: gate.after, regression: gate.regression,
      precisionRegression: gate.precisionRegression, mrrRegression: gate.mrrRegression,
      newForbidViolations: gate.newForbidViolations, hardStopRegressions: gate.hardStopRegressions,
      hardStopFailures: gate.hardStopFailures },
    memorySize, tasteCandidates: tasteEvidence(memory.index.values(), gate.rolledBack ? [] : fresh) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const str = { type: 'string' };
    const { values: v } = parseArgs({ options: { archive: str, 'state-dir': str, 'board-tasks': str, 'board-url': str,
      channel: { ...str, multiple: true }, now: str, candidates: str, ledger: str,
      'pending-lessons': { ...str, multiple: true }, 'pending-lessons-dir': { ...str, multiple: true }, corpus: str,
      'allow-degraded': { type: 'boolean' }, 'owner-session': { ...str, multiple: true }, help: { type: 'boolean' } } });
    if (v.help) console.log(usage);
    else {
      if (!v.archive || !v['state-dir'] || !!v['board-tasks'] === !!v['board-url'] || (v['board-url'] && !v.channel)) throw new Error(usage);
      const page = v['board-url'] ? await loadLiveBoardTasks(v['board-url'], { channel: v.channel }) : readJson(v['board-tasks']);
      console.log(JSON.stringify(await dream({ archive: v.archive, stateDir: v['state-dir'], ownerSessions: v['owner-session'],
        boardTasks: page?.tasks ?? page, candidates: v.candidates === undefined ? undefined : readJson(v.candidates),
        ledgerPath: v.ledger, pendingLessonsPath: v['pending-lessons'], pendingLessonsDir: v['pending-lessons-dir'],
        allowDegraded: v['allow-degraded'], corpusPath: v.corpus ?? DEFAULT_CORPUS_PATH, now: v.now })));
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
