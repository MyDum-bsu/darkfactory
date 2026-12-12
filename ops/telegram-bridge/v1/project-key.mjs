export function normalizeProjectKey(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().toLowerCase().replaceAll('_', '-').replaceAll(' ', '-');
  if (!cleaned) return null;
  return cleaned.split('/')[0].trim() || null;
}
