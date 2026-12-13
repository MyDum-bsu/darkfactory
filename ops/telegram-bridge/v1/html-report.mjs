import { escapeHtml } from '../format.mjs';

export const MAX_HTML_REPORT_BYTES = 512 * 1024;

const TONES = new Set(['neutral', 'primary', 'good', 'warn', 'bad']);
const SVG_ELEMENTS = new Set([
  'svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'defs', 'marker', 'title', 'desc', 'lineargradient', 'radialgradient', 'stop',
]);
const SVG_ATTRIBUTES = new Map(Object.entries({
  id: 'id',
  x: 'x', y: 'y', x1: 'x1', y1: 'y1', x2: 'x2', y2: 'y2',
  cx: 'cx', cy: 'cy', r: 'r', rx: 'rx', ry: 'ry',
  width: 'width', height: 'height', d: 'd', points: 'points',
  viewbox: 'viewBox', preserveaspectratio: 'preserveAspectRatio',
  fill: 'fill', 'fill-opacity': 'fill-opacity', 'fill-rule': 'fill-rule',
  stroke: 'stroke', 'stroke-width': 'stroke-width', 'stroke-linecap': 'stroke-linecap',
  'stroke-linejoin': 'stroke-linejoin', 'stroke-dasharray': 'stroke-dasharray', 'stroke-opacity': 'stroke-opacity',
  opacity: 'opacity', transform: 'transform', 'text-anchor': 'text-anchor',
  'font-size': 'font-size', 'font-family': 'font-family', 'font-weight': 'font-weight',
  'dominant-baseline': 'dominant-baseline', 'alignment-baseline': 'alignment-baseline',
  'marker-start': 'marker-start', 'marker-mid': 'marker-mid', 'marker-end': 'marker-end',
  markerwidth: 'markerWidth', markerheight: 'markerHeight', refx: 'refX', refy: 'refY',
  orient: 'orient', markerunits: 'markerUnits', offset: 'offset', 'stop-color': 'stop-color',
  'stop-opacity': 'stop-opacity', 'vector-effect': 'vector-effect', role: 'role', 'aria-label': 'aria-label',
}));

function typed(code, message) {
  return Object.assign(new Error(message), { code });
}

function requiredText(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) throw new TypeError(`${name} must be a nonempty string`);
  if (value.includes('\0')) throw new TypeError(`${name} must not contain NUL`);
  return value;
}

function optionalText(value, name) {
  if (value === undefined || value === null) return null;
  return requiredText(value, name);
}

function scalarText(value, name) {
  if (typeof value === 'string') {
    if (value.includes('\0')) throw new TypeError(`${name} must not contain NUL`);
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  throw new TypeError(`${name} must be a string, finite number, or boolean`);
}

function projectLabel(project) {
  if (typeof project === 'string') return requiredText(project, 'project');
  if (project && typeof project === 'object' && !Array.isArray(project)) {
    const candidate = project.name ?? project.title ?? project.label ?? project.id ?? project.slug;
    return requiredText(candidate, 'project name');
  }
  throw new TypeError('project must be a nonempty string or object');
}

function normalizeGeneratedAt(value) {
  if (value === undefined || value === null) return null;
  let date;
  if (value instanceof Date) date = value;
  else if (typeof value === 'number' && Number.isFinite(value)) date = new Date(value);
  else if (typeof value === 'string' && value.trim().length > 0) {
    const deterministicIso = /^\d{4}-\d{2}-\d{2}$/.test(value)
      || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value);
    if (!deterministicIso) throw new TypeError('generatedAt must be a timezone-qualified ISO date string');
    date = new Date(value);
  } else throw new TypeError('generatedAt must be an ISO date string, finite timestamp, or Date');
  if (!Number.isFinite(date.getTime())) throw new TypeError('generatedAt must be a valid date');
  return date.toISOString();
}

function normalizeTone(value) {
  if (value === undefined || value === null) return 'neutral';
  if (typeof value !== 'string' || !TONES.has(value)) throw new TypeError('tone is not supported');
  return value;
}

