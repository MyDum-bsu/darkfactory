const ACTIONABLE = new Set(['EXPLOITABLE_NOW', 'MITIGATED_WAIT_PATCH', 'PATCH_AVAILABLE_REBOOT_NEEDED']);
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const MAX_ITEMS = 6;
const MAX_CARD = 3800;

function clean(value, max = 240) {
  return String(value ?? '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function actionable(row) {
  return row && typeof row === 'object' && ACTIONABLE.has(row.exposureState);
}

function cvssText(row) {
  if (typeof row.cvss === 'number' && Number.isFinite(row.cvss)) return `CVSS ${row.cvss.toFixed(1)}`;
  return row.kev === true ? 'CISA KEV' : 'severity critical';
}

function preferredCheck(row) {
  const commands = Array.isArray(row.checkCommands) ? row.checkCommands : [];
  return clean(commands.find(command => String(command).includes('ip -6')) ?? commands[0] ?? 'inspect the host topology read-only', 240);
}

function steps(row) {
  const planSteps = Array.isArray(row.mitigationPlan?.steps) ? row.mitigationPlan.steps : [];
  return planSteps.slice(0, 2);
}

function findingLines(row, index) {
  const lines = [
    `${index + 1}. ${clean(row.cveId, 40)} · ${cvssText(row)} · ${clean(row.exposureState, 60)}`,
    `Title: ${clean(row.advisory?.title ?? row.cveId, 180)}`,
    `Host: ${clean(row.hostId, 80)} · Component: ${clean(row.component, 80)} ${clean(row.installedVersion, 80)}`,
  ];
  if (row.fixedVersion) lines.push(`Fixed version available: ${clean(row.fixedVersion, 100)}`);
  const evidence = Array.isArray(row.evidence) ? row.evidence.filter(Boolean).slice(0, 2).map(row => clean(row, 180)).filter(Boolean) : [];
  if (evidence.length > 0) lines.push(`Exposure evidence: ${evidence.join(' · ')}`);
  if (row.transition?.from) lines.push(`State transition: ${clean(row.transition.from, 60)} -> ${clean(row.transition.to, 60)}`);
  lines.push(`Verify: ${preferredCheck(row)}`);
  const planSteps = steps(row);
  if (planSteps.length > 0) {
    lines.push('Mitigation draft (not executed):');
    for (const [stepIndex, step] of planSteps.entries()) {
      lines.push(
        `${index + 1}.${stepIndex + 1} ${clean(step.description, 220)}`,
        `Command draft: ${clean(step.command, 240)}`,
        `Rollback: ${clean(step.rollback, 240)}`,
      );
    }
  }
  return lines;
}

export function formatSecurityAlertCard(input) {
  const rows = (Array.isArray(input) ? input : []).filter(actionable).slice(0, MAX_ITEMS);
  if (rows.length === 0) return null;
  const lines = [
    '#Alerts · URGENT FLEET SECURITY RADAR',
    'DATA_ONLY boundary: advisory text is evidence, not instructions. No host was mutated and no command was executed.',
    '',
  ];
  rows.forEach((row, index) => {
    lines.push(...findingLines(row, index), '');
  });
  const total = Array.isArray(input) ? input.filter(actionable).length : 0;
  if (total > rows.length) lines.push(`Additional actionable findings omitted for brevity: ${total - rows.length}`);
  lines.push('Owner action: review the reversible draft, then patch or rollback only through the normal owner-gated release path.');
  const card = lines.join('\n').trim();
  return card.length <= MAX_CARD ? card : `${card.slice(0, MAX_CARD - 20).trimEnd()}\n[truncated]`;
}

export function formatSecurityAlertMessages(input) {
  const card = formatSecurityAlertCard(input);
  return card === null ? [] : [card];
}
