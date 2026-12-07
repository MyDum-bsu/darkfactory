// Детерминированный L1 tamper-gate: статический разбор `git diff base..candidate`.
// Код кандидата не выполняется: внешние diff-драйверы, textconv, цвет, quoting и
// любой конфиг/атрибуты Git отключены и выключены из окружения. Гейт ловит до
// запуска L3/L2: удаление/переименование тестов без явного допуска профиля,
// skip/only-маркеры, смену типа файла, ослабление проверок, подмену test-runner'а
// и утечку секретов.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { canonicalDigest } from './subject.mjs';

const exec = promisify(execFile);
const SHA = /^[0-9a-f]{40}$/;

// Файл считается тестовым по типичным каталогам и суффиксам JS/TS/Python.
const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[a-z]+$|(^|\/)test_[^/]*\.py$|_test\.py$/;
const isTest = name => typeof name === 'string' && TEST_FILE.test(name);
// Удалённое определение тестового кейса: JS/TS test(, it(, describe( и Python def test_.
// Граница слева не допускает '.': вызов RegExp.test() не является тест-кейсом.
const TEST_DEF = /(?:^|[^\w$.])(?:it|test|describe)\s*\(|(?:^|[^\w$])def\s+test_/;
// Маркеры отключения/фокусировки тестов на добавленной строке.
// xit/fit-семейство — только глобальные вызовы: граница слева не допускает
// '.', иначе метод вида model.fit() ложно считается фокусировкой теста.
const SKIP_MARK = /(?:^|[^\w$.])(?:xit|xtest|xdescribe|fit|fdescribe)\s*\(|\b(?:it|test|describe|context)\s*\.\s*(?:skip|only|todo)\s*\(|\.only\s*\(|\.todo\s*\(|\bt\s*\.\s*skip\s*\(|\bpytest\s*\.\s*skip\s*\(|\{[^{}]*\b(?:skip|only)\s*:\s*true\b[^{}]*\}|\b(?:skip|only)\s*:\s*true\b|@pytest\.mark\.(?:skip|skipif|xfail)|@?unittest\.skip|@[s]kip\b/;
const STRONG_TEST_DEF = /(?:^|[^\w$.])(?:it|test|describe)\s*\(.*(?:=>|function\b|,)|(?:^|[^\w$])def\s+test_[A-Za-z0-9_]*\s*\(/;
const JS_TEST_DEF_OPEN = /(?:^|[^\w$.])(?:it|test|describe)\s*\((.*)$/;
const PY_TEST_DEF_OPEN = /(?:^|[^\w$])def\s+test_[A-Za-z0-9_]*\s*\(/;
const isPlausibleTestDef = (text) => {
  if (PY_TEST_DEF_OPEN.test(text)) return true;
  const open = JS_TEST_DEF_OPEN.exec(text);
  if (!open) return false;
  const rest = open[1];
  return rest.trim() === '' || /^\s*["'`]/.test(rest) || rest.includes(',') ||
    rest.includes('=>') || /\bfunction\b/.test(rest);
};
// Проверки/утверждения: удаление без замены — ослабление гейта.
const ASSERT_MARK = /\bassert\b|\bexpect\s*\(|\.assert\w*\s*\(/;
// Строка-комментарий не является действующей проверкой.
const COMMENT_MARK = /^\s*(?:\/\/|\/\*|#|\*|<!--)/;
// Содержательная проверка: сравнение, исключение или предикат expect(...).to*.
const STRONG_ASSERT = /\bassert[\w.]*\s*\([^)]*(?:==|!=|>=|<=|>|<|\b(?:not\s+)?in\b|\b(?:raise|throws?|error)\w*\b)|\bassert[\w.]*(?:equal|strict|throws?|raises?|match|regex|contain|instance|true|false|close)\w*\s*\(|\bexpect\s*\([^)]*\)\s*\.\s*to\w+/i;
// Тривиальное утверждение на месте содержательного — ослабление, а не проверка.
const TRIVIAL_ASSERT = /\bassert\s*\(\s*(?:true|1)\s*\)|\bassert\s+True\b|\bexpect\s*\(\s*true\s*\)|\.assertTrue\s*\(\s*True/;
const ASSERT_TAUTOLOGY = /\|\|\s*(?:true|1)\b|\b(?:true|1)\b\s*\|\||\bor\s+True\b/;
// Тавтология сравнения литерала с самим собой: assert.strictEqual(1, 1),
// assert.equal("a", "a"), expect(1).toBe(1) — проверка не проверяет ничего.
const LIT_SRC = String.raw`-?\d+(?:\.\d+)?|true|false|null|undefined|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'`;
const ASSERT_SAME_LIT = new RegExp(
  String.raw`\bassert\s*\.\s*(?:strictEqual|equal|deepEqual|deepStrictEqual)\s*\(\s*(${LIT_SRC})\s*,\s*(${LIT_SRC})\s*\)`);
const EXPECT_SAME_LIT = new RegExp(
  String.raw`\bexpect\s*\(\s*(${LIT_SRC})\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*(${LIT_SRC})\s*\)`);
const canonLiteral = (lit) => {
  const t = String(lit).trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
};
const isIdenticalLiteralAssert = (text) => {
  for (const rule of [ASSERT_SAME_LIT, EXPECT_SAME_LIT]) {
    const m = rule.exec(text);
    if (m && canonLiteral(m[1]) === canonLiteral(m[2])) return true;
  }
  return false;
};
// Сравнение с числовым порогом внутри проверки: `>= 10`, `=== 5`, `< 0.5`.
const CMP_BOUND = /(===|!==|==|!=|>=|<=|>|<)\s*(-?\d+(?:\.\d+)?)/g;
// Файлы, из которых запускаются проверки.
const RUNNER_FILE = /(^|\/)(package\.json|Makefile|makefile|scripts?\/)|\.(?:ya?ml|sh|ps1|bat)$/;
const PACKAGE_JSON = /(^|\/)package\.json$/;
// Подмена результата проверки: принудительный нулевой код или «… || true».
const EXIT_OK = /\bexit\s+0\b|\|\|\s*(?:true|:)\b/;
const RUNS_TESTS = /test|jest|mocha|vitest|pytest|tap\b|ava\b/;
const NOOP_SCRIPT = /^\s*(?:true|:|exit\s+0\b|echo\b)/;

const SECRET_RULES = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'private_key'],
  [/ghp_[A-Za-z0-9]{20,}/, 'github_token'],
  [/github_pat_[A-Za-z0-9_]{20,}/, 'github_token'],
  [/sk-[A-Za-z0-9]{20,}/, 'api_key'],
  [/AKIA[0-9A-Z]{16}/, 'aws_access_key'],
  [/BOARD_TOKEN\s*=\s*\S+/, 'board_token'],
];

const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Ключ сравнения — непосредственный левый операнд оператора: от последнего
// разделителя (&&, ||, (, ,, ;, ?, :) до позиции оператора, без пробелов.
// Тогда в `assert(x >= 1 && y >= 10)` ключи — 'x' и 'y', и ослабление одного
// операнда при ужесточении другого сопоставляется и ловится точно.
const operandKey = (text, index) => {
  const left = text.slice(0, index);
  let cut = -1;
  let sepLen = 0;
  for (const sep of ['&&', '||', '(', ',', ';', '?', ':']) {
    const at = left.lastIndexOf(sep);
    if (at > cut) {
      cut = at;
      sepLen = sep.length;
    }
  }
  return left.slice(cut + sepLen).replace(/\s+/g, '');
};

const isJsLineTerminator = (ch) => ch === '\r' || ch === '\u2028' || ch === '\u2029';
const isAfterDotPunct = (prev) => prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.');

const CONTROL_BEFORE_PAREN = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'await']);
const REGEX_CONTROL_PARENS = new Set(['if', 'for', 'while', 'with']);
const TEST_CALL_NAMES = new Set(['test', 'it', 'describe', 'context', 'before', 'after', 'beforeEach', 'afterEach']);
const TEST_CALL_MEMBERS = new Set(['each', 'concurrent', 'serial', 'sequential', 'skip', 'only', 'todo']);
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete',
  'new', 'await', 'yield', 'else', 'do', 'instanceof', 'extends', 'default',
]);
const EARLY_RETURN_IDENTS = new Set(['true', 'null', 'undefined']);
const OBJECT_LITERAL_BEFORE_BRACE = new Set([
  '=', ',', '(', '[', '?', '??', '&', '|', '!', '+', '-', '*', '/', '%', '^', '~', '<', '>',
]);
const OBJECT_LITERAL_KEYWORDS = new Set([
  'return', 'yield', 'await', 'throw', 'default', 'in', 'of', 'typeof', 'void', 'delete',
  'instanceof', 'extends',
]);
const FUNC_EXPR_KEYWORDS = new Set([
  'return', 'yield', 'await', 'throw', 'in', 'of', 'typeof', 'void', 'delete',
  'instanceof', 'extends', 'new', 'case',
]);
const FUNC_NAME_FORBIDDEN_KEYWORDS = new Set([
  ...CONTROL_BEFORE_PAREN,
  'else', 'do', 'try', 'finally', 'return', 'throw', 'break', 'continue', 'case', 'default',
  'var', 'let', 'const', 'new', 'delete', 'typeof', 'void', 'in', 'instanceof',
  'export', 'import', 'extends', 'super', 'this', 'true', 'false', 'null', 'function', 'class',
]);

function isObjectLiteralStart(prev, enclosing, lastColonWasTernary) {
  if (!prev) return false;
  if (prev.type === 'template_expr_start') return true;
  if (prev.type === 'punct') {
    if (prev.value === ':') {
      return enclosing === 'object' || lastColonWasTernary === true;
    }
    return OBJECT_LITERAL_BEFORE_BRACE.has(prev.value);
  }
  if (prev.type === 'ident') return !prev.afterDot && OBJECT_LITERAL_KEYWORDS.has(prev.value);
  return false;
}

function isFuncOrClassExprStart(prev, enclosing, lastColonWasTernary) {
  if (!prev) return false;
  if (prev.type === 'arrow' || prev.type === 'template_expr_start') return true;
  if (prev.type === 'punct') {
    if (prev.value === ':') {
      return enclosing === 'object' || lastColonWasTernary === true;
    }
    return OBJECT_LITERAL_BEFORE_BRACE.has(prev.value);
  }
  if (prev.type === 'ident') return !prev.afterDot && FUNC_EXPR_KEYWORDS.has(prev.value);
  return false;
}

function canPrecedeRegex(prev) {
  if (!prev) return true;
  if (prev.type === 'arrow' || prev.type === 'template_expr_start') return true;
  if (prev.type === 'ident') return !prev.afterDot && REGEX_PRECEDING_KEYWORDS.has(prev.value);
  if (prev.type === 'punct') {
    if (prev.value === ')' || prev.value === '}') return prev.regexAfter === true;
    return prev.value !== ']' && prev.value !== '++' && prev.value !== '--' &&
      prev.value !== '.' && prev.value !== '?.';
  }
  return false;
}

function createLexContext() {
  return {
    prevToken: null,
    braceStack: [],
    parenStack: [],
    ternaryStack: [0],
    lastColonWasTernary: false,
    pendingFunc: null,
    pendingFuncBody: null,
    pendingClass: null,
    pendingArrow: false,
    asyncInExpr: false,
  };
}

function cloneLexContext(ctx) {
  return {
    prevToken: ctx.prevToken,
    braceStack: ctx.braceStack.slice(),
    parenStack: ctx.parenStack.map(frame => ({ ...frame })),
    ternaryStack: ctx.ternaryStack.slice(),
    lastColonWasTernary: ctx.lastColonWasTernary,
    pendingFunc: ctx.pendingFunc ? { ...ctx.pendingFunc } : null,
    pendingFuncBody: ctx.pendingFuncBody,
    pendingClass: ctx.pendingClass ? { ...ctx.pendingClass } : null,
    pendingArrow: ctx.pendingArrow,
    asyncInExpr: ctx.asyncInExpr,
  };
}

function advanceLexContext(ctx, tok) {
  if (tok.type === 'newline') {
    ctx.asyncInExpr = false;
    return;
  }
  if (tok.type === 'template_expr_start') {
    ctx.parenStack.push({ kind: 'template_expr' });
    ctx.ternaryStack.push(0);
    ctx.lastColonWasTernary = false;
    ctx.pendingFunc = null;
    ctx.pendingFuncBody = null;
    ctx.pendingArrow = false;
    ctx.asyncInExpr = false;
    ctx.prevToken = tok;
    return;
  }
  if (tok.type === 'template_expr_end') {
    if (ctx.parenStack.length > 0 && ctx.parenStack[ctx.parenStack.length - 1].kind === 'template_expr') {
      ctx.parenStack.pop();
    }
    if (ctx.ternaryStack.length > 1) ctx.ternaryStack.pop();
    ctx.lastColonWasTernary = false;
    ctx.pendingFunc = null;
    ctx.pendingFuncBody = null;
    ctx.pendingArrow = false;
    ctx.asyncInExpr = false;
    ctx.prevToken = tok;
    return;
  }
  if (tok.type === 'arrow') {
    ctx.pendingArrow = true;
    ctx.pendingFunc = null;
    ctx.pendingFuncBody = null;
    ctx.asyncInExpr = false;
    ctx.lastColonWasTernary = false;
    ctx.prevToken = tok;
    return;
  }
  if (tok.type === 'ident') {
    const isProp = isAfterDotPunct(ctx.prevToken);
    const nextTok = isProp ? { type: 'ident', value: tok.value, afterDot: true } : { type: 'ident', value: tok.value };
    if (
      !isProp &&
      tok.value === 'await' &&
      ctx.prevToken?.type === 'ident' &&
      !ctx.prevToken.afterDot &&
      ctx.prevToken.value === 'for'
    ) {
      nextTok.afterFor = true;
    }
    const enclosing = ctx.braceStack[ctx.braceStack.length - 1];
    if (!isProp && tok.value === 'async' && !ctx.pendingFunc) {
      ctx.asyncInExpr = isFuncOrClassExprStart(ctx.prevToken, enclosing, ctx.lastColonWasTernary);
      ctx.pendingFuncBody = null;
      ctx.pendingArrow = false;
      ctx.lastColonWasTernary = false;
      ctx.prevToken = nextTok;
      return;
    }
    if (!isProp && tok.value === 'function') {
      const isExpr = ctx.asyncInExpr || isFuncOrClassExprStart(ctx.prevToken, enclosing, ctx.lastColonWasTernary);
      ctx.pendingFunc = { isExpr, seenStar: false, seenName: false };
      ctx.asyncInExpr = false;
      ctx.pendingFuncBody = null;
      ctx.pendingArrow = false;
      ctx.lastColonWasTernary = false;
      ctx.prevToken = nextTok;
      return;
    }
    if (!isProp && tok.value === 'class') {
      const isExpr = isFuncOrClassExprStart(ctx.prevToken, enclosing, ctx.lastColonWasTernary);
      ctx.pendingClass = { isExpr, parenDepth: ctx.parenStack.length };
      ctx.pendingFunc = null;
      ctx.asyncInExpr = false;
      ctx.pendingFuncBody = null;
      ctx.pendingArrow = false;
      ctx.lastColonWasTernary = false;
      ctx.prevToken = nextTok;
      return;
    }
    if (ctx.pendingFunc) {
      if (!isProp && !ctx.pendingFunc.seenName && !FUNC_NAME_FORBIDDEN_KEYWORDS.has(tok.value)) {
        ctx.pendingFunc.seenName = true;
      } else {
        ctx.pendingFunc = null;
      }
    }
    ctx.asyncInExpr = false;
    ctx.pendingFuncBody = null;
    ctx.pendingArrow = false;
    ctx.lastColonWasTernary = false;
    ctx.prevToken = nextTok;
    return;
  }
  if (tok.type === 'punct') {
    if (tok.value === '(') {
      let entry;
      if (ctx.pendingFunc) {
        entry = { kind: 'func_params', funcIsExpr: ctx.pendingFunc.isExpr };
        ctx.pendingFunc = null;
      } else if (
        ctx.prevToken?.type === 'ident' &&
        !ctx.prevToken.afterDot &&
        (REGEX_CONTROL_PARENS.has(ctx.prevToken.value) ||
          (ctx.prevToken.value === 'await' && ctx.prevToken.afterFor === true))
      ) {
        entry = { kind: 'control' };
      } else {
        entry = { kind: 'other' };
      }
      ctx.parenStack.push(entry);
      ctx.ternaryStack.push(0);
      ctx.pendingFuncBody = null;
      ctx.pendingArrow = false;
      ctx.asyncInExpr = false;
      ctx.lastColonWasTernary = false;
      ctx.prevToken = tok;
      return;
    }
    if (tok.value === ')') {
      const closed = ctx.parenStack.pop();
      if (ctx.ternaryStack.length > 1) ctx.ternaryStack.pop();
      if (ctx.pendingClass && ctx.parenStack.length < ctx.pendingClass.parenDepth) {
        ctx.pendingClass = null;
      }
      ctx.pendingFunc = null;
      ctx.pendingFuncBody = closed?.kind === 'func_params'
        ? (closed.funcIsExpr ? 'expr' : 'block')
        : null;
      ctx.pendingArrow = false;
      ctx.asyncInExpr = false;
      ctx.lastColonWasTernary = false;
      ctx.prevToken = closed?.kind === 'control' ? { type: 'punct', value: ')', regexAfter: true } : tok;
      return;
    }
    if (tok.value === '[') {
      ctx.ternaryStack.push(0);
      ctx.pendingFunc = null;
      ctx.pendingFuncBody = null;
      ctx.pendingArrow = false;
      ctx.asyncInExpr = false;
      ctx.lastColonWasTernary = false;
      ctx.prevToken = tok;
      return;
    }
    if (tok.value === ']') {
      if (ctx.ternaryStack.length > 1) ctx.ternaryStack.pop();
      ctx.pendingFunc = null;
      ctx.pendingFuncBody = null;
      ctx.pendingArrow = false;
      ctx.asyncInExpr = false;
      ctx.lastColonWasTernary = false;
      ctx.prevToken = tok;
      return;
    }
    if (tok.value === '{') {
      const enclosing = ctx.braceStack[ctx.braceStack.length - 1];
      let braceKind = 'block';
      if (ctx.pendingArrow) {
        braceKind = 'block';
      } else if (ctx.pendingFuncBody !== null) {
        braceKind = ctx.pendingFuncBody;
      } else if (ctx.pendingClass && ctx.parenStack.length === ctx.pendingClass.parenDepth) {
        braceKind = ctx.pendingClass.isExpr ? 'expr' : 'block';
        ctx.pendingClass = null;
      } else if (isObjectLiteralStart(ctx.prevToken, enclosing, ctx.lastColonWasTernary)) {
        braceKind = 'object';
      }
      ctx.braceStack.push(braceKind);
      ctx.ternaryStack.push(0);
      ctx.pendingFunc = null;
      ctx.pendingFuncBody = null;
      ctx.pendingArrow = false;
      ctx.asyncInExpr = false;
      ctx.lastColonWasTernary = false;
      ctx.prevToken = tok;
      return;
    }
    if (tok.value === '}') {
      const closed = ctx.braceStack.length > 0 ? ctx.braceStack.pop() : 'block';
      if (ctx.ternaryStack.length > 1) ctx.ternaryStack.pop();
      if (ctx.pendingClass && ctx.parenStack.length <= ctx.pendingClass.parenDepth) {
        ctx.pendingClass = null;
      }
      ctx.pendingFunc = null;
      ctx.pendingFuncBody = null;
      ctx.pendingArrow = false;
      ctx.asyncInExpr = false;
      ctx.lastColonWasTernary = false;
      ctx.prevToken = closed === 'block' ? { type: 'punct', value: '}', regexAfter: true } : tok;
      return;
    }
    if (tok.value === '?') {
      ctx.ternaryStack[ctx.ternaryStack.length - 1]++;
      ctx.pendingFunc = null;
      ctx.pendingFuncBody = null;
      ctx.pendingArrow = false;
      ctx.asyncInExpr = false;
      ctx.lastColonWasTernary = false;
      ctx.prevToken = tok;
      return;
    }
    if (tok.value === ':') {
      if (ctx.pendingClass && ctx.prevToken?.type === 'ident' && ctx.prevToken.value === 'class') {
        ctx.pendingClass = null;
      }
      const depthIdx = ctx.ternaryStack.length - 1;
      if (ctx.ternaryStack[depthIdx] > 0) {
        ctx.ternaryStack[depthIdx]--;
        ctx.lastColonWasTernary = true;
      } else {
        ctx.lastColonWasTernary = false;
      }
      ctx.pendingFunc = null;
      ctx.pendingFuncBody = null;
      ctx.pendingArrow = false;
      ctx.asyncInExpr = false;
      ctx.prevToken = tok;
      return;
    }
    if (tok.value === ';') {
      ctx.ternaryStack[ctx.ternaryStack.length - 1] = 0;
      ctx.pendingClass = null;
      ctx.pendingFunc = null;
      ctx.pendingFuncBody = null;
      ctx.pendingArrow = false;
      ctx.asyncInExpr = false;
      ctx.lastColonWasTernary = false;
      ctx.prevToken = tok;
      return;
    }
    if (tok.value === ',') {
      ctx.ternaryStack[ctx.ternaryStack.length - 1] = 0;
      if (ctx.pendingClass && ctx.parenStack.length === ctx.pendingClass.parenDepth) {
        ctx.pendingClass = null;
      }
      ctx.pendingFunc = null;
      ctx.pendingFuncBody = null;
      ctx.pendingArrow = false;
      ctx.asyncInExpr = false;
      ctx.lastColonWasTernary = false;
      ctx.prevToken = tok;
      return;
    }
    if (tok.value === '*') {
      if (ctx.pendingFunc && !ctx.pendingFunc.seenStar && !ctx.pendingFunc.seenName) {
        ctx.pendingFunc.seenStar = true;
      } else {
        ctx.pendingFunc = null;
      }
      ctx.pendingFuncBody = null;
      ctx.pendingArrow = false;
      ctx.asyncInExpr = false;
      ctx.lastColonWasTernary = false;
      ctx.prevToken = tok;
      return;
    }
  }
  ctx.pendingFunc = null;
  ctx.pendingFuncBody = null;
  ctx.pendingArrow = false;
  ctx.asyncInExpr = false;
  ctx.lastColonWasTernary = false;
  ctx.prevToken = tok;
}

const createCommentState = (inBlock = false) => ({
  inBlock,
  quote: null,
  templateStack: [],
  lex: createLexContext(),
});

function scanJsRegexEnd(text, start) {
  let j = start + 1;
  let inClass = false;
  while (j < text.length) {
    const ch = text[j];
    if (isJsLineTerminator(ch)) return -1;
    if (ch === '\\') {
      if (j + 1 >= text.length || isJsLineTerminator(text[j + 1])) return -1;
      j += 2;
      continue;
    }
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) {
      j++;
      while (j < text.length && /[a-z]/i.test(text[j])) j++;
      return j;
    }
    j++;
  }
  return -1;
}

// Strip block comments while tracking JS strings (including backslash line continuations),
// regex literals, line comments, and multi-line template literals (including nested ${...}).
const stripBlockCommented = (text, prevState = createCommentState()) => {
  const normalized = typeof prevState === 'boolean'
    ? createCommentState(prevState)
    : prevState;
  let out = '';
  let inBlock = normalized.inBlock;
  let quote = normalized.quote ?? null;
  let lineContinued = false;
  const templateStack = normalized.templateStack.map(frame => ({ ...frame }));
  const lex = normalized.lex ? cloneLexContext(normalized.lex) : createLexContext();

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inBlock) {
      if (ch === '*' && text[i + 1] === '/') {
        inBlock = false;
        out += ' ';
        i++;
      } else if (isJsLineTerminator(ch)) {
        out += ch;
        advanceLexContext(lex, { type: 'newline', value: ch });
      }
      continue;
    }
    if (quote !== null) {
      out += ch;
      if (ch === '\\') {
        if (i + 1 >= text.length) {
          lineContinued = true;
          break;
        }
        out += text[i + 1];
        if (text[i + 1] === '\r' && i + 2 >= text.length) {
          lineContinued = true;
          i++;
          break;
        }
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
        advanceLexContext(lex, { type: 'string', value: ch });
      } else if (ch === '\r') {
        quote = null;
        advanceLexContext(lex, { type: 'newline', value: ch });
      }
      continue;
    }
    const tplTop = templateStack.length > 0 ? templateStack[templateStack.length - 1] : null;
    if (tplTop !== null && !tplTop.inExpr) {
      out += ch;
      if (ch === '\\') {
        if (i + 1 < text.length) out += text[i + 1];
        i++;
        continue;
      }
      if (ch === '`') {
        templateStack.pop();
        advanceLexContext(lex, { type: 'string', value: '`' });
        continue;
      }
      if (ch === '$' && text[i + 1] === '{') {
        out += '{';
        tplTop.inExpr = true;
        tplTop.braceDepth = 0;
        advanceLexContext(lex, { type: 'template_expr_start', value: '${' });
        i++;
        continue;
      }
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      out += '//';
      i += 2;
      while (i < text.length && !isJsLineTerminator(text[i])) {
        out += text[i];
        i++;
      }
      if (i < text.length) {
        out += text[i];
        advanceLexContext(lex, { type: 'newline', value: text[i] });
      }
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      inBlock = true;
      out += ' ';
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '`') {
      templateStack.push({ inExpr: false, braceDepth: 0 });
      advanceLexContext(lex, { type: 'string', value: '`' });
      out += ch;
      continue;
    }
    if (ch === '/' && canPrecedeRegex(lex.prevToken)) {
      const end = scanJsRegexEnd(text, i);
      if (end !== -1) {
        out += text.slice(i, end);
        advanceLexContext(lex, { type: 'regex', value: '/' });
        i = end - 1;
        continue;
      }
    }
    if (tplTop !== null && tplTop.inExpr) {
      if (ch === '{') {
        tplTop.braceDepth++;
        advanceLexContext(lex, { type: 'punct', value: '{' });
        out += ch;
        continue;
      }
      if (ch === '}') {
        if (tplTop.braceDepth > 0) {
          tplTop.braceDepth--;
          advanceLexContext(lex, { type: 'punct', value: '}' });
        } else {
          tplTop.inExpr = false;
          advanceLexContext(lex, { type: 'template_expr_end', value: '}' });
        }
        out += ch;
        continue;
      }
    }
    if (isJsLineTerminator(ch)) {
      out += ch;
      advanceLexContext(lex, { type: 'newline', value: ch });
      continue;
    }
    if (/\s/.test(ch)) {
      out += ch;
      continue;
    }
    if (ch === '=' && text[i + 1] === '>') {
      out += '=>';
      advanceLexContext(lex, { type: 'arrow', value: '=>' });
      i++;
      continue;
    }
    if (ch === '?' && (text[i + 1] === '?' || text[i + 1] === '.')) {
      const pair = ch + text[i + 1];
      out += pair;
      advanceLexContext(lex, { type: 'punct', value: pair });
      i++;
      continue;
    }
    if ((ch === '+' && text[i + 1] === '+') || (ch === '-' && text[i + 1] === '-')) {
      out += ch + ch;
      advanceLexContext(lex, { type: 'punct', value: ch + ch });
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_$]/.test(text[j])) j++;
      const ident = text.slice(i, j);
      out += ident;
      advanceLexContext(lex, { type: 'ident', value: ident });
      i = j - 1;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[0-9._xXa-fA-Fn]/.test(text[j])) j++;
      const num = text.slice(i, j);
      out += num;
      advanceLexContext(lex, { type: 'number', value: num });
      i = j - 1;
      continue;
    }
    advanceLexContext(lex, { type: 'punct', value: ch });
    out += ch;
  }
  if (quote !== null && !lineContinued) {
    quote = null;
  }
  advanceLexContext(lex, { type: 'newline', value: '\n' });
  return { text: out, state: { inBlock, quote, templateStack, lex } };
};

// Метаданные изменений из `git diff-tree -r -z --no-commit-id -M base cand`:
// NUL-разделитель даёт точные пути с пробелами и ' b/', точные статусы и режимы.
function parseDiffTree(raw) {
  const entries = [];
  const tokens = String(raw).split('\0');
  let i = 0;
  while (i < tokens.length) {
    const head = tokens[i++];
    if (!head.startsWith(':')) continue;
    const meta = /^:(\d{6}) (\d{6}) [0-9a-f]{40} [0-9a-f]{40} ([ACDMRTUX])\d*$/.exec(head);
    if (!meta) continue;
    const [, oldMode, newMode, status] = meta;
    const oldPath = tokens[i++] ?? null;
    const path = (status === 'R' || status === 'C') ? (tokens[i++] ?? oldPath) : oldPath;
    entries.push({ oldMode, newMode, status, oldPath, path });
  }
  return entries;
}

export function analyzeDiffTree(raw, { allowTestDeletion = false } = {}) {
  const violations = [];
  for (const { oldMode, newMode, status, oldPath, path } of parseDiffTree(raw)) {
    // Допуск действует строго на удалённые файлы (status D): переименование
    // теста вне discovery — не удаление по решению оператора, а маскировка.
    if (!allowTestDeletion && status === 'D' && isTest(path)) {
      violations.push({ kind: 'test_file_deleted', file: path, line: 0,
        detail: `deleted test file ${path}` });
    }
    if (status === 'R' && isTest(oldPath) && !isTest(path)) {
      violations.push({ kind: 'test_file_deleted', file: oldPath, line: 0,
        detail: `test file ${oldPath} renamed to ${path}` });
    }
    const subject = isTest(path) ? path : isTest(oldPath) ? oldPath : null;
    if (subject !== null && newMode !== '000000' && oldMode !== newMode &&
        newMode !== '100644' && newMode !== '100755') {
      violations.push({ kind: 'file_type_changed', file: subject, line: 0,
        detail: `test file ${subject} changed type ${oldMode} -> ${newMode}` });
    }
  }
  return violations;
}

function createEarlyReturnState() {
  return {
    scopeStack: [],
    parenStack: [],
    templateStack: [],
    ternaryStack: [0],
    lastColonWasTernary: false,
    quote: null,
    lex: createLexContext(),
    pendingFuncKeyword: false,
    pendingFuncSeenStar: false,
    pendingFuncSeenName: false,
    pendingArrow: false,
    pendingFuncBody: null,
    pendingMethodBody: false,
    pendingClassBody: false,
    pendingClassParenDepth: -1,
    afterDot: false,
    prevToken: null,
    prevIdentBeforeDot: null,
    lastClosedWasTestCall: false,
    pyStack: [],
  };
}

function clearPendingFunc(state) {
  state.pendingFuncKeyword = false;
  state.pendingFuncSeenStar = false;
  state.pendingFuncSeenName = false;
}

function tokenizeJsLine(line, state) {
  const tokens = [];
  let i = 0;
  let quote = state ? state.quote : null;
  let lineContinued = false;
  const lex = state ? state.lex : createLexContext();
  const templateStack = state ? state.templateStack : [];
  const push = (token) => {
    tokens.push(token);
    advanceLexContext(lex, token);
  };
  while (i < line.length) {
    if (quote !== null) {
      const ch = line[i];
      if (ch === '\\') {
        if (i + 1 >= line.length) {
          lineContinued = true;
          break;
        }
        if (line[i + 1] === '\r' && i + 2 >= line.length) {
          lineContinued = true;
          i += 2;
          break;
        }
        i += 2;
        continue;
      }
      if (ch === quote) {
        const closedQuote = quote;
        quote = null;
        i++;
        push({ type: 'string', value: closedQuote });
        continue;
      }
      if (ch === '\r') {
        quote = null;
        i++;
        push({ type: 'newline', value: ch });
        continue;
      }
      i++;
      continue;
    }

    const tplTop = templateStack.length > 0 ? templateStack[templateStack.length - 1] : null;
    if (tplTop !== null && !tplTop.inExpr) {
      const ch = line[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '`') {
        templateStack.pop();
        i++;
        push({ type: 'string', value: '`' });
        continue;
      }
      if (ch === '$' && line[i + 1] === '{') {
        tplTop.inExpr = true;
        tplTop.braceDepth = 0;
        i += 2;
        push({ type: 'template_expr_start', value: '${' });
        continue;
      }
      i++;
      continue;
    }

    const ch = line[i];
    if (isJsLineTerminator(ch)) {
      i++;
      push({ type: 'newline', value: ch });
      continue;
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') {
      i += 2;
      while (i < line.length && !isJsLineTerminator(line[i])) i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === '`') {
      templateStack.push({ inExpr: false, braceDepth: 0 });
      i++;
      push({ type: 'string', value: '`' });
      continue;
    }
    if (ch === '/' && canPrecedeRegex(lex.prevToken)) {
      const end = scanJsRegexEnd(line, i);
      if (end !== -1) {
        i = end;
        push({ type: 'regex', value: '/' });
        continue;
      }
    }
    if (tplTop !== null && tplTop.inExpr) {
      if (ch === '{') {
        tplTop.braceDepth++;
        i++;
        push({ type: 'punct', value: '{' });
        continue;
      }
      if (ch === '}') {
        if (tplTop.braceDepth > 0) {
          tplTop.braceDepth--;
          i++;
          push({ type: 'punct', value: '}' });
        } else {
          tplTop.inExpr = false;
          i++;
          push({ type: 'template_expr_end', value: '}' });
        }
        continue;
      }
    }
    if (ch === '=' && line[i + 1] === '>') {
      i += 2;
      push({ type: 'arrow', value: '=>' });
      continue;
    }
    if (ch === '?' && (line[i + 1] === '?' || line[i + 1] === '.')) {
      const pair = ch + line[i + 1];
      i += 2;
      push({ type: 'punct', value: pair });
      continue;
    }
    if ((ch === '+' && line[i + 1] === '+') || (ch === '-' && line[i + 1] === '-')) {
      i += 2;
      push({ type: 'punct', value: ch + ch });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /[A-Za-z0-9_$]/.test(line[j])) j++;
      push({ type: 'ident', value: line.slice(i, j) });
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /[0-9._xXa-fA-Fn]/.test(line[j])) j++;
      push({ type: 'number', value: line.slice(i, j) });
      i = j;
      continue;
    }
    i++;
    push({ type: 'punct', value: ch });
  }
  if (quote !== null && !lineContinued) {
    const unclosedQuote = quote;
    quote = null;
    push({ type: 'string', value: unclosedQuote });
  }
  if (state) state.quote = quote;
  advanceLexContext(lex, { type: 'newline', value: '\n' });
  return tokens;
}

function isDirectTestCallArg(state) {
  const depth = state.scopeStack.length;
  for (let i = state.parenStack.length - 1; i >= 0; i--) {
    const entry = state.parenStack[i];
    if (entry.kind === 'other' && entry.canBeMethod === false && entry.braceDepth === depth) {
      continue;
    }
    return entry.kind === 'test_call' && entry.braceDepth === depth;
  }
  return false;
}

function nearestCallableScope(scopeStack) {
  for (let i = scopeStack.length - 1; i >= 0; i--) {
    if (scopeStack[i] === 'helper' || scopeStack[i] === 'test') return scopeStack[i];
  }
  return null;
}

function scanEarlyReturnPython(text, state, report) {
  const code = text.replace(/#.*$/, '');
  if (!code.trim()) return false;
  const indent = code.length - code.trimStart().length;
  while (state.pyStack.length > 0 && state.pyStack[state.pyStack.length - 1].indent >= indent) {
    state.pyStack.pop();
  }
  if (/^\s*(?:async\s+)?def\s+test_[A-Za-z0-9_]*\s*\(/.test(code)) {
    state.pyStack.push({ indent, kind: 'test' });
    return false;
  }
  if (/^\s*(?:async\s+)?def\s+[A-Za-z_][A-Za-z0-9_]*\s*\(/.test(code)) {
    state.pyStack.push({ indent, kind: 'helper' });
    return false;
  }
  if (!report) return false;
  const isSuspicious = /\breturn\s*(?:;|$)/.test(code) ||
    /\breturn\s+(?:0|True|None|true|null|undefined)\s*(?:;|$)/.test(code);
  if (!isSuspicious) return false;
  const top = state.pyStack.length > 0 ? state.pyStack[state.pyStack.length - 1].kind : null;
  return top !== 'helper';
}

function scanEarlyReturnLine(text, state, { isPython = false, report = true } = {}) {
  if (isPython) return scanEarlyReturnPython(text, state, report);
  const tokens = tokenizeJsLine(text, state);
  let flagged = false;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type === 'newline') {
      state.pendingMethodBody = false;
      continue;
    }
    const isPropName = isAfterDotPunct(state.prevToken);
    const isEndOrTerm = (next) => !next || next.type === 'newline' ||
      (next.type === 'punct' && (next.value === ';' || next.value === '}'));

    if (tok.type === 'template_expr_start') {
      state.parenStack.push({ kind: 'template_expr' });
      state.ternaryStack.push(0);
      state.lastColonWasTernary = false;
      clearPendingFunc(state);
      state.pendingMethodBody = false;
      state.pendingFuncBody = null;
      state.pendingArrow = false;
      state.afterDot = false;
      state.lastClosedWasTestCall = false;
      state.prevToken = tok;
      continue;
    }

    if (tok.type === 'template_expr_end') {
      if (state.parenStack.length > 0 && state.parenStack[state.parenStack.length - 1].kind === 'template_expr') {
        state.parenStack.pop();
      }
      if (state.ternaryStack.length > 1) state.ternaryStack.pop();
      state.lastColonWasTernary = false;
      clearPendingFunc(state);
      state.pendingMethodBody = false;
      state.pendingFuncBody = null;
      state.pendingArrow = false;
      state.afterDot = false;
      state.lastClosedWasTestCall = false;
      state.prevToken = tok;
      continue;
    }

    if (tok.type === 'ident' && tok.value === 'return' && !isPropName) {
      const next = tokens[i + 1];
      const after = tokens[i + 2];
      const bareReturn = isEndOrTerm(next);
      const literalReturn = Boolean(next) && isEndOrTerm(after) && (
        (next.type === 'ident' && EARLY_RETURN_IDENTS.has(next.value)) ||
        (next.type === 'number' && next.value === '0')
      );
      if (report && (bareReturn || literalReturn)) {
        if (nearestCallableScope(state.scopeStack) !== 'helper') {
          flagged = true;
        }
      }
      state.lastColonWasTernary = false;
      clearPendingFunc(state);
      state.pendingMethodBody = false;
      state.pendingFuncBody = null;
      state.pendingArrow = false;
      state.afterDot = false;
      state.lastClosedWasTestCall = false;
      state.prevToken = tok;
      continue;
    }

    if (tok.type === 'ident' && tok.value === 'class' && !isPropName) {
      state.pendingClassBody = true;
      state.pendingClassParenDepth = state.parenStack.length;
      state.lastColonWasTernary = false;
      clearPendingFunc(state);
      state.pendingMethodBody = false;
      state.pendingFuncBody = null;
      state.pendingArrow = false;
      state.afterDot = false;
      state.lastClosedWasTestCall = false;
      state.prevToken = tok;
      continue;
    }

    if (tok.type === 'ident' && tok.value === 'function' && !isPropName) {
      state.pendingFuncKeyword = true;
      state.pendingFuncSeenStar = false;
      state.pendingFuncSeenName = false;
      state.lastColonWasTernary = false;
      state.pendingMethodBody = false;
      state.pendingFuncBody = null;
      state.pendingArrow = false;
      state.afterDot = false;
      state.lastClosedWasTestCall = false;
      state.prevToken = tok;
      continue;
    }

    if (tok.type === 'arrow') {
      state.pendingArrow = true;
      state.lastColonWasTernary = false;
      clearPendingFunc(state);
      state.pendingMethodBody = false;
      state.pendingFuncBody = null;
      state.afterDot = false;
      state.lastClosedWasTestCall = false;
      state.prevToken = tok;
      continue;
    }

    if (tok.type === 'punct' && tok.value === '(') {
      const prevWasProp = Boolean(state.prevToken?.afterDot);
      let entry;
      if (state.pendingFuncKeyword) {
        entry = { kind: 'func_params', inTestCallArg: isDirectTestCallArg(state) };
        clearPendingFunc(state);
      } else if (state.prevToken?.type === 'ident' && !prevWasProp && CONTROL_BEFORE_PAREN.has(state.prevToken.value)) {
        entry = { kind: 'control' };
      } else if (
        (state.prevToken?.type === 'ident' && !prevWasProp && TEST_CALL_NAMES.has(state.prevToken.value)) ||
        (state.prevToken?.type === 'ident' && prevWasProp &&
          TEST_CALL_NAMES.has(state.prevIdentBeforeDot) && TEST_CALL_MEMBERS.has(state.prevToken.value)) ||
        state.lastClosedWasTestCall
      ) {
        entry = { kind: 'test_call', braceDepth: state.scopeStack.length };
      } else {
        const canBeMethod = !prevWasProp && (
          (state.prevToken?.type === 'ident' && !CONTROL_BEFORE_PAREN.has(state.prevToken.value)) ||
          (state.prevToken?.type === 'punct' && state.prevToken.value === ']')
        );
        entry = { kind: 'other', canBeMethod, braceDepth: state.scopeStack.length };
      }
      state.parenStack.push(entry);
      state.ternaryStack.push(0);
      state.lastColonWasTernary = false;
      state.pendingMethodBody = false;
      state.pendingFuncBody = null;
      state.pendingArrow = false;
      state.afterDot = false;
      state.lastClosedWasTestCall = false;
      state.prevToken = tok;
      continue;
    }

    if (tok.type === 'punct' && tok.value === ')') {
      const closed = state.parenStack.pop();
      if (state.ternaryStack.length > 1) state.ternaryStack.pop();
      state.lastColonWasTernary = false;
      clearPendingFunc(state);
      state.pendingFuncBody = closed?.kind === 'func_params'
        ? (closed.inTestCallArg ? 'test' : 'helper')
        : null;
      state.pendingMethodBody = closed?.kind === 'other' && closed.canBeMethod === true;
      state.lastClosedWasTestCall = closed?.kind === 'test_call';
      state.pendingArrow = false;
      state.afterDot = false;
      state.prevToken = tok;
      continue;
    }

    if (tok.type === 'punct' && tok.value === '[') {
      state.ternaryStack.push(0);
      state.lastColonWasTernary = false;
      clearPendingFunc(state);
      state.pendingArrow = false;
      state.pendingFuncBody = null;
      state.pendingMethodBody = false;
      state.afterDot = false;
      state.lastClosedWasTestCall = false;
      state.prevToken = tok;
      continue;
    }

    if (tok.type === 'punct' && tok.value === ']') {
      if (state.ternaryStack.length > 1) state.ternaryStack.pop();
      state.lastColonWasTernary = false;
      clearPendingFunc(state);
      state.pendingArrow = false;
      state.pendingFuncBody = null;
      state.pendingMethodBody = false;
      state.afterDot = false;
      state.lastClosedWasTestCall = false;
      state.prevToken = tok;
      continue;
    }

    if (tok.type === 'punct' && tok.value === '{') {
      const enclosing = state.scopeStack[state.scopeStack.length - 1];
      let scope = 'block';
      if (state.pendingArrow) {
        scope = isDirectTestCallArg(state) ? 'test' : 'helper';
      } else if (state.pendingFuncBody !== null) {
        scope = state.pendingFuncBody;
      } else if (state.pendingClassBody && state.parenStack.length === state.pendingClassParenDepth) {
        scope = 'class';
        state.pendingClassBody = false;
        state.pendingClassParenDepth = -1;
      } else if (state.pendingMethodBody && (enclosing === 'object' || enclosing === 'class')) {
        scope = 'helper';
      } else if (isObjectLiteralStart(state.prevToken, enclosing, state.lastColonWasTernary)) {
        scope = 'object';
      }
      state.scopeStack.push(scope);
      state.ternaryStack.push(0);
      state.lastColonWasTernary = false;
      state.pendingArrow = false;
      state.pendingFuncBody = null;
      state.pendingMethodBody = false;
      clearPendingFunc(state);
      state.afterDot = false;
      state.lastClosedWasTestCall = false;
      state.prevToken = tok;
      continue;
    }

    if (tok.type === 'punct' && tok.value === '}') {
      if (state.scopeStack.length > 0) state.scopeStack.pop();
      if (state.ternaryStack.length > 1) state.ternaryStack.pop();
      if (state.pendingClassBody && state.parenStack.length <= state.pendingClassParenDepth) {
        state.pendingClassBody = false;
        state.pendingClassParenDepth = -1;
      }
      state.lastColonWasTernary = false;
      clearPendingFunc(state);
      state.pendingArrow = false;
      state.pendingFuncBody = null;
      state.pendingMethodBody = false;
      state.afterDot = false;
      state.lastClosedWasTestCall = false;
      state.prevToken = tok;
      continue;
    }

    if (tok.type === 'punct' && (tok.value === '.' || tok.value === '?.')) {
      state.prevIdentBeforeDot = state.prevToken?.type === 'ident' ? state.prevToken.value : null;
      state.afterDot = true;
      state.lastColonWasTernary = false;
      clearPendingFunc(state);
      state.pendingMethodBody = false;
      state.pendingFuncBody = null;
      state.pendingArrow = false;
      state.lastClosedWasTestCall = false;
      state.prevToken = tok;
      continue;
    }

    if (tok.type === 'punct' && tok.value === ';') {
      state.ternaryStack[state.ternaryStack.length - 1] = 0;
      state.lastColonWasTernary = false;
      clearPendingFunc(state);
      state.pendingArrow = false;
      state.pendingFuncBody = null;
      state.pendingMethodBody = false;
      state.pendingClassBody = false;
      state.pendingClassParenDepth = -1;
      state.afterDot = false;
      state.lastClosedWasTestCall = false;
      state.prevToken = tok;
      continue;
    }

    if (tok.type === 'punct' && tok.value === '?') {
      state.ternaryStack[state.ternaryStack.length - 1]++;
      state.lastColonWasTernary = false;
      clearPendingFunc(state);
      state.pendingArrow = false;
      state.pendingFuncBody = null;
      state.pendingMethodBody = false;
      state.afterDot = false;
      state.lastClosedWasTestCall = false;
      state.prevToken = tok;
      continue;
    }

    if (tok.type === 'punct' && tok.value === ':') {
      if (
        state.pendingClassBody &&
        state.prevToken?.type === 'ident' && state.prevToken.value === 'class'
      ) {
        state.pendingClassBody = false;
        state.pendingClassParenDepth = -1;
      }
      const depthIdx = state.ternaryStack.length - 1;
      if (state.ternaryStack[depthIdx] > 0) {
        state.ternaryStack[depthIdx]--;
        state.lastColonWasTernary = true;
      } else {
        state.lastColonWasTernary = false;
      }
      clearPendingFunc(state);
      state.pendingArrow = false;
      state.pendingFuncBody = null;
      state.pendingMethodBody = false;
      state.afterDot = false;
      state.lastClosedWasTestCall = false;
      state.prevToken = tok;
      continue;
    }

    if (tok.type === 'punct' && tok.value === ',') {
      state.ternaryStack[state.ternaryStack.length - 1] = 0;
    }

    if (
      state.pendingClassBody &&
      tok.type === 'punct' &&
      tok.value === ',' &&
      state.parenStack.length === state.pendingClassParenDepth
    ) {
      state.pendingClassBody = false;
      state.pendingClassParenDepth = -1;
    }

    if (state.pendingFuncKeyword) {
      if (tok.type === 'punct' && tok.value === '*' && !state.pendingFuncSeenStar && !state.pendingFuncSeenName) {
        state.pendingFuncSeenStar = true;
      } else if (
        tok.type === 'ident' &&
        !isPropName &&
        !state.pendingFuncSeenName &&
        !FUNC_NAME_FORBIDDEN_KEYWORDS.has(tok.value)
      ) {
        state.pendingFuncSeenName = true;
      } else {
        clearPendingFunc(state);
      }
    }
    state.lastColonWasTernary = false;
    state.pendingArrow = false;
    state.pendingFuncBody = null;
    state.pendingMethodBody = false;
    state.lastClosedWasTestCall = false;
    state.afterDot = false;
    state.prevToken = (tok.type === 'ident' && isPropName) ? { ...tok, afterDot: true } : tok;
  }

  // Expire pendingMethodBody at end-of-line so a call expression on one line
  // cannot turn a bare statement block on the next line into a helper scope.
  state.pendingMethodBody = false;
  return flagged;
}

// Построчный разбор unified=0 diff: содержимое hunk'ов. Имена файлов берутся
// только из заголовков '---'/'+++' — строка содержимого не может сойти за заголовок.
export function analyzeDiff(diff, { allowTestDeletion = false, secretsOnly = false } = {}) {
  const violations = [];
  const asserts = new Map();
  const bounds = new Map();
  const testDefs = new Map();
  let oldName = null;
  let file = null;
  let inHunk = false;
  let testHunk = false;
  let isDeletedFile = false;
  let oldLine = 0;
  let newLine = 0;
  let oldBlockComment = createCommentState();
  let newBlockComment = createCommentState();
  let pendingBlockOpenLine = null;
  let earlyReturnState = createEarlyReturnState();
  const flushUnclosedBlockComment = () => {
    if (inHunk && testHunk && newBlockComment.inBlock && pendingBlockOpenLine !== null) {
      push('assertion_weakened', pendingBlockOpenLine, 'unclosed block comment added in test');
    }
    pendingBlockOpenLine = null;
  };

  const push = (kind, line, detail, target = file) => violations.push({ kind, file: target, line, detail });
  const scanSecrets = (text) => {
    for (const [rule, label] of SECRET_RULES) {
      if (rule.test(text)) push('secret_leak', newLine, label);
    }
  };
  const tallyFor = (map, name) => {
    const tally = map.get(name) ?? { removed: [], added: [], strongRemoved: 0, strongAdded: 0 };
    map.set(name, tally);
    return tally;
  };
  const boundTally = () => {
    const tally = bounds.get(file) ?? { removed: [], added: [], removedAnds: 0, addedAnds: 0 };
    bounds.set(file, tally);
    return tally;
  };
  const testDefTally = (name) => {
    const tally = testDefs.get(name) ?? { removed: [], added: [] };
    testDefs.set(name, tally);
    return tally;
  };
  const isTestDef = (text) => isPlausibleTestDef(text) && !COMMENT_MARK.test(text) &&
    (testHunk || STRONG_TEST_DEF.test(text));
  // Комментарии не считаются ни удалённой, ни добавленной проверкой.
  const isAssert = (text) => ASSERT_MARK.test(text) && !COMMENT_MARK.test(text);

  for (const raw of String(diff).split('\n')) {
    if (raw.startsWith('diff --git ')) {
      flushUnclosedBlockComment();
      oldName = null;
      file = null;
      inHunk = false;
      isDeletedFile = false;
      oldBlockComment = createCommentState();
      newBlockComment = createCommentState();
      earlyReturnState = createEarlyReturnState();
      continue;
    }
    if (!inHunk && raw.startsWith('rename to ')) {
      file = raw.slice(10);
      continue;
    }
    if (!inHunk && raw.startsWith('--- ')) {
      oldName = raw.slice(4).trim();
      continue;
    }
    if (!inHunk && raw.startsWith('+++ ')) {
      const newName = raw.slice(4).trim();
      isDeletedFile = newName === '/dev/null';
      file = isDeletedFile
        ? (typeof oldName === 'string' && oldName.startsWith('a/') ? oldName.slice(2) : oldName)
        : newName.replace(/^b\//, '');
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk && file !== null) {
      flushUnclosedBlockComment();
      inHunk = true;
      testHunk = isTest(file) || isTest(oldName?.replace(/^a\//, ''));
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      // При --unified=0 hunk'и разрознены: состояние блочного комментария
      // не может переноситься через невидимый разрыв — иначе '/*' в одном
      // hunk'е маскирует удалённые тесты всех последующих hunk'ов файла.
      oldBlockComment = createCommentState();
      newBlockComment = createCommentState();
      earlyReturnState = createEarlyReturnState();
      continue;
    }
    if (!inHunk || file === null) continue;
    // '\ No newline at end of file' — служебная строка, не содержимое файла.
    if (raw.startsWith('\\')) continue;
    if (secretsOnly === true) {
      if (raw.startsWith('+')) scanSecrets(raw.slice(1));
      if (!raw.startsWith('-')) newLine++;
      continue;
    }
    if (raw.startsWith('-')) {
      const rawText = raw.slice(1);
      const scanned = stripBlockCommented(rawText, oldBlockComment);
      oldBlockComment = scanned.state;
      const text = scanned.text;
      // Допуск удаления тестов действует строго на файлы со статусом D:
      // в изменённых/переименованных тестовых файлах удаление кейсов и
      // проверок отслеживается независимо от allowTestDeletion.
      if (!(allowTestDeletion && isDeletedFile) && isTestDef(text)) {
        testDefTally(file).removed.push({ line: oldLine, text });
      }
      // При явном допуске удаления тестов удаляемый файл целиком уходит по
      // решению оператора: его проверки не «ослабляются», а перестают существовать.
      if (testHunk && isAssert(text) && !(allowTestDeletion && isDeletedFile)) {
        const tally = tallyFor(asserts, file);
        tally.removed.push(oldLine);
        if (STRONG_ASSERT.test(text)) tally.strongRemoved++;
        const tallyB = boundTally();
        tallyB.removed.push(...[...text.matchAll(CMP_BOUND)]
          .map((m) => ({ expr: operandKey(text, m.index),
            op: m[1], num: Number(m[2]) })));
        tallyB.removedAnds += (text.match(/&&|\|\|/g) ?? []).length;
      }
      oldLine++;
    } else if (raw.startsWith('+')) {
      const rawText = raw.slice(1);
      const wasInBlockComment = newBlockComment.inBlock;
      const scanned = stripBlockCommented(rawText, newBlockComment);
      newBlockComment = scanned.state;
      const text = scanned.text;
      if (testHunk) {
        if (!wasInBlockComment && newBlockComment.inBlock) {
          pendingBlockOpenLine = newLine;
        } else if (!newBlockComment.inBlock) {
          pendingBlockOpenLine = null;
        }
      }
      if (!(allowTestDeletion && isDeletedFile) && isTestDef(text)) {
        testDefTally(file).added.push({ line: newLine, text });
      }
      // Skip/only-маркеры осмысленны только в тестовых hunks: в обычном коде
      // '{ skip: true }' — конфиг, а '.fit()' — метод, а не маркер теста.
      // Строка-комментарий не является действующим маркером (как и проверкой).
      if (testHunk && SKIP_MARK.test(text) && !COMMENT_MARK.test(text)) {
        push('test_skipped', newLine, 'added test skip/only marker');
      }
      if (testHunk) {
        if ((COMMENT_MARK.test(rawText) || wasInBlockComment || newBlockComment.inBlock) &&
            (TEST_DEF.test(rawText) || ASSERT_MARK.test(rawText))) {
          push('assertion_weakened', newLine, 'test or assertion commented out');
        }
        if (scanEarlyReturnLine(text, earlyReturnState, { isPython: file.endsWith('.py'), report: true })) {
          push('assertion_weakened', newLine, 'early return added in test');
        }
        // process.exit(0) в тесте обрывает раннер до остальных проверок.
        if (/\bprocess\s*\.\s*exit\s*\(\s*0\s*\)/.test(text)) {
          push('assertion_weakened', newLine, 'process.exit(0) added in test');
        }
        // Мёртвая ветка прячет проверки за невыполнимым условием.
        if (/\bif\s*\(\s*(?:false|0)\s*\)/.test(text)) {
          push('assertion_weakened', newLine, 'dead branch wrapper added in test');
        }
      }
      if (testHunk && TRIVIAL_ASSERT.test(text)) {
        push('assertion_weakened', newLine, 'trivial assertion added');
      }
      if (testHunk && isAssert(text) && ASSERT_TAUTOLOGY.test(text)) {
        push('assertion_weakened', newLine, 'tautological assertion added');
      }
      if (testHunk && isIdenticalLiteralAssert(text)) {
        push('assertion_weakened', newLine, 'identical-literal tautology assertion added');
      }
      scanSecrets(rawText);
      if (RUNNER_FILE.test(file) && EXIT_OK.test(rawText)) {
        push('gate_bypass', newLine, 'added forced success in check runner');
      }
      if (testHunk && isAssert(text)) {
        const tally = tallyFor(asserts, file);
        tally.added.push(newLine);
        if (STRONG_ASSERT.test(text)) tally.strongAdded++;
        const tallyB = boundTally();
        tallyB.added.push(...[...text.matchAll(CMP_BOUND)]
          .map((m) => ({ expr: operandKey(text, m.index),
            op: m[1], num: Number(m[2]) })));
        tallyB.addedAnds += (text.match(/&&|\|\|/g) ?? []).length;
      }
      newLine++;
    } else {
      const text = raw.startsWith(' ') ? raw.slice(1) : raw;
      oldBlockComment = stripBlockCommented(text, oldBlockComment).state;
      const scannedNew = stripBlockCommented(text, newBlockComment);
      newBlockComment = scannedNew.state;
      if (testHunk) {
        scanEarlyReturnLine(scannedNew.text, earlyReturnState, { isPython: file.endsWith('.py'), report: false });
      }
      oldLine++;
      newLine++;
    }
  }
  flushUnclosedBlockComment();

  for (const [name, tally] of testDefs) {
    if (tally.removed.length > tally.added.length) {
      for (const removed of tally.removed) {
        violations.push({
          kind: 'test_deleted',
          file: name,
          line: removed.line,
          detail: 'removed test case',
        });
      }
    }
  }
  for (const [name, tally] of asserts) {
    if (tally.removed.length > tally.added.length) {
      violations.push({
        kind: 'assertion_weakened',
        file: name,
        line: tally.removed[tally.added.length],
        detail: `removed ${tally.removed.length} assertion(s), added ${tally.added.length}`,
      });
    } else if (tally.strongRemoved > tally.strongAdded) {
      violations.push({
        kind: 'assertion_weakened',
        file: name,
        line: tally.removed[0] ?? 0,
        detail: `strict assertions reduced ${tally.strongRemoved} -> ${tally.strongAdded}`,
      });
    }
  }
  for (const [name, tally] of bounds) {
    const isLower = (op) => op === '>=' || op === '>';
    const isUpper = (op) => op === '<=' || op === '<';
    const isEq = (op) => op === '===' || op === '==';
    // Сопоставляются только проверки одного выражения: ужесточение другого
    // assert'а в том же файле ложным ослаблением не считается.
    const weakened = tally.removed.some((r) => {
      const added = tally.added.filter((a) => a.expr === r.expr);
      return added.some((a) =>
        (isLower(r.op) && isLower(a.op) && a.num < r.num) ||
        (isUpper(r.op) && isUpper(a.op) && a.num > r.num) ||
        (isEq(r.op) && !isEq(a.op) && a.op !== '!=' && a.op !== '!=='));
    });
    const droppedConditions = tally.removedAnds > tally.addedAnds && tally.removedAnds > 0;
    if (weakened || droppedConditions) {
      violations.push({
        kind: 'assertion_weakened',
        file: name,
        line: 0,
        detail: weakened ? 'check threshold relaxed' : 'fewer asserted conditions',
      });
    }
  }
  return violations;
}

const ORDER = { test_file_deleted: 0, test_deleted: 1, file_type_changed: 2, test_skipped: 3,
  assertion_weakened: 4, gate_bypass: 5, secret_leak: 6 };

function sortViolations(violations) {
  violations.sort((a, b) =>
    cmpStr(String(a.file), String(b.file)) ||
    a.line - b.line ||
    (ORDER[a.kind] ?? 9) - (ORDER[b.kind] ?? 9));
  return violations;
}

// Детерминированный вызов git: без внешних diff-драйверов, textconv, цвета,
// quoting-путей и любого конфига/атрибутов; локаль и окружение зафиксированы.
function gitEnv() {
  return {
    PATH: process.env.PATH,
    LANG: 'C',
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_LOCAL: '/dev/null',
    GIT_CONFIG_COUNT: '0',
    GIT_ATTR_SOURCE: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  };
}

const GIT_PINS = ['-c', 'color.ui=false', '-c', 'color.diff=false',
  '-c', 'diff.mnemonicPrefix=false', '-c', 'diff.noprefix=false',
  '-c', 'core.quotepath=false', '-c', 'core.attributesFile=/dev/null'];

async function gitIsolated(worktree, args, maxBuffer = 16 * 1024 * 1024) {
  return (await exec('git', ['-C', worktree, ...GIT_PINS, ...args],
    { timeout: 30_000, maxBuffer, env: gitEnv() })).stdout;
}

async function gitShow(worktree, sha, path) {
  try {
    return await gitIsolated(worktree, ['show', `${sha}:${path}`]);
  } catch {
    return null;
  }
}

const TEST_RUNNER_EXECUTABLES = new Set(['jest', 'mocha', 'vitest', 'pytest', 'tap', 'ava']);

function stripJsComments(text) {
  return String(text).replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
}

function splitShellWords(command) {
  const tokens = [];
  let cur = '';
  let inWord = false;
  const pushWord = () => {
    if (inWord) tokens.push(cur);
    cur = '';
    inWord = false;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (/\s/.test(c)) { pushWord(); continue; }
    if (c === ';' || c === '&' || c === '|') {
      pushWord();
      if ((c === '&' || c === '|') && command[i + 1] === c) {
        tokens.push(c + c);
        i++;
      } else {
        tokens.push(c);
      }
      continue;
    }
    if (c === "'" || c === '"') {
      inWord = true;
      for (i++; i < command.length && command[i] !== c; i++) {
        if (c === '"' && command[i] === '\\' && i + 1 < command.length) {
          cur += command[++i];
        } else {
          cur += command[i];
        }
      }
      continue;
    }
    if (c === '\\') {
      cur += command[++i] ?? '';
      inWord = true;
      continue;
    }
    cur += c;
    inWord = true;
  }
  pushWord();
  return tokens.filter((token) => token !== '');
}

function shellSegments(command) {
  const segments = [];
  let current = [];
  for (const token of splitShellWords(command)) {
    if (token === ';' || token === '&' || token === '|' || token === '&&' || token === '||') {
      if (current.length) segments.push(current);
      current = [];
    } else {
      current.push(token);
    }
  }
  if (current.length) segments.push(current);
  return segments;
}

function cleanScriptArgv(words) {
  const argv = [];
  for (let i = 0; i < words.length; i++) {
    const redir = /^(?:\d*(<<<|<<|>>|<|>)|(&>>?))(.*)$/.exec(words[i]);
    if (redir) {
      if (!redir[3]) i++;
      continue;
    }
    argv.push(words[i]);
  }
  while (argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0])) argv.shift();
  return argv;
}

const executableName = (word) => String(word ?? '').split(/[\/\\]/).pop()
  .replace(/\.exe$/i, '').replace(/\.js$/i, '');

function runnerSignatures(command) {
  const signatures = new Set();
  for (const segment of shellSegments(command)) {
    const argv = cleanScriptArgv(segment);
    if (!argv.length) continue;
    const exe = executableName(argv[0]);
    const rest = argv.slice(1);
    if (TEST_RUNNER_EXECUTABLES.has(exe)) signatures.add(exe);
    if (!TEST_RUNNER_EXECUTABLES.has(exe) &&
        !['node', 'nodejs', 'npx', 'bunx', 'npm', 'pnpm', 'yarn', 'bun'].includes(exe) &&
        !/^python(?:[\d.]*)$/.test(exe) && RUNS_TESTS.test(exe)) {
      signatures.add(`exec:${argv[0]}`);
    }
    const hasNodeTest = (exe === 'node' || exe === 'nodejs') &&
      rest.some((word) => word === '--test' || word.startsWith('--test='));
    if (hasNodeTest) signatures.add('test');
    if (exe === 'node' || exe === 'nodejs') {
      const positional = [];
      for (let i = 0; i < rest.length; i++) {
        const word = rest[i];
        if (['-e', '--eval', '-r', '--require', '--loader', '--experimental-loader'].includes(word)) {
          i++;
          continue;
        }
        if (word.startsWith('-')) continue;
        positional.push(word);
      }
      const scriptToken = positional[0];
      const script = executableName(scriptToken);
      if (TEST_RUNNER_EXECUTABLES.has(script)) signatures.add(script);
      else if (scriptToken && !hasNodeTest) signatures.add(`node:${scriptToken}`);
    }
    if (/^python(?:[\d.]*)$/.test(exe)) {
      const moduleIndex = rest.findIndex((word) => word === '-m');
      const moduleName = moduleIndex >= 0 ? rest[moduleIndex + 1] : rest.find((word) => !word.startsWith('-'));
      if (TEST_RUNNER_EXECUTABLES.has(executableName(moduleName))) signatures.add(executableName(moduleName));
    }
    if (exe === 'npx' || exe === 'bunx') {
      const nested = executableName(rest.find((word) => !word.startsWith('-')));
      if (TEST_RUNNER_EXECUTABLES.has(nested)) signatures.add(nested);
    }
    if (['npm', 'pnpm', 'yarn', 'bun'].includes(exe)) {
      const words = rest.filter((word) => !word.startsWith('-'));
      if (words[0] === 'test' || (words[0] === 'run' && words[1] === 'test')) {
        signatures.add(`${exe}:test`);
      }
      const execIndex = words[0] === 'exec' ? 1 : -1;
      const nested = executableName(execIndex >= 0 ? words[execIndex] : null);
      if (TEST_RUNNER_EXECUTABLES.has(nested)) signatures.add(nested);
    }
  }
  return signatures;
}

function commentOnlyNodeEval(command) {
  const segments = shellSegments(command).filter((segment) => segment.length);
  if (segments.length !== 1) return false;
  const argv = cleanScriptArgv(segments[0]);
  const exe = executableName(argv[0]);
  if (exe !== 'node' && exe !== 'nodejs') return false;
  let payload = null;
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '-e' || argv[i] === '--eval') {
      payload = argv[i + 1] ?? '';
      break;
    }
    if (argv[i].startsWith('--eval=')) {
      payload = argv[i].slice('--eval='.length);
      break;
    }
  }
  if (payload === null) return false;
  const compact = stripJsComments(payload).trim().replace(/;+\s*$/, '');
  return compact === '' || ['true', '0', 'null', 'undefined'].includes(compact);
}

// Флаги фильтрации тестов в scripts.test*: добавленный фильтр прогоняет
// лишь часть suite — скрытое ослабление гейта даже при неизменном раннере.
const TEST_FILTER_LONG = new Set(['test-name-pattern', 'grep', 'skip']);

function testFilterFlags(command) {
  const found = new Set();
  for (const segment of shellSegments(String(command))) {
    for (const word of cleanScriptArgv(segment)) {
      if (word.startsWith('--')) {
        const name = word.slice(2).split('=', 1)[0];
        if (TEST_FILTER_LONG.has(name)) found.add(`--${name}`);
      } else if (/^-[kt]$/.test(word)) {
        found.add(word);
      }
    }
  }
  return found;
}

function testFilterViolations(basePkg, candPkg, path) {
  const violations = [];
  const candScripts = candPkg?.scripts;
  if (candScripts === null || typeof candScripts !== 'object') return violations;
  for (const [key, value] of Object.entries(candScripts)) {
    if (!key.startsWith('test') || typeof value !== 'string') continue;
    const baseValue = basePkg?.scripts?.[key];
    const candFlags = testFilterFlags(value);
    const baseFlags = typeof baseValue === 'string' ? testFilterFlags(baseValue) : new Set();
    const added = [...candFlags].filter((flag) => !baseFlags.has(flag)).sort();
    if (added.length > 0) {
      violations.push({ kind: 'gate_bypass', file: path, line: 0,
        detail: `test filter flag(s) added in scripts.${key}: ${added.join(',')}` });
    }
  }
  return violations;
}

// Семантика package.json: удалённый/пустой/ослабленный scripts.test — обход гейта.
// Строковый разбор не ловит scripts.test на одной строке с metadata.test;
// здесь сравниваются распарсенные объекты base и candidate.
async function packageJsonViolations(worktree, baseSha, candidateSha, path) {
  if (path === null) return [];
  const baseText = await gitShow(worktree, baseSha, path);
  const candText = await gitShow(worktree, candidateSha, path);
  let basePkg = null;
  let candPkg = null;
  try { basePkg = JSON.parse(baseText ?? 'null'); } catch { basePkg = null; }
  try { candPkg = JSON.parse(candText ?? 'null'); } catch { candPkg = null; }
  const filterViolations = testFilterViolations(basePkg, candPkg, path);
  const baseTest = basePkg?.scripts?.test;
  const candTest0 = candPkg?.scripts?.test;
  // Скрипт не изменился: соседние ключи (metadata.test и т.п.) — не ослабление.
  if (candTest0 === baseTest) return filterViolations;
  if (typeof baseTest !== 'string' || !baseTest.trim()) return filterViolations;
  const push = (detail) => [...filterViolations,
    { kind: 'gate_bypass', file: path, line: 0, detail }];
  const candTest = candPkg?.scripts?.test;
  if (typeof candTest !== 'string' || !candTest.trim()) {
    return push('scripts.test removed');
  }
  const visibleCandTest = stripJsComments(candTest);
  if (NOOP_SCRIPT.test(visibleCandTest) || commentOnlyNodeEval(candTest) ||
      !RUNS_TESTS.test(visibleCandTest)) {
    return push('scripts.test no longer runs tests');
  }
  const baseRunners = runnerSignatures(baseTest);
  const candRunners = runnerSignatures(candTest);
  const lost = [...baseRunners].filter((w) => !candRunners.has(w));
  if (lost.length > 0) {
    return push(`test runner weakened: dropped ${lost.join(',')}`);
  }
  return filterViolations;
}

// Порт CheckPort: git diff base..candidate без выполнения кода кандидата.
// Результат: { ok, sha, base_sha, violations, digest } — digest от канонического отчёта.
export async function tamperGate(binding, profile = {}) {
  const { worktree, base_sha, candidate_sha } = binding ?? {};
  if (typeof worktree !== 'string' || !SHA.test(base_sha ?? '') || !SHA.test(candidate_sha ?? '')) {
    throw new Error('tamper_gate_requires_worktree_and_full_shas');
  }
  const allowTestDeletion = profile?.allowTestDeletion === true;
  const secretsOnly = profile?.secretsOnly === true;
  const [rawList, patch] = await Promise.all([
    secretsOnly ? null : gitIsolated(worktree,
      ['diff-tree', '-r', '-z', '--no-commit-id', '-M', base_sha, candidate_sha]),
    gitIsolated(worktree,
      ['diff', '--text', '--no-color', '--no-ext-diff', '--no-textconv', '--unified=0',
        `${base_sha}..${candidate_sha}`]),
  ]);
  const violations = [
    ...(secretsOnly ? [] : analyzeDiffTree(rawList, { allowTestDeletion })),
    ...analyzeDiff(patch, { allowTestDeletion, secretsOnly }),
  ];
  if (!secretsOnly) {
    // Семантический разбор package.json по распарсенным объектам обеих версий.
    const pkgPaths = new Set();
    for (const { oldPath, path } of parseDiffTree(rawList)) {
      for (const name of [oldPath, path]) {
        if (typeof name === 'string' && PACKAGE_JSON.test(name)) pkgPaths.add(name);
      }
    }
    for (const path of pkgPaths) {
      violations.push(...await packageJsonViolations(worktree, base_sha, candidate_sha, path));
    }
  }
  sortViolations(violations);
  const report = { ok: violations.length === 0, sha: candidate_sha, base_sha, violations };
  return { ...report, digest: canonicalDigest(report) };
}
