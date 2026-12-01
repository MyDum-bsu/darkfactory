// Pure prompt-box parser, draft reconciliation, and selection logic for Herdr draft-guard.
// Works across harnesses (Antigravity/agy, Devin, Claude Code, Codex, Pi) on any machine.

const ANSI_SGR = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const RULE_LINE = /^\s*[╭╰┌└├]?[─━═]{8,}[╮╯┐┘┤]?\s*$/;
const QUIZ_HEADER = /^\s*Question\s+\d+\/\d+:/;
const QUIZ_FOOTER = /\benter\s+(?:Select|Submit|Submit All)\s+·\s+esc\s+(?:Skip|Back)\b/;
const AGENT_PROMPT = /^\s*(?:[│┃]\s*)?(?<glyph>[>❯›❭])\s?(?<rest>.*)$/u;
const STATUS_HINTS = /(?:\?\s+for\s+shortcuts|\besc\s+to\s+cancel\b|\bshift\+tab\b|\bctrl\+c\b|\bContext:\s*\d|\bGemini\s+\d|\bClaude\s+(?:Opus|Sonnet)|\bGPT-\d|\bSWE-\d|\bbypass\b)/i;

const PLACEHOLDER_PATTERNS = [
  /^Ask\s+Devin\s+to\s+build\b/i,
  /^Guide\s+Devin\s+while\s+it\s+works\b/i,
  /^Type\s+(?:your\s+)?(?:a\s+)?(?:message|prompt)\b/i,
  /^Ask\s+anything\b/i,
  /^Send\s+a\s+message\b/i,
  /^Message\s+\S+/i,
  /^What\s+can\s+I\s+help\b/i,
  /^Describe\s+a\s+task\b/i,
  /^Try\s+"[^"]+"/i,
  /^Press\s+Enter\b/i,
];

const SHELL_PROGRAMS = new Set(["bash", "zsh", "fish", "sh", "dash", "nu", "nushell", "pwsh", "shell"]);
const HARNESS_PROGRAMS = new Set(["antigravity", "agy", "devin", "pi", "codex", "claude", "claude-code", "opencode", "agent"]);

export function isShellProgram(programKey) {
  return SHELL_PROGRAMS.has(String(programKey ?? "").toLowerCase());
}

export function isHarnessProgram(programKey, appName = null) {
  const key = String(programKey ?? "").toLowerCase();
  const app = String(appName ?? "").toLowerCase();
  return HARNESS_PROGRAMS.has(key) || HARNESS_PROGRAMS.has(app);
}

export function stripAnsi(text) {
  return String(text ?? "").replace(ANSI_SGR, "").replace(/\r\n?/g, "\n");
}

function isRuleLine(line) {
  return RULE_LINE.test(line);
}

function cleanBoxLine(line) {
  let s = line;
  if (/^\s*[│┃]/.test(s) && /[│┃]\s*$/.test(s)) {
    s = s.replace(/^\s*[│┃]\s?/, "").replace(/\s?[│┃]\s*$/, "");
  }
  return s.replace(/\s+$/, "");
}

function isPlaceholder(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return true;
  return PLACEHOLDER_PATTERNS.some((re) => re.test(trimmed));
}

