#!/usr/bin/env python3
"""gitmark — zero-dep индекс памяти и артефактов Darkfactory.

Порт движка ontoship skills/kb-search/gitmark.py (MIT) под нужды фабрики:
SQLite FTS5 BM25 (unicode61) + trigram + 4-gram fuzzy, слитые через RRF —
работает по RU и EN корпусам Project Memory / Owner Decision Ledger / docs
без единого LLM-токена. Линтер Markdown: битые относительные ссылки,
отсутствующий H1, пустые файлы, дубли заголовков; храповик --baseline REF
через `git archive` (старый долг не ломает сборку, новые нарушения → 1,
ошибка git → 2). Сканер секретов: утечки ключей → 1.

Индекс лежит в <root>/.gitmark/index.db — приватный операторский каталог,
никогда внутри worktree воркера. GITMARK_NO_GIT=1 отключает git-функции
для не-git каталогов.
Только Python 3 stdlib (sqlite3 FTS5, re, json, hashlib, pathlib, subprocess,
argparse, tarfile, tempfile, collections).
"""

import argparse
import collections
import datetime
import errno
import html
import io
import json
import os
import re
import secrets
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

CHUNK_MAX = 1200          # макс. символов на чанк .md
SKIP_DIRS = {'.git', '.gitmark', 'node_modules', '.next', 'dist', 'build',
             '__pycache__', '.cache', '.turbo', 'coverage', '.venv', 'target'}
INDEXABLE = {'.md', '.jsonl'}
RRF_K = 60

SECRET_PATTERNS = [
    ('private_key', re.compile(r'-----BEGIN [A-Z ]*PRIVATE KEY-----')),
    ('ghp', re.compile(r'ghp_[A-Za-z0-9]{20,}')),
    ('github_pat', re.compile(r'github_pat_[A-Za-z0-9_]{20,}')),
    ('sk_key', re.compile(r'\bsk-[A-Za-z0-9_-]{16,}')),
    ('aws_akia', re.compile(r'\bAKIA[0-9A-Z]{16}\b')),
    ('board_token', re.compile(r'BOARD_TOKEN\s*=\s*\S+')),
]

HEADING = re.compile(r'^(#{1,6})\s+(.+?)\s*#*\s*$', re.MULTILINE)
MD_LINK = re.compile(r'\[[^\]]*\]\(([^)\s]+)\)')

SCHEMA = """
CREATE TABLE IF NOT EXISTS chunks(
  id INTEGER PRIMARY KEY, path TEXT NOT NULL, line INTEGER NOT NULL, text TEXT NOT NULL);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  text, content='chunks', content_rowid='id', tokenize='unicode61');
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_trigram USING fts5(
  text, content='chunks', content_rowid='id', tokenize='trigram');
CREATE TABLE IF NOT EXISTS chunks_grams(chunk_id INTEGER NOT NULL, gram TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS grams_idx ON chunks_grams(gram);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
"""


def _escapes_root(path: Path, root: Path) -> bool:
    """Симлинк, указывающий за пределы root, — файл не читаем."""
    try:
        path.resolve().relative_to(root)
        return False
    except (OSError, ValueError):
        return True


def iter_files(root: Path):
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for name in sorted(filenames):
            path = Path(dirpath) / name
            if path.is_symlink() and _escapes_root(path, root):
                continue
            if path.suffix.lower() in INDEXABLE:
                yield path


def chunk_md(path: Path, rel: str):
    """Чанки .md: граница — заголовок или CHUNK_MAX символов."""
    try:
        lines = path.read_text(encoding='utf-8', errors='replace').split('\n')
    except OSError:
        return
    buf, start = [], 1
    for i, line in enumerate(lines, 1):
        is_head = bool(HEADING.match(line))
        if (is_head and buf) or sum(len(x) for x in buf) >= CHUNK_MAX:
            text = '\n'.join(buf).strip()
            if text:
                yield rel, start, text
            buf, start = [], i
        buf.append(line)
    text = '\n'.join(buf).strip()
    if text:
        yield rel, start, text


def chunk_jsonl(path: Path, rel: str):
    try:
        lines = path.read_text(encoding='utf-8', errors='replace').split('\n')
    except OSError:
        return
    for i, line in enumerate(lines, 1):
        line = line.strip()
        if line:
            yield rel, i, line[:CHUNK_MAX * 4]


def grams4(text: str):
    t = re.sub(r'\s+', ' ', text.lower())
    return {t[i:i + 4] for i in range(len(t) - 3)}


def db_path(root: Path, override):
    if override:
        return Path(override)
    return root / '.gitmark' / 'index.db'


def cmd_index(root: Path, db: Path):
    """Индекс строится во временном sibling-файле и атомарно подменяет live db.

    DROP TABLE на живой index.db ломал параллельных читателей (search/lint) на
    время перестройки. Теперь перестройка идёт в index.db.tmp.<pid> рядом с db
    (та же ФС — os.replace атомарен), WAL + busy_timeout не дают блокировкам
    читателей оборвать запись, а финальный os.replace подменяет файл мгновенно:
    открытые соединения дочитывают старый inode, новые видят новый индекс.
    """
    db.parent.mkdir(parents=True, exist_ok=True)
    tmp = db.parent / f'{db.name}.tmp.{os.getpid()}'
    for stale in (tmp, Path(f'{tmp}-wal'), Path(f'{tmp}-shm')):
        try:
            stale.unlink()
        except FileNotFoundError:
            pass
    try:
        con = sqlite3.connect(tmp)
        try:
            con.execute('PRAGMA journal_mode=WAL')
            con.execute('PRAGMA busy_timeout=5000')
            con.executescript(SCHEMA)
            count = 0
            for path in iter_files(root):
                rel = str(path.relative_to(root))
                chunks = chunk_jsonl(path, rel) if path.suffix == '.jsonl' else chunk_md(path, rel)
                for rel_path, line, text in chunks:
                    cur = con.execute('INSERT INTO chunks(path,line,text) VALUES(?,?,?)',
                                      (rel_path, line, text))
                    cid = cur.lastrowid
                    con.execute('INSERT INTO chunks_fts(rowid,text) VALUES(?,?)', (cid, text))
                    con.execute('INSERT INTO chunks_trigram(rowid,text) VALUES(?,?)', (cid, text))
                    con.executemany('INSERT INTO chunks_grams(chunk_id,gram) VALUES(?,?)',
                                    [(cid, g) for g in grams4(text)])
                    count += 1
            con.execute('INSERT INTO meta VALUES(?,?)', ('indexed_files',
                        str(sum(1 for _ in iter_files(root)))))
            con.commit()
        finally:
            con.close()
        os.replace(tmp, db)
        return count
    finally:
        for leftover in (tmp, Path(f'{tmp}-wal'), Path(f'{tmp}-shm')):
            try:
                leftover.unlink()
            except FileNotFoundError:
                pass


def fts5_query(query: str) -> str:
    terms = re.findall(r'[\w\u0400-\u04FF]+', query.lower())
    return ' OR '.join(f'"{t}"' for t in terms[:24]) or '""'


def snippet(text: str, terms, width=200):
    lower = text.lower()
    pos = min((lower.find(t) for t in terms if t and lower.find(t) >= 0), default=0)
    start = max(0, pos - 40)
    s = text[start:start + width].replace('\n', ' ')
    return ('…' if start else '') + s + ('…' if start + width < len(text) else '')