function normalizeMetric(entry, index) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new TypeError('metrics entries must be objects');
  const label = scalarText(entry.label ?? entry.name ?? entry.key, `metrics[${index}].label`);
  if (label.trim().length === 0) throw new TypeError('metric label must be nonempty');
  const value = scalarText(entry.value, `metrics[${index}].value`);
  return {
    label,
    value,
    detail: entry.detail === undefined || entry.detail === null ? null : scalarText(entry.detail, `metrics[${index}].detail`),
    tone: normalizeTone(entry.tone),
  };
}

function normalizeMetrics(metrics) {
  if (metrics === undefined || metrics === null) return [];
  if (Array.isArray(metrics)) return metrics.map(normalizeMetric);
  if (typeof metrics === 'object') {
    return Object.keys(metrics).sort().map((label, index) => normalizeMetric({ label, value: metrics[label] }, index));
  }
  throw new TypeError('metrics must be an array or object');
}

function normalizeBadges(badges) {
  if (badges === undefined || badges === null) return [];
  if (!Array.isArray(badges)) throw new TypeError('badges must be an array');
  return badges.map((badge, index) => {
    if (typeof badge === 'string' || typeof badge === 'number' || typeof badge === 'boolean') {
      const label = scalarText(badge, `badges[${index}]`);
      if (label.trim().length === 0) throw new TypeError('badge label must be nonempty');
      return { label, tone: 'neutral' };
    }
    if (!badge || typeof badge !== 'object' || Array.isArray(badge)) throw new TypeError('badges entries must be strings or objects');
    const label = scalarText(badge.label ?? badge.text ?? badge.name, `badges[${index}].label`);
    if (label.trim().length === 0) throw new TypeError('badge label must be nonempty');
    return { label, tone: normalizeTone(badge.tone) };
  });
}

function normalizeTable(table, sectionIndex) {
  if (table === undefined || table === null) return null;
  let head = [];
  let rows;
  if (Array.isArray(table)) {
    rows = table;
  } else if (typeof table === 'object') {
    head = table.head ?? table.headers ?? table.columns ?? [];
    rows = table.rows ?? [];
  } else {
    throw new TypeError(`sections[${sectionIndex}].table must be an object or row array`);
  }
  if (!Array.isArray(head) || !Array.isArray(rows)) throw new TypeError('table head and rows must be arrays');
  const normalizeCell = (cell, cellIndex) => scalarText(cell, `table cell ${cellIndex}`);
  return {
    head: head.map((cell, index) => normalizeCell(cell, `head ${index}`)),
    rows: rows.map((row, rowIndex) => {
      if (!Array.isArray(row)) throw new TypeError(`table row ${rowIndex} must be an array`);
      return row.map((cell, cellIndex) => normalizeCell(cell, `${rowIndex}:${cellIndex}`));
    }),
  };
}

function normalizeSections(sections) {
  if (sections === undefined || sections === null) return [];
  if (!Array.isArray(sections)) throw new TypeError('sections must be an array');
  return sections.map((section, index) => {
    if (!section || typeof section !== 'object' || Array.isArray(section)) throw new TypeError('sections entries must be objects');
    if (Object.hasOwn(section, 'html')) throw new TypeError('raw HTML sections are not supported');
    const headingValue = section.title ?? section.heading ?? section.name;
    const heading = headingValue === undefined || headingValue === null ? null : scalarText(headingValue, `sections[${index}].title`);
    const bodyValue = section.body ?? section.text;
    const body = bodyValue === undefined || bodyValue === null ? null : scalarText(bodyValue, `sections[${index}].body`);
    const items = section.items === undefined || section.items === null ? [] : section.items;
    if (!Array.isArray(items)) throw new TypeError(`sections[${index}].items must be an array`);
    const normalizedItems = items.map((item, itemIndex) => scalarText(item, `sections[${index}].items[${itemIndex}]`));
    const table = normalizeTable(section.table, index);
    if (!heading && !body && normalizedItems.length === 0 && !table) throw new TypeError('section must contain heading, body, items, or table');
    return { heading, body, items: normalizedItems, table };
  });
}