function countImagePills(text) {
  const matches = String(text ?? "").match(/\[(?:Image|Img|Attachment)\s*#?\d*\]/gi);
  return matches ? matches.length : 0;
}

export function stripImagePills(text) {
  return String(text ?? "")
    .replace(/(?:^|\s)\[(?:Image|Img|Attachment)\s*#?\d*\](?=\s|$)/gi, " ")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/^[ \t]+$/gm, "")
    .trim();
}

/**
 * Extracts the unsent user prompt from a live terminal screen (`hc read <addr>`).
 * Returns null if the screen is a quiz/dialog, shell, empty prompt, or placeholder.
 */
export function extractHarnessDraft(screenText, agentHint = null) {
  if (typeof screenText !== "string" || !screenText.trim()) return null;
  const cleaned = stripAnsi(screenText);
  const lines = cleaned.split("\n");

  // Never mistake an interactive quiz or permission dialog for a user prompt draft.
  const tailLines = lines.slice(-30);
  if (tailLines.some((l) => QUIZ_HEADER.test(l) || QUIZ_FOOTER.test(l))) return null;

  // Trim trailing blank lines.
  let end = lines.length - 1;
  while (end >= 0 && !lines[end].trim()) end -= 1;
  if (end < 2) return null;

  // Locate bottom horizontal rule of the input box (usually 1-4 lines above the bottom).
  let bottomRule = -1;
  let hasStatusBelow = false;
  for (let i = end; i >= Math.max(0, end - 6); i -= 1) {
    if (isRuleLine(lines[i])) {
      bottomRule = i;
      const below = lines.slice(i + 1, end + 1).join("\n");
      hasStatusBelow = STATUS_HINTS.test(below);
      break;
    }
  }
  if (bottomRule < 2) return null;

  // Locate matching top horizontal rule of the input box (up to 30 lines above bottomRule).
  let topRule = -1;
  for (let i = bottomRule - 1; i >= Math.max(0, bottomRule - 32); i -= 1) {
    if (isRuleLine(lines[i])) {
      topRule = i;
      break;
    }
  }
  if (topRule < 0 || bottomRule - topRule <= 1) return null;

  // Require either a known harness hint or recognizable TUI status bar below the input box.
  const knownHarness = isHarnessProgram(agentHint);
  if (!knownHarness && !hasStatusBelow) return null;

  const boxLines = lines.slice(topRule + 1, bottomRule).map(cleanBoxLine);
  // Find the first prompt-glyph line inside the box.
  let promptIdx = -1;
  let glyph = null;
  for (let i = 0; i < boxLines.length; i += 1) {
    const m = AGENT_PROMPT.exec(boxLines[i]);
    if (m) {
      promptIdx = i;
      glyph = m.groups.glyph;
      break;
    }
  }
  if (promptIdx < 0) return null;

  const firstMatch = AGENT_PROMPT.exec(boxLines[promptIdx]);
  const extracted = [firstMatch.groups.rest];
  for (let i = promptIdx + 1; i < boxLines.length; i += 1) {
    // Strip standard 2-space continuation indent used by agy/devin multiline inputs.
    const line = boxLines[i];
    extracted.push(line.startsWith("  ") ? line.slice(2) : line);
  }

  // Trim trailing empty lines inside the input box.
  while (extracted.length > 0 && !extracted[extracted.length - 1].trim()) extracted.pop();
  const rawText = extracted.join("\n").trim();
  if (!rawText || isPlaceholder(rawText)) return null;

  const imagePills = countImagePills(rawText);
  const text = stripImagePills(rawText);
  if (!text && imagePills === 0) return null;

  const harness = glyph === "❭"
    ? "devin"
    : knownHarness
      ? String(agentHint).toLowerCase()
      : "antigravity";

  return { text, rawText, imagePills, harness };
}

/**
 * Reconciles the visible prompt-box text with long clipboard pastes (>150 chars)
 * that may have scrolled partially out of the visible terminal input viewport.
 */
export function reconcileDraftText(screenText, pastedTexts = []) {
  const visible = String(screenText ?? "").trim();
  if (!Array.isArray(pastedTexts) || pastedTexts.length === 0) return visible;
  if (!visible) return "";

  const normalizedVisible = visible.replace(/\s+/g, " ");
  let best = visible;

  for (let i = pastedTexts.length - 1; i >= 0; i -= 1) {
    const pasted = String(pastedTexts[i] ?? "").trim();
    if (pasted.length <= best.length) continue;

    // Check if the visible tail or a 40-char anchor from visible appears inside the pasted text.
    const normalizedPasted = pasted.replace(/\s+/g, " ");
    if (normalizedPasted.includes(normalizedVisible) && normalizedVisible.length >= 24) {
      best = pasted;
      continue;
    }
    const anchorLen = Math.min(48, Math.floor(normalizedVisible.length * 0.6));
    if (anchorLen >= 24) {
      const headAnchor = normalizedVisible.slice(0, anchorLen);
      const tailAnchor = normalizedVisible.slice(-anchorLen);
      if (normalizedPasted.includes(headAnchor)) {
        // User typed extra suffix after the scrolled pasted text.
        const overlapIdx = normalizedPasted.lastIndexOf(headAnchor);
        const remainingInPasted = normalizedPasted.slice(overlapIdx);
        if (normalizedVisible.startsWith(remainingInPasted)) {
          const suffix = visible.slice(visible.length - (normalizedVisible.length - remainingInPasted.length)).trim();
          best = suffix ? `${pasted}\n${suffix}` : pasted;
        } else {
          best = pasted;
        }
      } else if (normalizedPasted.includes(tailAnchor)) {
        best = pasted;
      }
    }
  }
  return best;
}

/**
 * Checks whether the submitted draft text appeared in the transcript above the prompt box,
 * helping distinguish real Enter submission from accidental Ctrl+U clear.
 */
export function draftAppearedInTranscript(screenText, draftText) {
  const sample = stripImagePills(draftText).replace(/\s+/g, " ").trim();
  if (sample.length < 8) return false;
  const cleaned = stripAnsi(screenText);
  const lines = cleaned.split("\n");
  let end = lines.length - 1;
  while (end >= 0 && !lines[end].trim()) end -= 1;
  let topRule = -1;
  let rulesSeen = 0;
  for (let i = end; i >= Math.max(0, end - 36); i -= 1) {
    if (isRuleLine(lines[i])) {
      rulesSeen += 1;
      if (rulesSeen === 2) {
        topRule = i;
        break;
      }
    }
  }
  const transcript = (topRule > 0 ? lines.slice(0, topRule) : lines.slice(0, Math.max(0, lines.length - 5)))
    .join(" ")
    .replace(/\s+/g, " ");
  const needle = sample.slice(0, Math.min(48, sample.length));
  return transcript.includes(needle);
}

/**
 * Deterministic selection of the best saved/rescued draft for `Alt+R` restore.
 */
export function chooseDraftForContext(state, ctx = {}, nowMs = Date.now()) {
  const activeMap = state?.active && typeof state.active === "object" ? state.active : {};
  const history = Array.isArray(state?.history) ? state.history : [];
  const maxAgeMs = 24 * 60 * 60 * 1000;

  const isNonEmpty = (d) => Boolean(d && ((d.text && String(d.text).trim()) || (Array.isArray(d.attachments) && d.attachments.length > 0)));
  const candidates = [
    ...Object.values(activeMap).filter(isNonEmpty),
    ...history.filter((d) => isNonEmpty(d) && d.status === "rescued"),
  ];
  if (candidates.length === 0) return null;

  const score = (d) => {
    let s = 0;
    if (d.status === "rescued") s += 1000;
    if (ctx.tab && d.tab === ctx.tab) s += 500;
    if (ctx.space && d.space === ctx.space) s += 200;
    if (ctx.cwd && d.cwd === ctx.cwd) s += 150;
    if (ctx.machine !== undefined && (d.machine ?? null) === (ctx.machine ?? null)) s += 50;
    const ageMs = Math.max(0, nowMs - Number(d.updatedAt || d.savedAt || 0));
    if (ageMs > maxAgeMs) s -= 2000;
    return s;
  };

  const sorted = [...candidates].sort((a, b) => {
    const diff = score(b) - score(a);
    if (diff !== 0) return diff;
    return Number(b.updatedAt || b.savedAt || 0) - Number(a.updatedAt || a.savedAt || 0);
  });

  const best = sorted[0];
  if (!best) return null;
  const ageMs = Math.max(0, nowMs - Number(best.updatedAt || best.savedAt || 0));
  return ageMs <= maxAgeMs ? best : null;
}

export function buildRestoreText(draftText, uploadedPaths = []) {
  const cleanText = stripImagePills(draftText);
  const paths = (Array.isArray(uploadedPaths) ? uploadedPaths : [])
    .map((p) => String(p ?? "").trim())
    .filter(Boolean);
  if (paths.length === 0) return cleanText;
  const pathBlock = paths.join(" ");
  return cleanText ? `${pathBlock} ${cleanText}` : `${pathBlock} `;
}