def cmd_search(root: Path, db: Path, query: str, limit: int, as_json: bool):
    if not db.exists():
        return 2, {'error': 'index_missing', 'db': str(db)}
    con = sqlite3.connect(db)
    q = fts5_query(query)
    terms = re.findall(r'[\w\u0400-\u04FF]+', query.lower())
    bm25, tri, fuzz = {}, {}, {}
    try:
        for cid, path, line, text in con.execute(
                'SELECT c.id,c.path,c.line,c.text FROM chunks_fts f '
                'JOIN chunks c ON c.id=f.rowid WHERE chunks_fts MATCH ? '
                'ORDER BY bm25(chunks_fts) LIMIT 50', (q,)):
            bm25[len(bm25)] = (cid, path, line, text)
    except sqlite3.OperationalError:
        pass
    if terms:
        try:
            for cid, path, line, text in con.execute(
                    'SELECT c.id,c.path,c.line,c.text FROM chunks_trigram f '
                    'JOIN chunks c ON c.id=f.rowid WHERE chunks_trigram MATCH ? '
                    'ORDER BY bm25(chunks_trigram) LIMIT 50', (q,)):
                tri[len(tri)] = (cid, path, line, text)
        except sqlite3.OperationalError:
            pass
    # sorted() делает срез детерминированным: порядок итерации set в Python
    # зависит от PYTHONHASHSEED, а без cap длинный запрос упирается в
    # SQLITE_LIMIT_VARIABLE_NUMBER и убивает весь поиск.
    qgrams = sorted(grams4(query))[:200]
    if qgrams:
        marks = ','.join('?' * len(qgrams))
        try:
            for cid, cnt, path, line, text in con.execute(
                    f'SELECT g.chunk_id, COUNT(*), c.path, c.line, c.text FROM chunks_grams g '
                    f'JOIN chunks c ON c.id=g.chunk_id WHERE g.gram IN ({marks}) '
                    'GROUP BY g.chunk_id ORDER BY COUNT(*) DESC LIMIT 50', tuple(qgrams)):
                fuzz[len(fuzz)] = (cid, path, line, text)
        except sqlite3.OperationalError:
            pass
    con.close()

    lists = []
    for ranked in (bm25, tri, fuzz):
        lists.append({v[0]: v for v in ranked.values()})
    scores = collections.defaultdict(float)
    rows = {}
    for ranked in lists:
        for rank, cid in enumerate(ranked):
            scores[cid] += 1.0 / (RRF_K + rank)
            rows[cid] = ranked[cid]
    top = sorted(scores, key=scores.get, reverse=True)[:limit]
    results = [{'path': rows[cid][1], 'line': rows[cid][2],
                'score': round(scores[cid], 4),
                'snippet': snippet(rows[cid][3], terms)} for cid in top]
    if as_json:
        return 0, {'results': results}
    out = [f"{r['path']}:{r['line']}  score={r['score']}  {r['snippet']}" for r in results]
    return 0, {'text': '\n'.join(out) if out else 'no hits'}



VALID_NODE_TYPES = frozenset({
    'service', 'reference', 'runbook', 'gotcha', 'decision',
    'plan', 'guide', 'report', 'index',
})
VALID_STATUSES = frozenset({'active', 'draft', 'deprecated', 'archived'})
TYPED_LINK_KEYS = ('documents', 'depends_on', 'relates_to', 'supersedes')
TOC_START = '<!-- gitmark:toc -->'
TOC_END = '<!-- /gitmark:toc -->'
ATTRS_LINE = '**/README.md merge=union'


def _strip_yaml_comment(val: str) -> str:
    in_single = False
    in_double = False
    escaped = False
    for idx, ch in enumerate(val):
        if escaped:
            escaped = False
            continue
        if in_double and ch == '\\':
            escaped = True
            continue
        if ch == '"' and not in_single:
            in_double = not in_double
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            continue
        if ch == '#' and not in_single and not in_double:
            if idx == 0 or val[idx - 1].isspace():
                return val[:idx].strip()
    return val.strip()


def _unquote(val: str) -> str:
    s = val.strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in ('"', "'"):
        return s[1:-1]
    return s


def _parse_inline_list(raw: str) -> list:
    s = raw.strip()
    if s.startswith('[') and s.endswith(']'):
        inner = s[1:-1].strip()
        if not inner:
            return []
        return [_unquote(part) for part in inner.split(',') if part.strip()]
    return [_unquote(s)] if s else []


def _parse_inline_map(raw: str) -> dict:
    s = raw.strip()
    if not (s.startswith('{') and s.endswith('}')):
        return {}
    inner = s[1:-1].strip()
    out = {}
    if not inner:
        return out
    for part in re.split(r',(?=(?:[^"\']*["\'][^"\']*["\'])*[^"\']*$)', inner):
        if ':' not in part:
            continue
        k, v = part.split(':', 1)
        out[k.strip()] = _unquote(v)
    return out


def parse_frontmatter(text: str):
    """Parse lightweight OntoShip/OKF YAML frontmatter without external deps.

    Returns (meta_dict, body_text, has_frontmatter).
    """
    if not text.startswith('---\n') and not text.startswith('---\r\n'):
        return {}, text, False
    lines = text.splitlines()
    end_idx = None
    for idx in range(1, len(lines)):
        if lines[idx].strip() == '---':
            end_idx = idx
            break
    if end_idx is None:
        return {}, text, False
    fm_lines = lines[1:end_idx]
    body = '\n'.join(lines[end_idx + 1:])
    meta = {}
    section = None
    link_key = None
    for raw_line in fm_lines:
        stripped = raw_line.strip()
        if not stripped or stripped.startswith('#'):
            continue
        # Strip inline comment outside quotes for simple scalars
        indent = len(raw_line) - len(raw_line.lstrip(' '))
        if indent == 0 and ':' in stripped and not stripped.startswith('-'):
            key, rest = stripped.split(':', 1)
            key = key.strip()
            val = _strip_yaml_comment(rest)
            section = None
            link_key = None
            if not val:
                if key in ('links', 'generated'):
                    meta[key] = {}
                    section = key
                elif key in ('verified', 'tags'):
                    meta[key] = []
                    section = key
                else:
                    meta[key] = ''
            elif val.startswith('{') and val.endswith('}'):
                meta[key] = _parse_inline_map(val)
            elif val.startswith('[') and val.endswith(']'):
                meta[key] = _parse_inline_list(val)
            else:
                meta[key] = _unquote(val)
        elif section == 'links' and stripped.startswith('-'):
            if link_key:
                raw_item = _strip_yaml_comment(stripped[1:])
                item = _unquote(raw_item)
                if item:
                    meta.setdefault('links', {}).setdefault(link_key, []).append(item)
        elif section == 'links' and ':' in stripped:
            lk, lv = stripped.split(':', 1)
            link_key = lk.strip()
            meta.setdefault('links', {})[link_key] = _parse_inline_list(_strip_yaml_comment(lv))
        elif section == 'generated' and ':' in stripped:
            gk, gv = stripped.split(':', 1)
            meta.setdefault('generated', {})[gk.strip()] = _unquote(_strip_yaml_comment(gv))
        elif section == 'verified' and stripped.startswith('-'):
            item = _strip_yaml_comment(stripped[1:])
            if item.startswith('{') and item.endswith('}'):
                meta.setdefault('verified', []).append(_parse_inline_map(item))
            elif item:
                if ':' in item:
                    vk, vv = item.split(':', 1)
                    if vk.strip() in ('by', 'at'):
                        meta.setdefault('verified', []).append({vk.strip(): _unquote(vv)})
                    else:
                        meta.setdefault('verified', []).append({'by': _unquote(item)})
                else:
                    meta.setdefault('verified', []).append({'by': _unquote(item)})
        elif section == 'verified' and ':' in stripped and meta.get('verified'):
            vk, vv = stripped.split(':', 1)
            if vk.strip() in ('by', 'at') and isinstance(meta['verified'][-1], dict):
                meta['verified'][-1][vk.strip()] = _unquote(_strip_yaml_comment(vv))
        elif section == 'tags' and stripped.startswith('-'):
            item = _unquote(_strip_yaml_comment(stripped[1:]))
            if item:
                meta.setdefault('tags', []).append(item)
    return meta, body, True


def derive_trust_tier(meta: dict) -> str:
    """OKF trust tier: human > machine > unverified."""
    verified = meta.get('verified')
    if isinstance(verified, str):
        s = verified.strip()
        if not s:
            return 'unverified'
        if s.startswith('human:'):
            return 'human'
        return 'machine'
    if not isinstance(verified, list) or not verified:
        return 'unverified'
    for entry in verified:
        actor = entry.get('by', '') if isinstance(entry, dict) else str(entry)
        if str(actor).strip().startswith('human:'):
            return 'human'
    return 'machine'