function decodeXmlEntities(value) {
  return value.replace(/&(amp|lt|gt|quot|apos|#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6});/g, (match, entity) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    const hexadecimal = entity[1] === 'x' || entity[1] === 'X';
    const codePoint = hexadecimal ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10);
    if (!Number.isSafeInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return match;
    try { return String.fromCodePoint(codePoint); } catch { return match; }
  });
}

function invalidSvg() {
  return typed('diagram_svg_invalid', 'diagram SVG is not in the safe static subset');
}

function scanTagEnd(source, start) {
  let quote = null;
  for (let i = start; i < source.length; i += 1) {
    const char = source[i];
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '>') {
      return i;
    }
  }
  return -1;
}

function parseSvgTag(source) {
  let i = 0;
  let closing = false;
  if (source[i] === '/') {
    closing = true;
    i += 1;
  }
  const nameMatch = /^[A-Za-z][A-Za-z0-9-]*/.exec(source.slice(i));
  if (!nameMatch) throw invalidSvg();
  const name = nameMatch[0].toLowerCase();
  i += nameMatch[0].length;
  const attributes = [];
  const seen = new Set();
  let selfClosing = false;
  while (i < source.length) {
    while (i < source.length && /\s/.test(source[i])) i += 1;
    if (i >= source.length) break;
    if (source[i] === '/') {
      i += 1;
      while (i < source.length && /\s/.test(source[i])) i += 1;
      if (i !== source.length) throw invalidSvg();
      selfClosing = true;
      break;
    }
    if (closing) throw invalidSvg();
    const attrMatch = /^[A-Za-z_][A-Za-z0-9_.-]*/.exec(source.slice(i));
    if (!attrMatch) throw invalidSvg();
    const rawName = attrMatch[0];
    const lowerName = rawName.toLowerCase();
    i += rawName.length;
    while (i < source.length && /\s/.test(source[i])) i += 1;
    if (source[i] !== '=') throw invalidSvg();
    i += 1;
    while (i < source.length && /\s/.test(source[i])) i += 1;
    const quote = source[i];
    if (quote !== '"' && quote !== "'") throw invalidSvg();
    i += 1;
    const valueEnd = source.indexOf(quote, i);
    if (valueEnd === -1) throw invalidSvg();
    const value = source.slice(i, valueEnd);
    i = valueEnd + 1;
    if (seen.has(lowerName)) throw invalidSvg();
    seen.add(lowerName);
    attributes.push([lowerName, decodeXmlEntities(value)]);
  }
  return { name, attributes, closing, selfClosing };
}

function containsUnsafeControl(value) {
  return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
}

