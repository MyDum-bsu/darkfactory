// Match provider-qualified names, harness aliases and Fusion components.
// Deliberately independent of catalog status and per-project allowlists.
const RETIRED = /(?:^|[^a-z0-9])(?:gpt-6[.-]2-astra|claude-sonnet|gemini-4[-_]argon)(?=$|[^a-z0-9])/i;

export function retiredModelViolation(spec) {
  const names = typeof spec === 'string' ? [spec] : [spec?.provider, spec?.model];
  return names.some(name => typeof name === 'string' && RETIRED.test(name)) ? 'model_retired' : null;
}