def parse_iso_utc(raw: str):
    if not raw or not isinstance(raw, str):
        return None
    s = raw.strip()
    if re.fullmatch(r'\d{4}-\d{2}-\d{2}', s):
        s = s + 'T23:59:59+00:00'
    elif s.endswith('Z'):
        s = s[:-1] + '+00:00'
    try:
        dt = datetime.datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=datetime.timezone.utc)
        return dt.astimezone(datetime.timezone.utc)
    except ValueError:
        return None


def is_doc_stale(meta: dict, now_utc=None) -> bool:
    dt = parse_iso_utc(meta.get('stale_after', ''))
    if dt is None:
        return False
    ref = now_utc or datetime.datetime.now(datetime.timezone.utc)
    return dt < ref


def _resolve_rel_target(root: Path, base_dir: Path, raw_target: str):
    target = str(raw_target).split('#', 1)[0].strip()
    if not target or re.match(r'^[a-zA-Z][a-zA-Z0-9+.-]*://', target) or target.startswith('mailto:'):
        return None, False
    if target.startswith('/'):
        return None, True
    try:
        resolved = (base_dir / target).resolve()
        resolved.relative_to(root.resolve())
    except (OSError, ValueError):
        return None, True
    return resolved, (not resolved.exists())


def scan_markdown_kb(root: Path, now_utc=None):
    """Collect structured metadata, links, and OKF lifecycle state for all .md docs."""
    now = now_utc or datetime.datetime.now(datetime.timezone.utc)
    docs = []
    md_paths = [p for p in iter_files(root) if p.suffix.lower() == '.md']
    root_res = root.resolve()
    for path in md_paths:
        rel = str(path.relative_to(root)).replace('\\', '/')
        try:
            text = path.read_text(encoding='utf-8', errors='replace')
        except OSError:
            continue
        meta, body, has_fm = parse_frontmatter(text)
        headings = HEADING.findall(body)
        h1 = next((t.strip() for lvl, t in headings if lvl == '#'), '')
        node_type = str(meta.get('node_type') or meta.get('type') or '').strip()
        title = str(meta.get('title') or h1 or path.stem).strip()
        description = str(meta.get('description') or '').strip()
        service = str(meta.get('service') or (rel.split('/')[0] if '/' in rel else '_root')).strip()
        status = str(meta.get('status') or '').strip()
        tags = meta.get('tags') if isinstance(meta.get('tags'), list) else []
        generated = meta.get('generated') if isinstance(meta.get('generated'), dict) else {}
        trust = derive_trust_tier(meta)
        stale = is_doc_stale(meta, now)

        md_edges = []
        broken_md = []
        for m in MD_LINK.finditer(body):
            raw_t = m.group(1)
            resolved, broken = _resolve_rel_target(root_res, path.parent, raw_t)
            if broken:
                broken_md.append(raw_t)
            elif resolved is not None and resolved.is_file():
                try:
                    trel = str(resolved.relative_to(root_res)).replace('\\', '/')
                    if trel != rel:
                        md_edges.append(trel)
                except ValueError:
                    pass

        typed_edges = []
        broken_code = []
        broken_typed = []
        links_map = meta.get('links') if isinstance(meta.get('links'), dict) else {}
        for lkind in TYPED_LINK_KEYS:
            targets = links_map.get(lkind, [])
            if not isinstance(targets, list):
                continue
            for raw_t in targets:
                # Try relative to file parent first, then relative to root (OntoShip convention)
                resolved, broken = _resolve_rel_target(root_res, path.parent, raw_t)
                if broken:
                    resolved2, broken2 = _resolve_rel_target(root_res, root_res, raw_t)
                    if not broken2:
                        resolved, broken = resolved2, False
                if broken:
                    if lkind == 'documents':
                        broken_code.append(raw_t)
                    else:
                        broken_typed.append(f'{lkind}:{raw_t}')
                elif resolved is not None:
                    try:
                        trel = str(resolved.relative_to(root_res)).replace('\\', '/')
                        typed_edges.append({'kind': lkind, 'target': trel})
                    except ValueError:
                        pass

        excerpt = re.sub(r'\s+', ' ', body).strip()[:280]
        docs.append({
            'path': rel,
            'has_frontmatter': has_fm,
            'node_type': node_type,
            'title': title,
            'description': description,
            'service': service,
            'status': status,
            'updated': str(meta.get('updated') or '').strip(),
            'stale_after': str(meta.get('stale_after') or '').strip(),
            'stale': stale,
            'trust': trust,
            'tags': tags,
            'generated_by': str(generated.get('by') or '').strip(),
            'md_edges': sorted(set(md_edges)),
            'typed_edges': typed_edges,
            'broken_md': broken_md,
            'broken_code': broken_code,
            'broken_typed': broken_typed,
            'excerpt': excerpt,
        })
    return docs

def lint_root(root: Path, ontology: bool = False):
    """Список нарушений [(rule, rel_path, detail)]."""
    violations = []
    for path in iter_files(root):
        rel = str(path.relative_to(root))
        try:
            text = path.read_text(encoding='utf-8', errors='replace')
        except OSError:
            violations.append(('unreadable', rel, 'io error'))
            continue
        if path.suffix == '.jsonl':
            if not text.strip():
                violations.append(('empty_file', rel, ''))
            continue
        if not text.strip():
            violations.append(('empty_file', rel, ''))
            continue
        meta, body, has_fm = parse_frontmatter(text)
        headings = HEADING.findall(body)
        if not any(level == '#' for level, _ in headings):
            violations.append(('missing_h1', rel, ''))
        seen = set()
        for _, title in headings:
            key = title.strip().lower()
            if key in seen:
                violations.append(('duplicate_heading', rel, title.strip()[:80]))
            seen.add(key)
        if has_fm:
            if is_doc_stale(meta):
                violations.append(('stale_doc', rel, str(meta.get('stale_after', ''))))
            links_map = meta.get('links') if isinstance(meta.get('links'), dict) else {}
            root_res = root.resolve()
            for lkind in TYPED_LINK_KEYS:
                targets = links_map.get(lkind, [])
                if not isinstance(targets, list):
                    continue
                for raw_t in targets:
                    _, broken = _resolve_rel_target(root_res, path.parent, raw_t)
                    if broken:
                        _, broken2 = _resolve_rel_target(root_res, root_res, raw_t)
                        broken = broken2
                    if broken:
                        rule = 'broken_code_link' if lkind == 'documents' else 'broken_typed_link'
                        violations.append((rule, rel, f'{lkind}:{raw_t}'))
            if ontology:
                nt = str(meta.get('node_type') or meta.get('type') or '').strip()
                if nt and nt not in VALID_NODE_TYPES:
                    violations.append(('invalid_node_type', rel, nt))
                st_val = str(meta.get('status') or '').strip()
                if st_val and st_val not in VALID_STATUSES:
                    violations.append(('invalid_status', rel, st_val))
        for m in MD_LINK.finditer(body):
            target = m.group(1).split('#')[0]
            if not target or re.match(r'^[a-z]+://', target) or target.startswith('mailto:'):
                continue
            if target.startswith('/'):
                violations.append(('broken_link', rel, target))
                continue
            resolved = (path.parent / target).resolve()
            try:
                resolved.relative_to(root.resolve())
            except ValueError:
                violations.append(('broken_link', rel, target))
                continue
            if not resolved.exists():
                violations.append(('broken_link', rel, target))
    if ontology and not ((root / 'AGENTS.md').exists() or (root / 'CLAUDE.md').exists()):
        violations.append(('missing_agents_entry', 'AGENTS.md', 'no AGENTS.md or CLAUDE.md at root'))
    return violations