function internalUrl(value) {
  return /^url\(#[A-Za-z][A-Za-z0-9_.-]{0,127}\)$/.test(value.trim());
}

function safePaint(value) {
  const trimmed = value.trim();
  if (internalUrl(trimmed)) return true;
  if (/url\s*\(/i.test(trimmed)) return false;
  return !/[<>;{}]/.test(trimmed) && !/(?:javascript|vbscript|data)\s*:/i.test(trimmed);
}

function validSvgAttribute(name, value) {
  if (!SVG_ATTRIBUTES.has(name) || value.length > 4096 || containsUnsafeControl(value) || /[<>]/.test(value)) return false;
  const trimmed = value.trim();
  if (name === 'id') return /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(trimmed);
  if (['fill', 'stroke', 'stop-color'].includes(name)) return safePaint(value);
  if (['marker-start', 'marker-mid', 'marker-end'].includes(name)) return internalUrl(trimmed);
  if (name === 'transform') return /^[A-Za-z0-9 .,()+-]{1,512}$/.test(trimmed) && !/url\s*\(/i.test(trimmed);
  if (name === 'points') return /^[-+0-9.eE,\s]{1,2048}$/.test(trimmed);
  if (name === 'd') return /^[MmZzLlHhVvCcSsQqTtAa0-9.,\s+-]{1,4096}$/.test(trimmed);
  if (name === 'viewbox') return /^[-+0-9.eE\s]{1,128}$/.test(trimmed);
  if (['fill-rule', 'clip-rule'].includes(name)) return ['nonzero', 'evenodd'].includes(trimmed);
  if (name === 'stroke-linecap') return ['butt', 'round', 'square'].includes(trimmed);
  if (name === 'stroke-linejoin') return ['miter', 'round', 'bevel'].includes(trimmed);
  if (name === 'text-anchor') return ['start', 'middle', 'end'].includes(trimmed);
  if (name === 'font-weight') return /^(?:normal|bold|bolder|lighter|[1-9]00)$/.test(trimmed);
  if (['font-family', 'aria-label', 'role'].includes(name)) return !/(?:url\s*\(|javascript\s*:|vbscript\s*:|data\s*:|[<>;{}])/i.test(value);
  return !/(?:url\s*\(|javascript\s*:|vbscript\s*:|data\s*:|[<>;{}])/i.test(value);
}

function serializeSvgElement(name, attributes, selfClosing) {
  const serialized = [];
  const canonical = [];
  for (const [lowerName, value] of attributes) {
    if (lowerName === 'xmlns') {
      if (value !== 'http://www.w3.org/2000/svg') throw invalidSvg();
      continue;
    }
    if (!validSvgAttribute(lowerName, value)) throw invalidSvg();
    canonical.push([SVG_ATTRIBUTES.get(lowerName), value]);
  }
  canonical.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  for (const [attrName, value] of canonical) serialized.push(` ${attrName}="${escapeHtml(value)}"`);
  return `<${name}${serialized.join('')}${selfClosing ? '/>' : '>'}`;
}

export function sanitizeDiagramSvg(diagramSvg) {
  if (diagramSvg === undefined || diagramSvg === null) return null;
  if (typeof diagramSvg !== 'string' || diagramSvg.trim().length === 0) throw new TypeError('diagramSvg must be a nonempty SVG string');
  if (diagramSvg.length > 128 * 1024) throw invalidSvg();
  const source = diagramSvg.trim();
  let position = 0;
  let rootSeen = false;
  const stack = [];
  let output = '';
  while (position < source.length) {
    const open = source.indexOf('<', position);
    const textEnd = open === -1 ? source.length : open;
    const text = decodeXmlEntities(source.slice(position, textEnd));
    if (containsUnsafeControl(text)) throw invalidSvg();
    if (text.trim().length > 0 && stack.length === 0) throw invalidSvg();
    if (stack.length > 0) output += escapeHtml(text);
    position = textEnd;
    if (open === -1) break;
    if (source.startsWith('<!--', open)) {
      const commentEnd = source.indexOf('-->', open + 4);
      if (commentEnd === -1) throw invalidSvg();
      position = commentEnd + 3;
      continue;
    }
    if (source.startsWith('<?', open) || source.startsWith('<!', open)) throw invalidSvg();
    const close = scanTagEnd(source, open + 1);
    if (close === -1) throw invalidSvg();
    const tag = parseSvgTag(source.slice(open + 1, close));
    if (!SVG_ELEMENTS.has(tag.name)) throw invalidSvg();
    if (tag.closing) {
      if (tag.selfClosing || tag.attributes.length > 0 || stack.length === 0 || stack[stack.length - 1] !== tag.name) throw invalidSvg();
      stack.pop();
      output += `</${tag.name}>`;
      position = close + 1;
      continue;
    }
    if (stack.length === 0) {
      if (rootSeen || tag.name !== 'svg') throw invalidSvg();
      rootSeen = true;
    } else if (!rootSeen) {
      throw invalidSvg();
    }
    output += serializeSvgElement(tag.name, tag.attributes, tag.selfClosing);
    if (!tag.selfClosing) stack.push(tag.name);
    position = close + 1;
  }
  if (!rootSeen || stack.length !== 0) throw invalidSvg();
  return output;
}

function renderMetricCards(metrics) {
  if (metrics.length === 0) return '';
  const cards = metrics.map(metric => `      <div class="metric tone-${metric.tone}">
        <dt>${escapeHtml(metric.label)}</dt>
        <dd>${escapeHtml(metric.value)}</dd>${metric.detail === null ? '' : `
        <p>${escapeHtml(metric.detail)}</p>`}
      </div>`).join('\n');
  return `    <section class="metrics" aria-label="Key metrics">
      <dl>
${cards}
      </dl>
    </section>`;
}

function renderBadges(badges) {
  if (badges.length === 0) return '';
  const items = badges.map(badge => `        <li class="badge tone-${badge.tone}">${escapeHtml(badge.label)}</li>`).join('\n');
  return `      <ul class="badges">
${items}
      </ul>`;
}

function renderBody(body) {
  if (body === null || body.length === 0) return '';
  return body.split(/\n{2,}/).map(paragraph => `        <p>${escapeHtml(paragraph).replaceAll('\n', '<br>')}</p>`).join('\n');
}

function renderItems(items) {
  if (items.length === 0) return '';
  const rows = items.map(item => `          <li>${escapeHtml(item)}</li>`).join('\n');
  return `        <ul>
${rows}
        </ul>`;
}

function renderTable(table) {
  if (!table) return '';
  const head = table.head.length === 0 ? '' : `          <thead>
            <tr>${table.head.map(cell => `<th scope="col">${escapeHtml(cell)}</th>`).join('')}</tr>
          </thead>`;
  const rows = table.rows.map(row => `            <tr>${row.map(cell => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`).join('\n');
  const body = rows.length === 0 ? '' : `          <tbody>
${rows}
          </tbody>`;
  return `        <div class="table-wrap" role="region" tabindex="0">
        <table>
${head}${head && body ? '\n' : ''}${body}
        </table>
        </div>`;
}

function renderSections(sections) {
  return sections.map(section => {
    const pieces = [];
    if (section.heading) pieces.push(`        <h2>${escapeHtml(section.heading)}</h2>`);
    const body = renderBody(section.body);
    if (body) pieces.push(body);
    const items = renderItems(section.items);
    if (items) pieces.push(items);
    const table = renderTable(section.table);
    if (table) pieces.push(table);
    return `    <section class="report-section">
${pieces.join('\n')}
    </section>`;
  }).join('\n');
}

const CSS = `:root{color-scheme:light dark;--bg:#f6f7fb;--fg:#17202a;--muted:#5c6673;--card:#ffffff;--line:#d9dee7;--accent:#315efb;--good:#087f5b;--warn:#9a5b00;--bad:#b42318}@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#9da7b3;--card:#161b22;--line:#30363d;--accent:#7aa2ff;--good:#4fd1a5;--warn:#e5a54b;--bad:#ff8a80}}*{box-sizing:border-box}html{margin:0;background:var(--bg)}body{margin:0;padding:16px;color:var(--fg);background:var(--bg);font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Ubuntu,"Helvetica Neue",Arial,sans-serif}.report{width:min(100%,880px);margin:0 auto}.hero,.report-section,.metric{background:var(--card);border:1px solid var(--line);border-radius:16px}.hero{padding:18px;margin-bottom:12px}.eyebrow{margin:0 0 6px;color:var(--accent);font-size:.78rem;font-weight:700;letter-spacing:.08em;text-transform:uppercase}h1{margin:0;font-size:clamp(1.45rem,7vw,2.25rem);line-height:1.15;overflow-wrap:anywhere}h2{margin:0 0 10px;font-size:1.15rem;line-height:1.25;overflow-wrap:anywhere}p{overflow-wrap:anywhere}.subtitle{margin:8px 0 0;color:var(--muted);font-size:1rem}.generated{margin:10px 0 0;color:var(--muted);font-size:.86rem}.badges{display:flex;flex-wrap:wrap;gap:6px;padding:0;margin:14px 0 0;list-style:none}.badge{display:inline-block;max-width:100%;padding:3px 9px;border:1px solid var(--line);border-radius:999px;color:var(--muted);font-size:.78rem;font-weight:650;overflow-wrap:anywhere}.metrics{margin:0 0 12px;padding:0;background:transparent;border:0}.metrics dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(136px,1fr));gap:8px;margin:0}.metric{padding:12px}.metric dt{color:var(--muted);font-size:.75rem;font-weight:700;letter-spacing:.04em;text-transform:uppercase}.metric dd{margin:3px 0 0;font-size:1.35rem;font-weight:760;line-height:1.15;overflow-wrap:anywhere}.metric p{margin:5px 0 0;color:var(--muted);font-size:.82rem}.tone-good{color:var(--good)}.tone-warn{color:var(--warn)}.tone-bad{color:var(--bad)}.tone-primary{color:var(--accent)}.report-section{padding:16px;margin:0 0 12px}.report-section p{margin:9px 0}.report-section ul{margin:9px 0;padding-left:1.25rem}.report-section li{margin:4px 0;overflow-wrap:anywhere}.table-wrap{max-width:100%;margin:10px 0 0;overflow-x:auto;-webkit-overflow-scrolling:touch;border:1px solid var(--line);border-radius:10px}table{width:100%;min-width:32rem;border-collapse:collapse;font-size:.9rem}th,td{padding:8px 10px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top;overflow-wrap:anywhere}th{color:var(--muted);font-size:.76rem;letter-spacing:.04em;text-transform:uppercase}tr:last-child td{border-bottom:0}.diagram{margin:0 0 12px;padding:12px;background:var(--card);border:1px solid var(--line);border-radius:16px}.diagram svg{display:block;width:100%;max-width:100%;height:auto}@media (max-width:420px){body{padding:10px}.hero,.report-section{padding:14px;border-radius:13px}.metrics dl{grid-template-columns:repeat(2,minmax(0,1fr))}.metric dd{font-size:1.18rem}table{min-width:28rem}}`;

export function renderMobileHtmlReport(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('report input must be an object');
  const project = projectLabel(input.project);
  const title = requiredText(input.title, 'title');
  const subtitle = optionalText(input.subtitle, 'subtitle');
  const generatedAt = normalizeGeneratedAt(input.generatedAt);
  const metrics = normalizeMetrics(input.metrics);
  const sections = normalizeSections(input.sections);
  const badges = normalizeBadges(input.badges);
  const diagram = sanitizeDiagramSvg(input.diagramSvg);
  const generated = generatedAt === null ? '' : `      <p class="generated">Generated at <time datetime="${escapeHtml(generatedAt)}">${escapeHtml(generatedAt.endsWith('.000Z') ? `${generatedAt.slice(0, 19)}Z` : generatedAt)}</time></p>`;
  const subtitleHtml = subtitle === null ? '' : `      <p class="subtitle">${escapeHtml(subtitle)}</p>`;
  const badgeHtml = renderBadges(badges);
  const metricHtml = renderMetricCards(metrics);
  const diagramHtml = diagram === null ? '' : `    <figure class="diagram" aria-label="Architecture diagram">
${diagram}
    </figure>`;
  const sectionHtml = renderSections(sections);
  const pieces = [metricHtml, diagramHtml, sectionHtml].filter(piece => piece.length > 0).join('\n');
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'">
<title>${escapeHtml(title)}</title>
<style>${CSS}</style>
</head>
<body>
  <main class="report">
    <header class="hero">
      <p class="eyebrow">${escapeHtml(project)}</p>
      <h1>${escapeHtml(title)}</h1>
${[subtitleHtml, generated, badgeHtml].filter(piece => piece.length > 0).join('\n')}
    </header>
${pieces}
  </main>
</body>
</html>
`;
  const bytes = Buffer.byteLength(html, 'utf8');
  if (bytes > MAX_HTML_REPORT_BYTES) throw typed('html_report_too_large', `HTML report exceeds ${MAX_HTML_REPORT_BYTES} bytes`);
  return html;
}
