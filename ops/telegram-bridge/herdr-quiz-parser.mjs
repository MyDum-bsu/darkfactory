import { createHash } from 'node:crypto';

const MAX_SCREEN = 128 * 1024;
const MAX_LINES = 240;
const MAX_TEXT = 4096;
const MAX_OPTIONS = 20;
const CURSORS = new Set(['>', '❯', '›', '→', '▸']);
const FOOTER_TOKENS = new Set(['←', 'Back', '→', 'Next', 'enter', 'Select', 'Submit', 'All', 'esc', 'Skip', '·', '↑/↓', 'Navigate', 'Review']);

function stripSgrOnly(text) {
  return text.replace(/\x1b\[[0-9;]*m/g, '');
}

function unsafeControl(text) {
  return /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(text);
}

function borderOnly(line) {
  const compact = line.replace(/\s/g, '');
  if (compact.length < 3) return false;
  return /^[╭╮╰╯┌┐└┘├┤─━═]+$/.test(compact) && (compact.match(/[─━═]/g) ?? []).length >= 3;
}

function titleRule(line) {
  const compact = line.replace(/\s/g, '');
  return /^[╭┌]?[─━═]*Question[─━═]+[╮┐]?$/.test(compact)
    || /^[╰└]?[─━═]+Question[─━═]*[╯┘]?$/.test(compact);
}

function structuralLine(raw) {
  let line = raw;
  const vertical = line.match(/^(\s*)([│┃|])(.?)/u);
  if (vertical) {
    const edge = vertical[2];
    if (line.trimEnd().endsWith(edge)) {
      line = line.replace(/^\s*[│┃|] ?/u, '').replace(/[│┃|]\s*$/u, '');
    }
  }
  return line;
}

function reviewKeyToken(token) {
  return /^(?:ctrl\+(?:shift\+)?[a-z]|alt\+[a-z]|tab)$/.test(token);
}

function footerParts(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(/\s+·\s+/u);
  if (parts.length < 2) return null;
  let enter = null;
  let escapeKey = null;
  const navigation = [];
  let navigate = false;
  let review = null;
  for (const part of parts) {
    if (/^enter (Select|Submit|Submit All)$/.test(part)) {
      if (enter !== null) return null;
      enter = part.slice('enter '.length);
    } else if (/^esc (Skip|Back)$/.test(part)) {
      if (escapeKey !== null) return null;
      escapeKey = part.slice('esc '.length);
    } else if (part === '↑/↓ Navigate') {
      if (navigate) return null;
      navigate = true;
    } else if (/^(?:ctrl\+(?:shift\+)?[a-z]|alt\+[a-z]|tab) Review$/.test(part)) {
      if (review !== null) return null;
      review = part.slice(0, -' Review'.length);
    } else if (/^(?:← Back|→ Next)$/.test(part)) {
      if (navigation.includes(part)) return null;
      navigation.push(part);
    } else {
      return null;
    }
  }
  if (enter === null || escapeKey === null) return null;
  return { enter, escapeKey, navigation };
}

function mergeWrappedFooters(lines) {
  const merged = [];
  for (let index = 0; index < lines.length; index += 1) {
    let consumed = 0;
    for (const width of [8, 7, 6, 5, 4, 3, 2]) {
      if (index + width > lines.length) continue;
      const pieceLines = lines.slice(index, index + width);
      if (!pieceLines.every(line => /^\s+\S/.test(line))) continue;
      const onlyFooterTokens = line => line.trim().split(/\s+/u).every(token => FOOTER_TOKENS.has(token) || reviewKeyToken(token));
      if (!pieceLines.every(onlyFooterTokens)) continue;
      const combined = pieceLines.map(line => line.trim()).join(' ');
      if (footerParts(combined)) {
        merged.push(`${pieceLines[0].match(/^\s*/)[0]}${combined}`);
        consumed = width;
        break;
      }
    }
    if (consumed > 0) index += consumed - 1;
    else merged.push(lines[index]);
  }
  return merged;
}

function optionMatch(line) {
  const match = /^(?<lead>\s*)(?:(?<cursor>[>❯›→▸]) )?(?<number>[1-9]\d?)\. (?<text>\S.*)$/.exec(line);
  if (!match) return null;
  return {
    number: Number(match.groups.number),
    cursor: Boolean(match.groups.cursor && CURSORS.has(match.groups.cursor)),
    text: match.groups.text.trimEnd(),
  };
}

function malformedNumberLine(line) {
  return /^\s*(?:[>❯›→▸] )?(?:0|0\d+|\d{3,})\.\s/.test(line);
}

function forbiddenOptionControl(line) {
  const option = optionMatch(line);
  if (!option) return false;
  return /(?:^|\s)(?:\[[ xX✓✔]\]|[✓✔☑■□▣])(?:\s|$)/.test(option.text);
}

function agyStatusBarLine(line) {
  return /^\s*esc to cancel(?:\s{2,}\S.*)?\s*$/.test(line);
}

function meaningfulInterior(lines) {
  return lines.filter(line => line.trim().length > 0 && !borderOnly(line));
}

function validateContext(context) {
  const source = context && typeof context === 'object' ? context : {};
  const host = source.host ?? '';
  const address = source.address ?? '';
  const turn = source.turn ?? 0;
  if (typeof host !== 'string' || typeof address !== 'string' || !Number.isSafeInteger(turn) || turn < 0) {
    throw new TypeError('quiz fingerprint context is invalid');
  }
  return { host, address, turn };
}

export function parseAgyQuestionScreen(screenText, context) {
  if (typeof screenText !== 'string' || screenText.length === 0 || screenText.length > MAX_SCREEN || screenText.includes('\0')) return null;
  const normalized = screenText.replace(/\r\n?/g, '\n');
  const withoutSgr = stripSgrOnly(normalized);
  if (unsafeControl(withoutSgr)) return null;
  const rawLines = withoutSgr.split('\n');
  if (rawLines.length > MAX_LINES) return null;
  const lines = mergeWrappedFooters(rawLines.map(structuralLine));
  if (lines.some(line => line.length > 1024)) return null;

  const headers = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^\s*Question\s+(\d+)\/(\d+):\s*(.*?)\s*$/.exec(lines[index]);
    if (!match) continue;
    if (String(Number(match[1])) !== match[1] || String(Number(match[2])) !== match[2]) return null;
    headers.push({ index, questionIndex: Number(match[1]), questionCount: Number(match[2]), firstPrompt: match[3] });
  }
  if (headers.length !== 1) return null;
  const header = headers[0];
  if (!Number.isSafeInteger(header.questionIndex) || !Number.isSafeInteger(header.questionCount)
      || header.questionIndex < 1 || header.questionCount < 1
      || header.questionIndex > header.questionCount || header.questionCount > 9999 || !header.firstPrompt) return null;

  let boundary = false;
  for (let index = Math.max(0, header.index - 4); index < header.index; index += 1) {
    if (titleRule(lines[index])) boundary = true;
    if (lines[index].trim() === 'Question' && index + 1 < header.index && borderOnly(lines[index + 1])) boundary = true;
  }
  if (!boundary) return null;
  if (lines.some(forbiddenOptionControl) || lines.some(line => /\bspace Toggle\b/.test(line))) return null;

  const footers = lines.map((line, index) => ({ index, footer: footerParts(line) })).filter(row => row.footer !== null);
  if (footers.length !== 1) return null;
  const { index: footerIndex, footer } = footers[0];
  if (footerIndex <= header.index) return null;
  if (footer.enter === 'Submit All' && header.questionIndex !== header.questionCount) return null;
  if (footer.navigation.includes('→ Next') && header.questionIndex === header.questionCount) return null;
  if (footer.navigation.includes('← Back') && header.questionIndex === 1) return null;
  const trailing = meaningfulInterior(lines.slice(footerIndex + 1));
  if (trailing.length > 1 || (trailing.length === 1 && !agyStatusBarLine(trailing[0]))) return null;

  const interior = lines.slice(header.index + 1, footerIndex);
  if (interior.some(malformedNumberLine)) return null;
  const answerIndex = interior.findIndex(line => /^\s+Your answer:\s*$/.test(line));
  const writeInActive = answerIndex >= 0;
  if (writeInActive && footer.escapeKey !== 'Back') return null;
  if (!writeInActive && footer.escapeKey !== 'Skip') return null;
  if (writeInActive) {
    const editorLines = interior.slice(answerIndex + 1);
    if (editorLines.length === 0 || editorLines.some(line => line.trim().length > 0 || borderOnly(line))) return null;
  }

  const optionStarts = [];
  for (let index = 0; index < interior.length; index += 1) {
    const option = optionMatch(interior[index]);
    if (option) optionStarts.push({ ...option, index });
  }
  if (optionStarts.length < 1 || optionStarts.length > MAX_OPTIONS) return null;
  for (let position = 0; position < optionStarts.length; position += 1) {
    if (optionStarts[position].number !== position + 1) return null;
  }
  if (new Set(optionStarts.map(option => option.text)).size !== optionStarts.length) return null;
  const cursorCount = optionStarts.filter(option => option.cursor).length;
  if (cursorCount !== 1) return null;

  let writeInIndex = null;
  const options = [];
  for (let position = 0; position < optionStarts.length; position += 1) {
    const start = optionStarts[position];
    const end = position + 1 < optionStarts.length ? optionStarts[position + 1].index : interior.length;
    const parts = [start.text.trimEnd()];
    for (let index = start.index + 1; index < end; index += 1) {
      const line = interior[index];
      if (line.trim().length === 0 || borderOnly(line) || /^\s+Your answer:\s*$/.test(line)) continue;
      if (optionMatch(line) || footerParts(line) || malformedNumberLine(line)) return null;
      parts.push(line.trim());
    }
    const text = parts.filter(part => part.length > 0).join('\n');
    if (text.length === 0 || text.length > MAX_TEXT) return null;
    if (start.text === 'Write-in...') writeInIndex = start.number;
    options.push(text);
  }
  if (writeInIndex !== null && writeInIndex !== optionStarts.length) return null;
  if (writeInActive && writeInIndex === null) return null;
  if (writeInActive && (!optionStarts[writeInIndex - 1]?.cursor || footer.enter === 'Select')) return null;
  if (writeInActive) {
    const writeInStart = optionStarts[writeInIndex - 1].index;
    if (answerIndex <= writeInStart) return null;
    const between = interior.slice(writeInStart + 1, answerIndex);
    if (between.some(line => line.trim().length > 0 && !borderOnly(line))) return null;
  }

  const promptParts = [header.firstPrompt.trimEnd()];
  for (let index = 0; index < optionStarts[0].index; index += 1) {
    const line = interior[index];
    if (line.trim().length === 0 || borderOnly(line)) continue;
    promptParts.push(line.trim());
  }
  const questionPrompt = promptParts.filter(part => part.length > 0).join('\n');
  if (!questionPrompt || questionPrompt.length > MAX_TEXT) return null;

  const { host, address, turn } = validateContext(context);
  const quizFingerprint = createHash('sha256')
    .update([host, address, turn, questionPrompt, ...options].join('|'))
    .digest('hex');
  return {
    questionIndex: header.questionIndex,
    questionCount: header.questionCount,
    questionPrompt,
    options,
    writeInIndex,
    selectedIndex: writeInActive ? null : optionStarts.find(option => option.cursor).number,
    quizFingerprint,
    writeInActive,
  };
}