def violation_counter(violations):
    return collections.Counter(f'{rule}:{path}' for rule, path, _ in violations)


def git_archive(root: Path, ref: str, dest: Path):
    """git archive REF | tar -x в dest; ошибка git → CalledProcessError."""
    if os.environ.get('GITMARK_NO_GIT') == '1':
        raise subprocess.CalledProcessError(2, 'git')
    proc = subprocess.run(['git', '-C', str(root), 'archive', ref],
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if proc.returncode != 0:
        raise subprocess.CalledProcessError(proc.returncode, 'git', output=proc.stdout,
                                            stderr=proc.stderr)
    with tarfile.open(fileobj=io.BytesIO(proc.stdout)) as tar:
        tar.extractall(dest, filter='data')


def cmd_lint(root: Path, baseline: str, as_json: bool, ontology: bool = False):
    current = lint_root(root, ontology=ontology)
    new_violations = list(current)
    baseline_n = 0
    if baseline:
        # ref, начинающийся с '-', — инъекция git-опции: fail-closed (2).
        if str(baseline).startswith('-'):
            return 2, {'error': 'baseline_invalid', 'baseline': baseline}
        with tempfile.TemporaryDirectory() as tmp:
            try:
                git_archive(root, baseline, Path(tmp))
            except subprocess.CalledProcessError:
                return 2, {'error': 'git_archive_failed', 'baseline': baseline}
            base_violations = lint_root(Path(tmp), ontology=ontology)
        baseline_n = len(base_violations)
        allowed = violation_counter(base_violations)
        new_violations = []
        counts = collections.Counter()
        for v in current:
            key = f'{v[0]}:{v[1]}'
            counts[key] += 1
            if counts[key] > allowed.get(key, 0):
                new_violations.append(v)
    payload = {'total': len(current), 'new': len(new_violations),
               'baseline_violations': baseline_n,
               'violations': [{'rule': r, 'path': p, 'detail': d}
                              for r, p, d in new_violations[:200]]}
    return (1 if new_violations else 0), payload


def cmd_secrets(root: Path, as_json: bool):
    hits = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for name in sorted(filenames):
            path = Path(dirpath) / name
            if path.is_symlink() and _escapes_root(path, root):
                continue
            # Только обычные файлы ограниченного размера: FIFO/сокет/устройство
            # заблокировали бы читателя навсегда, а многогигабайтный blob —
            # память процесса. stat() идёт по симлинку внутри root осознанно.
            try:
                st = path.stat()
            except OSError:
                continue
            if not stat.S_ISREG(st.st_mode) or st.st_size > 2 * 1024 * 1024:
                continue
            try:
                text = path.read_text(encoding='utf-8', errors='replace')
            except OSError:
                continue
            rel = str(path.relative_to(root))
            for line_no, line in enumerate(text.split('\n'), 1):
                for rule, rx in SECRET_PATTERNS:
                    if rx.search(line):
                        hits.append({'rule': rule, 'path': rel, 'line': line_no})
    return (1 if hits else 0), {'secrets': hits[:200]}




def _match_expr(doc: dict, expr: str) -> bool:
    for op in ('!=', '~', '='):
        if op in expr:
            k, v = expr.split(op, 1)
            key = k.strip().lower()
            want = v.strip().lower()
            if key in ('type', 'node_type'):
                actual = doc['node_type'].lower()
            elif key == 'status':
                actual = doc['status'].lower()
            elif key == 'service':
                actual = doc['service'].lower()
            elif key == 'trust':
                actual = doc['trust'].lower()
            elif key == 'stale':
                actual = 'true' if doc['stale'] else 'false'
            elif key == 'generated.by':
                actual = doc['generated_by'].lower()
            elif key in ('tag', 'tags'):
                tags = [str(t).lower() for t in doc['tags']]
                if op == '=':
                    return want in tags
                if op == '!=':
                    return want not in tags
                return any(want in t for t in tags)
            else:
                actual = str(doc.get(key, '')).lower()
            if op == '=':
                return actual == want
            if op == '!=':
                return actual != want
            return want in actual
    return expr.lower() in doc['path'].lower()


def _format_count_value(val) -> str:
    if val is None or val == '':
        return '(none)'
    if isinstance(val, bool):
        return 'true' if val else 'false'
    return str(val)


def cmd_query(root: Path, conds: list, count_by: str = None):
    docs = scan_markdown_kb(root)
    matched = [d for d in docs if all(_match_expr(d, c) for c in conds)]
    if count_by:
        aliases = {'type': 'node_type', 'generated.by': 'generated_by'}
        key = aliases.get(count_by, count_by)
        counts = collections.Counter(_format_count_value(d.get(key)) for d in matched)
        return 0, {'total': len(matched), 'count_by': count_by, 'counts': dict(counts.most_common())}
    return 0, {
        'total': len(matched),
        'results': [{
            'path': d['path'],
            'node_type': d['node_type'],
            'title': d['title'],
            'service': d['service'],
            'status': d['status'],
            'trust': d['trust'],
            'stale': d['stale'],
            'stale_after': d['stale_after'],
            'generated_by': d['generated_by'],
        } for d in matched],
    }


def _has_okf_metadata(doc: dict) -> bool:
    return bool(
        doc['has_frontmatter'] and (
            doc['node_type']
            or doc['stale_after']
            or doc['trust'] != 'unverified'
            or doc['status']
            or doc['typed_edges']
            or doc['broken_code']
            or doc['broken_typed']
        )
    )


def cmd_health(root: Path):
    if not root.exists() or not root.is_dir():
        raise ValueError(f'root_not_directory: {root}')
    docs = scan_markdown_kb(root)
    n = len(docs)
    typed = sum(1 for d in docs if d['node_type'])
    described = sum(1 for d in docs if d['description'])
    okf_covered = sum(1 for d in docs if _has_okf_metadata(d))
    trust_tiers = collections.Counter(d['trust'] for d in docs)
    stale_docs = [d['path'] for d in docs if d['stale']]
    in_deg = collections.Counter()
    typed_links_n = 0
    md_links_n = 0
    broken_links = []
    broken_code_links = []
    broken_typed_links = []
    title_map = collections.defaultdict(list)
    dirs_with_md = set()
    dirs_with_readme = set()
    services = collections.Counter()
    for d in docs:
        md_links_n += len(d['md_edges'])
        typed_links_n += len(d['typed_edges'])
        services[d['service']] += 1
        for tgt in d['md_edges']:
            in_deg[tgt] += 1
        for te in d['typed_edges']:
            if te['target'].endswith('.md'):
                in_deg[te['target']] += 1
        for b in d['broken_md']:
            broken_links.append({'path': d['path'], 'target': b})
        for b in d['broken_code']:
            broken_code_links.append({'path': d['path'], 'target': b})
        for b in d['broken_typed']:
            broken_typed_links.append({'path': d['path'], 'target': b})
        if d['title']:
            title_map[d['title'].lower()].append(d['path'])
        parent = str(Path(d['path']).parent).replace('\\', '/')
        dirs_with_md.add(parent)
        if Path(d['path']).name.lower() == 'readme.md':
            dirs_with_readme.add(parent)
    orphans = [
        d['path'] for d in docs
        if in_deg[d['path']] == 0
        and Path(d['path']).name.lower() not in ('readme.md', 'agents.md', 'claude.md', 'moc.md', 'north_star.md')
    ]
    missing_readme_dirs = sorted(x for x in (dirs_with_md - dirs_with_readme) if x != '.')
    dup_titles = {t: ps for t, ps in title_map.items() if len(ps) > 1}
    return 0, {
        'root': str(root),
        'total_docs': n,
        'typed_docs': typed,
        'typed_pct': round(100.0 * typed / n, 1) if n else 0.0,
        'okf_covered_docs': okf_covered,
        'okf_coverage_pct': round(100.0 * okf_covered / n, 1) if n else 0.0,
        'description_pct': round(100.0 * described / n, 1) if n else 0.0,
        'trust_tiers': {
            'human': trust_tiers.get('human', 0),
            'machine': trust_tiers.get('machine', 0),
            'unverified': trust_tiers.get('unverified', 0),
        },
        'stale_count': len(stale_docs),
        'stale_docs': stale_docs[:50],
        'md_links': md_links_n,
        'typed_links': typed_links_n,
        'orphan_count': len(orphans),
        'orphans': orphans[:50],
        'broken_links_count': len(broken_links),
        'broken_links': broken_links[:50],
        'broken_code_links_count': len(broken_code_links),
        'broken_code_links': broken_code_links[:50],
        'broken_typed_links_count': len(broken_typed_links),
        'broken_typed_links': broken_typed_links[:50],
        'missing_readme_dirs': missing_readme_dirs[:50],
        'duplicate_titles_count': len(dup_titles),
        'duplicate_titles': dict(list(dup_titles.items())[:20]),
        'top_services': dict(services.most_common(12)),
    }


def cmd_toc(root: Path, write: bool = False):
    docs = scan_markdown_kb(root)
    by_dir = collections.defaultdict(list)
    for d in docs:
        parent = str(Path(d['path']).parent).replace('\\', '/')
        if Path(d['path']).name.lower() != 'readme.md':
            by_dir[parent].append(d)
    updated = []
    for d in docs:
        if Path(d['path']).name.lower() != 'readme.md':
            continue
        try:
            text = _read_confined_text(root, d['path'], missing_ok=False)
        except (OSError, ValueError):
            continue
        if TOC_START not in text or TOC_END not in text:
            continue
        parent = str(Path(d['path']).parent).replace('\\', '/')
        siblings = sorted(by_dir.get(parent, []), key=lambda x: x['path'])
        lines = [TOC_START]
        for s in siblings:
            name = Path(s['path']).name
            desc = f" — {s['description']}" if s['description'] else ''
            lines.append(f"- [{s['title']}]({name}){desc}")
        lines.append(TOC_END)
        block = '\n'.join(lines)
        new_text = re.sub(
            re.escape(TOC_START) + r'.*?' + re.escape(TOC_END),
            lambda _m: block,
            text,
            count=1,
            flags=re.DOTALL,
        )
        if new_text != text:
            if write:
                _write_confined_text(root, d['path'], new_text, create_parents=False)
            updated.append(d['path'])
    return 0, {'write': write, 'changed_count': len(updated), 'changed': updated}


def _split_confined_rel(rel_path: str):
    parts = Path(rel_path).parts
    if not parts or Path(rel_path).is_absolute():
        raise ValueError(f'unsafe_path: {rel_path}')
    for part in parts:
        if part in ('', '.', '..') or '/' in part or '\x00' in part:
            raise ValueError(f'unsafe_path: {rel_path}')
    return parts[:-1], parts[-1]


def _open_confined_dir_fd(root: Path, dir_parts: tuple, create: bool = False) -> int:
    dir_flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, 'O_CLOEXEC', 0)
    nofollow_flags = dir_flags | getattr(os, 'O_NOFOLLOW', 0)
    cur_fd = os.open(str(root), dir_flags)
    try:
        for part in dir_parts:
            try:
                next_fd = os.open(part, nofollow_flags, dir_fd=cur_fd)
            except FileNotFoundError:
                if not create:
                    raise
                try:
                    os.mkdir(part, 0o755, dir_fd=cur_fd)
                except FileExistsError:
                    pass
                try:
                    next_fd = os.open(part, nofollow_flags, dir_fd=cur_fd)
                except OSError as exc:
                    if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                        raise ValueError(f'symlink_refused: {part}') from exc
                    raise
            except OSError as exc:
                if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                    raise ValueError(f'symlink_refused: {part}') from exc
                raise
            os.close(cur_fd)
            cur_fd = next_fd
        return cur_fd
    except Exception:
        os.close(cur_fd)
        raise


