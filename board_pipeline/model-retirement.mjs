// Match provider-qualified names, harness aliases and Fusion components.
// Deliberately independent of catalog status and per-project allowlists.
const RETIRED = /(?:^|[^a-z0-9])(?:gpt[-_ ]6[._-]2[-_ ]astra|astra[-_ ]?6[._-]?2|claude[-_ ]sonnet|gemini[-_ ]4[-_ ]argon)(?=$|[^a-z0-9])/i;

export function retiredModelViolation(spec) {
  const names = typeof spec === 'string' ? [spec] : [spec?.provider, spec?.model];
  return names.some(name => typeof name === 'string' && RETIRED.test(name)) ? 'model_retired' : null;
}

// Sol is restricted to non-review roles, including in nested Pi and Fusion names.
export function isSolReviewer(spec) {
  const model = typeof spec === 'string' ? spec : spec?.model;
  return typeof model === 'string' && /(?:^|[^a-z0-9])gpt[-_ ]6[._-]2[-_ ]sol(?=$|[^a-z0-9])/i.test(model);
}
