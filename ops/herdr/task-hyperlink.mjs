export function formatTaskLink(id, enabled, plain = `#${id}`) {
  return enabled && typeof id === 'string' && /^\d{1,7}$/.test(id)
    ? `\x1b]8;;df://task/${id}\x07#${id}\x1b]8;;\x07` : plain;
}