def _read_confined_text(root: Path, rel_path: str, missing_ok: bool = False):
    dir_parts, leaf = _split_confined_rel(rel_path)
    try:
        parent_fd = _open_confined_dir_fd(root, dir_parts, create=False)
    except FileNotFoundError:
        if missing_ok:
            return None
        raise
    try:
        flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_CLOEXEC', 0)
        try:
            fd = os.open(leaf, flags, dir_fd=parent_fd)
        except FileNotFoundError:
            if missing_ok:
                return None
            raise
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise ValueError(f'symlink_refused: {rel_path}') from exc
            raise
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                raise ValueError(f'not_regular_file: {rel_path}')
            with os.fdopen(fd, 'r', encoding='utf-8') as fh:
                fd = -1
                return fh.read()
        finally:
            if fd >= 0:
                os.close(fd)
    finally:
        os.close(parent_fd)


def _atomic_write_in_dir_fd(parent_fd: int, leaf: str, content: str, label: str):
    try:
        st = os.lstat(leaf, dir_fd=parent_fd)
    except FileNotFoundError:
        st = None
    if st is not None:
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            raise ValueError(f'symlink_refused: {label}')
    tmp_name = f'.{leaf}.gitmark-tmp-{os.getpid()}-{secrets.token_hex(6)}'
    flags = (os.O_WRONLY | os.O_CREAT | os.O_EXCL |
             getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_CLOEXEC', 0))
    fd = os.open(tmp_name, flags, 0o644, dir_fd=parent_fd)
    try:
        data = content.encode('utf-8')
        view = memoryview(data)
        written = 0
        while written < len(data):
            written += os.write(fd, view[written:])
        os.close(fd)
        fd = -1
        try:
            st2 = os.lstat(leaf, dir_fd=parent_fd)
        except FileNotFoundError:
            st2 = None
        if st2 is not None and (stat.S_ISLNK(st2.st_mode) or not stat.S_ISREG(st2.st_mode)):
            raise ValueError(f'symlink_refused: {label}')
        os.replace(tmp_name, leaf, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)
    except Exception:
        if fd >= 0:
            os.close(fd)
        try:
            os.unlink(tmp_name, dir_fd=parent_fd)
        except OSError:
            pass
        raise


def _write_confined_text(root: Path, rel_path: str, content: str, create_parents: bool = False):
    dir_parts, leaf = _split_confined_rel(rel_path)
    parent_fd = _open_confined_dir_fd(root, dir_parts, create=create_parents)
    try:
        _atomic_write_in_dir_fd(parent_fd, leaf, content, rel_path)
    finally:
        os.close(parent_fd)


def _write_map_output(root: Path, out_path: Path, content: str):
    raw_str = str(out_path)
    if (
        not raw_str
        or '\x00' in raw_str
        or '..' in out_path.parts
        or '..' in re.split(r'[/\\]', raw_str)
        or not out_path.parts
        or out_path.name in ('', '.', '..')
    ):
        raise ValueError(f'unsafe_path: {out_path}')
    cwd_anchor = Path.cwd().resolve()
    raw = out_path if out_path.is_absolute() else (cwd_anchor / out_path)
    rel = None
    try:
        cand = raw.relative_to(root)
        if cand.parts:
            rel = cand.as_posix()
    except ValueError:
        rel = None
    if rel is not None:
        _write_confined_text(root, rel, content, create_parents=True)
        return
    if out_path.is_absolute():
        anchor = Path(out_path.anchor)
        walk_parts = out_path.parts[1:]
    else:
        anchor = cwd_anchor
        walk_parts = out_path.parts
    if not walk_parts:
        raise ValueError(f'unsafe_path: {out_path}')
    for part in walk_parts:
        if part in ('', '.', '..') or '/' in part or '\x00' in part:
            raise ValueError(f'unsafe_path: {out_path}')
    dir_parts, leaf = walk_parts[:-1], walk_parts[-1]
    parent_fd = _open_confined_dir_fd(anchor, dir_parts, create=True)
    try:
        _atomic_write_in_dir_fd(parent_fd, leaf, content, str(raw))
    finally:
        os.close(parent_fd)


def _safe_script_json(obj) -> str:
    return (
        json.dumps(obj, ensure_ascii=False)
        .replace('&', r'\u0026')
        .replace('<', r'\u003c')
        .replace('>', r'\u003e')
        .replace('\u2028', r'\u2028')
        .replace('\u2029', r'\u2029')
    )


def _parse_strict_iso_date(raw: str) -> datetime.date:
    if not isinstance(raw, str):
        raise ValueError(f'invalid_date: {raw}')
    s = raw.strip()
    if not re.fullmatch(r'\d{4}-\d{2}-\d{2}', s):
        raise ValueError(f'invalid_date: {raw}')
    try:
        return datetime.date.fromisoformat(s)
    except ValueError as exc:
        raise ValueError(f'invalid_date: {raw}') from exc


def _resolve_stale_after(verified_date: datetime.date, raw_stale_after: str) -> str:
    if not isinstance(raw_stale_after, str) or not raw_stale_after.strip():
        raise ValueError(f'invalid_duration: {raw_stale_after}')
    s = raw_stale_after.strip()
    m = re.fullmatch(r'([1-9]\d*)([dwy])', s)
    if m:
        amount = int(m.group(1))
        unit = m.group(2)
        mult = {'d': 1, 'w': 7, 'y': 365}[unit]
        try:
            target = verified_date + datetime.timedelta(days=amount * mult)
        except OverflowError as exc:
            raise ValueError(f'invalid_duration: {raw_stale_after}') from exc
        return target.isoformat()
    if re.fullmatch(r'\d{4}-\d{2}-\d{2}', s):
        return _parse_strict_iso_date(s).isoformat()
    raise ValueError(f'invalid_duration: {raw_stale_after}')


def _normalize_stamp_rel_path(root: Path, raw_file: str) -> str:
    if not isinstance(raw_file, str) or not raw_file.strip() or '\x00' in raw_file:
        raise ValueError(f'unsafe_path: {raw_file}')
    p = Path(raw_file)
    if '..' in p.parts:
        raise ValueError(f'unsafe_path: {raw_file}')
    if p.is_absolute():
        try:
            cand = p.relative_to(root)
        except ValueError as exc:
            raise ValueError(f'path_outside_root: {raw_file}') from exc
        rel = cand.as_posix()
    else:
        rel = p.as_posix()
    _split_confined_rel(rel)
    return rel


def _stamp_frontmatter_text(text: str, verified_str: str, stale_after_str: str) -> str:
    eol = '\r\n' if '\r\n' in text else '\n'
    if text.startswith('---\n') or text.startswith('---\r\n'):
        lines = text.splitlines(keepends=True)
        end_idx = None
        for idx in range(1, len(lines)):
            if lines[idx].strip() == '---':
                end_idx = idx
                break
        if end_idx is not None:
            open_line = lines[0]
            fm_eol = '\r\n' if open_line.endswith('\r\n') else '\n'
            fm_lines = lines[1:end_idx]
            tail = ''.join(lines[end_idx:])
            out_fm = []
            seen_verified = False
            seen_stale_after = False
            i = 0
            while i < len(fm_lines):
                raw_line = fm_lines[i]
                if (
                    not raw_line.startswith((' ', '\t'))
                    and ':' in raw_line
                    and not raw_line.lstrip().startswith('#')
                    and not raw_line.lstrip().startswith('-')
                ):
                    key = raw_line.split(':', 1)[0].strip()
                    if key in ('verified', 'stale_after'):
                        i += 1
                        trailing_blanks = []
                        while i < len(fm_lines):
                            nxt = fm_lines[i]
                            if nxt.strip() == '':
                                trailing_blanks.append(nxt)
                                i += 1
                            elif nxt.startswith((' ', '\t')) or (
                                nxt.startswith('-') and (len(nxt) == 1 or nxt[1] in (' ', '\t', '\r', '\n'))
                            ):
                                trailing_blanks.clear()
                                i += 1
                            else:
                                break
                        if key == 'verified' and not seen_verified:
                            out_fm.append(f'verified: {verified_str}{fm_eol}')
                            seen_verified = True
                        elif key == 'stale_after' and not seen_stale_after:
                            out_fm.append(f'stale_after: {stale_after_str}{fm_eol}')
                            seen_stale_after = True
                        if trailing_blanks:
                            out_fm.extend(trailing_blanks)
                        continue
                out_fm.append(raw_line)
                i += 1
            if not seen_verified:
                out_fm.append(f'verified: {verified_str}{fm_eol}')
            if not seen_stale_after:
                out_fm.append(f'stale_after: {stale_after_str}{fm_eol}')
            return open_line + ''.join(out_fm) + tail
    header = (
        f'---{eol}'
        f'verified: {verified_str}{eol}'
        f'stale_after: {stale_after_str}{eol}'
        f'---{eol}'
    )
    return header + text


def cmd_stamp(root: Path, files: list, verified: str, stale_after: str = '30d', dry_run: bool = False):
    if not verified:
        raise ValueError('missing_verified_date')
    verified_date = _parse_strict_iso_date(verified)
    verified_str = verified_date.isoformat()
    stale_after_str = _resolve_stale_after(verified_date, stale_after)
    if not files:
        raise ValueError('no_files_specified')
    plan = []
    seen = set()
    for raw_file in files:
        rel = _normalize_stamp_rel_path(root, raw_file)
        if rel in seen:
            continue
        seen.add(rel)
        try:
            orig = _read_confined_text(root, rel, missing_ok=False)
        except FileNotFoundError as exc:
            raise ValueError(f'file_not_found: {rel}') from exc
        except OSError as exc:
            raise ValueError(f'file_io_error: {rel}') from exc
        updated = _stamp_frontmatter_text(orig, verified_str, stale_after_str)
        plan.append((rel, updated, updated != orig))
    if not dry_run:
        for rel, updated, changed in plan:
            if changed:
                try:
                    _write_confined_text(root, rel, updated, create_parents=False)
                except OSError as exc:
                    raise ValueError(f'file_io_error: {rel}') from exc
    results = [{
        'path': rel,
        'changed': changed,
        'verified': verified_str,
        'stale_after': stale_after_str,
    } for rel, _updated, changed in plan]
    changed_paths = [r['path'] for r in results if r['changed']]
    unchanged_paths = [r['path'] for r in results if not r['changed']]
    return 0, {
        'root': str(root),
        'verified': verified_str,
        'stale_after': stale_after_str,
        'dry_run': bool(dry_run),
        'changed_count': len(changed_paths),
        'changed': changed_paths,
        'unchanged': unchanged_paths,
        'files': results,
    }


def cmd_attrs(root: Path, write: bool = False):
    ga = root / '.gitattributes'
    existing = _read_confined_text(root, '.gitattributes', missing_ok=True) or ''
    present = ATTRS_LINE in [ln.strip() for ln in existing.splitlines()]
    changed = False
    if not present and write:
        sep = '' if (not existing or existing.endswith('\n')) else '\n'
        _write_confined_text(root, '.gitattributes', existing + sep + ATTRS_LINE + '\n', create_parents=False)
        changed = True
        present = True
    return 0, {'path': str(ga), 'rule': ATTRS_LINE, 'present': present, 'written': changed}


def cmd_map(root: Path, out_path: Path):
    docs = scan_markdown_kb(root)
    _, health = cmd_health(root)
    nodes = []
    idx_by_path = {}
    for i, d in enumerate(docs):
        idx_by_path[d['path']] = i
        nodes.append({
            'id': d['path'],
            'title': d['title'],
            'service': d['service'],
            'node_type': d['node_type'] or 'doc',
            'status': d['status'] or 'active',
            'trust': d['trust'],
            'stale': d['stale'],
            'stale_after': d['stale_after'],
            'description': d['description'],
            'tags': d['tags'],
            'excerpt': d['excerpt'],
            'broken_code': d['broken_code'],
            'broken_md': d['broken_md'],
        })
    edges = []
    seen_e = set()
    for d in docs:
        for tgt in d['md_edges']:
            if tgt in idx_by_path and (d['path'], tgt, 'link') not in seen_e:
                seen_e.add((d['path'], tgt, 'link'))
                edges.append({'source': d['path'], 'target': tgt, 'kind': 'link'})
        for te in d['typed_edges']:
            tgt = te['target']
            if tgt in idx_by_path and (d['path'], tgt, te['kind']) not in seen_e:
                seen_e.add((d['path'], tgt, te['kind']))
                edges.append({'source': d['path'], 'target': tgt, 'kind': te['kind']})
    data_json = _safe_script_json({'root': root.name, 'health': health, 'nodes': nodes, 'edges': edges})
    title_safe = html.escape(f'GitMark Map — {root.name}')
    page = f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{title_safe}</title>
<style>
  :root {{ --bg:#0f141a; --panel:#161d26; --border:#273240; --fg:#e6edf3; --muted:#8b98a8; --accent:#58a6ff; --ok:#3fb950; --warn:#d29922; --bad:#f85149; }}
  * {{ box-sizing:border-box; }}
  body {{ margin:0; font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--fg); display:grid; grid-template-columns:300px 1fr 340px; height:100vh; overflow:hidden; }}
  aside {{ background:var(--panel); border-right:1px solid var(--border); display:flex; flex-direction:column; overflow:hidden; }}
  #inspector {{ border-right:none; border-left:1px solid var(--border); padding:16px; overflow:auto; }}
  header {{ padding:14px 16px; border-bottom:1px solid var(--border); }}
  header h1 {{ margin:0 0 8px; font-size:15px; font-weight:600; }}
  .stats {{ display:flex; flex-wrap:wrap; gap:6px; font-size:12px; color:var(--muted); }}
  .pill {{ padding:2px 8px; border-radius:999px; background:#1f2937; border:1px solid var(--border); font-size:11px; }}
  .pill.human {{ border-color:var(--ok); color:var(--ok); }}
  .pill.stale {{ border-color:var(--bad); color:var(--bad); }}
  .pill.unverified {{ border-color:var(--warn); color:var(--warn); }}
  #filter {{ width:100%; margin-top:10px; padding:7px 10px; border-radius:6px; border:1px solid var(--border); background:var(--bg); color:var(--fg); }}
  #list {{ flex:1; overflow:auto; padding:8px; }}
  .item {{ padding:7px 10px; border-radius:6px; cursor:pointer; margin-bottom:2px; border:1px solid transparent; }}
  .item:hover, .item.active {{ background:#1f2937; border-color:var(--border); }}
  .item .t {{ font-weight:500; font-size:13px; }}
  .item .p {{ font-size:11px; color:var(--muted); word-break:break-all; }}
  main {{ position:relative; overflow:hidden; }}
  canvas {{ width:100%; height:100%; display:block; cursor:grab; }}
  .meta-row {{ margin:8px 0; font-size:13px; }}
  .meta-row strong {{ color:var(--muted); display:inline-block; min-width:90px; }}
  .excerpt {{ background:var(--bg); border:1px solid var(--border); padding:10px; border-radius:6px; font-size:12px; color:#c9d1d9; margin-top:10px; white-space:pre-wrap; }}
</style>
</head>
<body>
<aside>
  <header>
    <h1>{title_safe}</h1>
    <div class="stats" id="stats"></div>
    <input id="filter" type="search" placeholder="Filter path, title, service, tag...">
  </header>
  <div id="list"></div>
</aside>
<main><canvas id="graph"></canvas></main>
<aside id="inspector"><div style="color:var(--muted)">Click a node or file to inspect OKF metadata, links, and staleness.</div></aside>
<script>
const DATA = {data_json};
const PALETTE = ['#58a6ff','#3fb950','#d29922','#f778ba','#bc8cff','#39c5cf','#ffa657','#ff7b72'];
const svcColor = new Map();
function colorOf(s) {{ if (!svcColor.has(s)) svcColor.set(s, PALETTE[svcColor.size % PALETTE.length]); return svcColor.get(s); }}
const statsEl = document.getElementById('stats');
const h = DATA.health;
[['docs', h.total_docs], ['links', h.md_links + h.typed_links], ['human', h.trust_tiers.human], ['stale', h.stale_count], ['orphans', h.orphan_count]].forEach(([k,v]) => {{
  const sp = document.createElement('span'); sp.className = 'pill' + (k==='stale'&&v>0?' stale':''); sp.textContent = k + ': ' + v; statsEl.appendChild(sp);
}});

let selected = null;
const listEl = document.getElementById('list');
const filterEl = document.getElementById('filter');
const inspEl = document.getElementById('inspector');

function renderInspector(node) {{
  inspEl.textContent = '';
  if (!node) return;
  const h2 = document.createElement('h2'); h2.style.cssText = 'margin:0 0 8px;font-size:16px'; h2.textContent = node.title; inspEl.appendChild(h2);
  const badges = document.createElement('div'); badges.className = 'stats';
  [['type: ' + node.node_type, ''], ['trust: ' + node.trust, node.trust], [node.stale ? 'STALE' : 'fresh', node.stale ? 'stale' : '']].forEach(([t, cls]) => {{
    const sp = document.createElement('span'); sp.className = 'pill ' + cls; sp.textContent = t; badges.appendChild(sp);
  }});
  inspEl.appendChild(badges);
  [['Path', node.id], ['Service', node.service], ['Status', node.status], ['Stale After', node.stale_after || '-'], ['Description', node.description || '-'], ['Tags', (node.tags || []).join(', ') || '-']].forEach(([k,v]) => {{
    const row = document.createElement('div'); row.className = 'meta-row';
    const st = document.createElement('strong'); st.textContent = k + ':'; row.appendChild(st);
    row.appendChild(document.createTextNode(' ' + v)); inspEl.appendChild(row);
  }});
  const outEdges = DATA.edges.filter(e => e.source === node.id);
  const inEdges = DATA.edges.filter(e => e.target === node.id);
  const er = document.createElement('div'); er.className = 'meta-row';
  const es = document.createElement('strong'); es.textContent = 'Edges:'; er.appendChild(es);
  er.appendChild(document.createTextNode(' ' + outEdges.length + ' out / ' + inEdges.length + ' in'));
  inspEl.appendChild(er);
  if (node.broken_code && node.broken_code.length) {{
    const br = document.createElement('div'); br.className = 'meta-row'; br.style.color = 'var(--bad)';
    br.textContent = 'Broken code links: ' + node.broken_code.join(', '); inspEl.appendChild(br);
  }}
  if (node.excerpt) {{
    const ex = document.createElement('div'); ex.className = 'excerpt'; ex.textContent = node.excerpt; inspEl.appendChild(ex);
  }}
}}

function renderList() {{
  const q = filterEl.value.trim().toLowerCase();
  listEl.textContent = '';
  for (const n of DATA.nodes) {{
    if (q && !(n.id.toLowerCase().includes(q) || n.title.toLowerCase().includes(q) || n.service.toLowerCase().includes(q) || (n.tags||[]).join(' ').toLowerCase().includes(q))) continue;
    const div = document.createElement('div'); div.className = 'item' + (selected === n.id ? ' active' : '');
    const t = document.createElement('div'); t.className = 't'; t.textContent = n.title; div.appendChild(t);
    const p = document.createElement('div'); p.className = 'p'; p.textContent = n.id + ' · ' + n.trust + (n.stale ? ' · STALE' : ''); div.appendChild(p);
    div.onclick = () => {{ selected = n.id; renderList(); renderInspector(n); draw(); }};
    listEl.appendChild(div);
  }}
}}
filterEl.oninput = () => {{ renderList(); draw(); }};

const canvas = document.getElementById('graph');
const ctx = canvas.getContext('2d');
const pos = new Map();
const vel = new Map();
const nodeMap = new Map(DATA.nodes.map(n => [n.id, n]));
DATA.nodes.forEach((n, i) => {{
  const a = (i / Math.max(1, DATA.nodes.length)) * Math.PI * 2;
  const r = 140 + (i % 5) * 45;
  pos.set(n.id, {{ x: Math.cos(a) * r, y: Math.sin(a) * r }});
  vel.set(n.id, {{ x: 0, y: 0 }});
}});
let cam = {{ x: 0, y: 0, s: 1 }};

function resize() {{ canvas.width = canvas.clientWidth * devicePixelRatio; canvas.height = canvas.clientHeight * devicePixelRatio; draw(); }}
window.onresize = resize;

function stepForce(iters) {{
  const ids = DATA.nodes.map(n => n.id);
  for (let it = 0; it < iters; it++) {{
    for (let i = 0; i < ids.length; i++) {{
      const pi = pos.get(ids[i]), vi = vel.get(ids[i]);
      vi.x += -pi.x * 0.002; vi.y += -pi.y * 0.002;
      for (let j = i + 1; j < ids.length; j++) {{
        const pj = pos.get(ids[j]), vj = vel.get(ids[j]);
        const dx = pi.x - pj.x, dy = pi.y - pj.y;
        const d2 = dx * dx + dy * dy + 25;
        const f = 900 / d2;
        const fx = dx * f * 0.02, fy = dy * f * 0.02;
        vi.x += fx; vi.y += fy; vj.x -= fx; vj.y -= fy;
      }}
    }}
    for (const e of DATA.edges) {{
      const ps = pos.get(e.source), pt = pos.get(e.target);
      if (!ps || !pt) continue;
      const dx = pt.x - ps.x, dy = pt.y - ps.y;
      vel.get(e.source).x += dx * 0.015; vel.get(e.source).y += dy * 0.015;
      vel.get(e.target).x -= dx * 0.015; vel.get(e.target).y -= dy * 0.015;
    }}
    for (const id of ids) {{
      const p = pos.get(id), v = vel.get(id);
      v.x *= 0.82; v.y *= 0.82; p.x += v.x; p.y += v.y;
    }}
  }}
}}

function draw() {{
  const dpr = devicePixelRatio;
  ctx.setTransform(1,0,0,1,0,0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.translate(canvas.width / 2 + cam.x * dpr, canvas.height / 2 + cam.y * dpr);
  ctx.scale(cam.s * dpr, cam.s * dpr);
  ctx.lineWidth = 1;
  for (const e of DATA.edges) {{
    const ps = pos.get(e.source), pt = pos.get(e.target);
    if (!ps || !pt) continue;
    const hi = selected && (e.source === selected || e.target === selected);
    ctx.strokeStyle = hi ? '#58a6ff' : 'rgba(139,152,168,0.22)';
    ctx.beginPath(); ctx.moveTo(ps.x, ps.y); ctx.lineTo(pt.x, pt.y); ctx.stroke();
  }}
  for (const n of DATA.nodes) {{
    const p = pos.get(n.id);
    const isSel = selected === n.id;
    ctx.beginPath();
    ctx.arc(p.x, p.y, isSel ? 8 : 5.5, 0, Math.PI * 2);
    ctx.fillStyle = n.stale ? '#f85149' : colorOf(n.service);
    ctx.fill();
    if (isSel) {{ ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2; ctx.stroke(); }}
    if (isSel || DATA.nodes.length <= 60) {{
      ctx.fillStyle = isSel ? '#ffffff' : 'rgba(230,237,243,0.72)';
      ctx.font = (isSel ? 'bold 11px' : '10px') + ' sans-serif';
      ctx.fillText(n.title.slice(0, 28), p.x + 9, p.y + 3);
    }}
  }}
}}

canvas.onclick = (ev) => {{
  const r = canvas.getBoundingClientRect();
  const wx = (ev.clientX - r.left - r.width / 2 - cam.x) / cam.s;
  const wy = (ev.clientY - r.top - r.height / 2 - cam.y) / cam.s;
  let best = null, bestD = 18 / cam.s;
  for (const n of DATA.nodes) {{
    const p = pos.get(n.id);
    const d = Math.hypot(p.x - wx, p.y - wy);
    if (d < bestD) {{ bestD = d; best = n; }}
  }}
  if (best) {{ selected = best.id; renderList(); renderInspector(best); draw(); }}
}};
canvas.onwheel = (ev) => {{ ev.preventDefault(); cam.s = Math.max(0.2, Math.min(4, cam.s * (ev.deltaY < 0 ? 1.12 : 0.89))); draw(); }};

stepForce(120);
renderList();
resize();
</script>
</body>
</html>
"""
    _write_map_output(root, out_path, page)
    return 0, {'out': str(out_path), 'nodes': len(nodes), 'edges': len(edges), 'health': health}

def main(argv=None):
    ap = argparse.ArgumentParser(prog='gitmark')
    sub = ap.add_subparsers(dest='cmd', required=True)
    for name in ('index', 'search', 'lint', 'secrets', 'query', 'health', 'toc', 'attrs', 'map', 'stamp'):
        p = sub.add_parser(name)
        p.add_argument('root')
        p.add_argument('--db')
        p.add_argument('--json', action='store_true')
    sub.choices['search'].add_argument('query')
    sub.choices['search'].add_argument('--limit', type=int, default=10)
    sub.choices['lint'].add_argument('--baseline')
    sub.choices['lint'].add_argument('--ontology', action='store_true')
    sub.choices['query'].add_argument('conds', nargs='*')
    sub.choices['query'].add_argument('--count-by')
    sub.choices['toc'].add_argument('--write', action='store_true')
    sub.choices['attrs'].add_argument('--write', action='store_true')
    sub.choices['map'].add_argument('-o', '--out')
    sub.choices['stamp'].add_argument('files', nargs='*')
    sub.choices['stamp'].add_argument('--verified', default=None)
    sub.choices['stamp'].add_argument('--stale-after', default='30d')
    sub.choices['stamp'].add_argument('--dry-run', action='store_true')
    args = ap.parse_args(argv)
    if not isinstance(args.root, str) or not args.root.strip() or '\x00' in args.root:
        print(json.dumps({'error': 'invalid_root', 'root': args.root}, ensure_ascii=False))
        return 2
    root = Path(args.root).resolve()
    if not root.exists() or not root.is_dir():
        print(json.dumps({'error': 'root_not_directory', 'root': str(root)}, ensure_ascii=False))
        return 2
    db = db_path(root, args.db)

    try:
        if args.cmd == 'index':
            n = cmd_index(root, db)
            payload = {'indexed_chunks': n, 'db': str(db)}
            code = 0
        elif args.cmd == 'search':
            code, payload = cmd_search(root, db, args.query, args.limit, args.json)
        elif args.cmd == 'lint':
            code, payload = cmd_lint(root, args.baseline, args.json, ontology=args.ontology)
        elif args.cmd == 'secrets':
            code, payload = cmd_secrets(root, args.json)
        elif args.cmd == 'query':
            code, payload = cmd_query(root, args.conds, count_by=args.count_by)
        elif args.cmd == 'health':
            code, payload = cmd_health(root)
        elif args.cmd == 'toc':
            code, payload = cmd_toc(root, write=args.write)
        elif args.cmd == 'attrs':
            code, payload = cmd_attrs(root, write=args.write)
        elif args.cmd == 'map':
            out_p = Path(args.out) if args.out else (root / '.gitmark' / 'docs-map.html')
            code, payload = cmd_map(root, out_p)
        elif args.cmd == 'stamp':
            code, payload = cmd_stamp(
                root,
                args.files,
                args.verified,
                stale_after=args.stale_after,
                dry_run=args.dry_run,
            )
    except ValueError as exc:
        code, payload = 2, {'error': str(exc)}

    # Не-JSON search печатает человекочитаемые строки path:line score snippet;
    # остальные команды машиночитаемы и потому всегда JSON.
    if args.json or args.cmd != "search":
        print(json.dumps(payload, ensure_ascii=False))
    else:
        print(payload.get('text', json.dumps(payload, ensure_ascii=False)))
    return code


if __name__ == '__main__':
    sys.exit(main())
