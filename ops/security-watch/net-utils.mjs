const IPV4_PART = /^\d{1,3}$/;

export function parseIpv4(value) {
  if (typeof value !== 'string') return null;
  const parts = value.split('.');
  if (parts.length !== 4 || parts.some(part => !IPV4_PART.test(part))) return null;
  const numbers = parts.map(part => Number(part));
  return numbers.every(part => part >= 0 && part <= 255) ? numbers : null;
}

function parseIpv6Group(part) {
  if (!/^[\da-fA-F]{1,4}$/.test(part)) return null;
  return Number.parseInt(part, 16);
}

function expandIpv6Side(side) {
  if (side === '') return [];
  const raw = side.split(':');
  const groups = [];
  for (let index = 0; index < raw.length; index += 1) {
    const part = raw[index];
    if (part.includes('.')) {
      if (index !== raw.length - 1) return null;
      const ipv4 = parseIpv4(part);
      if (!ipv4) return null;
      groups.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
    } else {
      const parsed = parseIpv6Group(part);
      if (parsed === null) return null;
      groups.push(parsed);
    }
  }
  return groups;
}

export function parseIpv6(value) {
  if (typeof value !== 'string') return null;
  const input = value.replace(/^\[/, '').replace(/\]$/, '').split('%')[0].toLowerCase();
  if (!/^[\da-f:.]+$/.test(input)) return null;
  const pieces = input.split('::');
  if (pieces.length > 2) return null;
  const head = expandIpv6Side(pieces[0]);
  const tail = pieces.length === 2 ? expandIpv6Side(pieces[1]) : [];
  if (!head || !tail) return null;
  if (pieces.length === 1) return head.length === 8 ? head : null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...Array(missing).fill(0), ...tail];
}

export function isIpAddress(value) {
  return parseIpv4(value) !== null || parseIpv6(value) !== null;
}

function ipv4Scope(parts) {
  const [a, b, c] = parts;
  if (a === 127) return 'loopback';
  if (a === 100 && b >= 64 && b <= 127) return 'tailscale';
  if (a === 169 && b === 254) return 'link-local';
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'private';
  if (a === 192 && b === 51 && c === 100) return 'documentation';
  if (a === 203 && b === 0 && c === 113) return 'documentation';
  if (a >= 224) return 'multicast';
  if (a === 0 || (a === 192 && b === 0) || (a === 192 && b === 88 && c === 99) || (a === 198 && (b === 18 || b === 19))) return 'reserved';
  return 'public';
}

function ipv6Scope(parts) {
  const zeros = count => parts.slice(0, count).every(part => part === 0);
  if (parts.every(part => part === 0)) return 'reserved';
  if (zeros(7) && parts[7] === 1) return 'loopback';
  if (zeros(5) && parts[5] === 0xffff) {
    return ipv4Scope([(parts[6] >> 8) & 0xff, parts[6] & 0xff, (parts[7] >> 8) & 0xff, parts[7] & 0xff]);
  }
  if (parts[0] === 0xfd7a && parts[1] === 0x115c && parts[2] === 0xa1e0) return 'tailscale';
  if ((parts[0] & 0xffc0) === 0xfe80) return 'link-local';
  if ((parts[0] & 0xfe00) === 0xfc00) return 'private';
  if ((parts[0] & 0xff00) === 0xff00) return 'multicast';
  if (parts[0] === 0x2001 && parts[1] === 0x0db8) return 'documentation';
  if (parts[0] === 0x0064 && parts[1] === 0xff9b) return 'reserved';
  return 'public';
}

export function ipScope(value) {
  if (typeof value !== 'string') return 'invalid';
  const input = value.trim().replace(/^\[/, '').replace(/\]$/, '').split('%')[0];
  const ipv4 = parseIpv4(input);
  if (ipv4) return ipv4Scope(ipv4);
  const ipv6 = parseIpv6(input);
  if (ipv6) return ipv6Scope(ipv6);
  return 'invalid';
}

export function isPublicIpAddress(value) {
  return ipScope(value) === 'public';
}

export function isPubliclyExposedListenerAddress(value) {
  if (typeof value !== 'string') return false;
  const input = value.trim().replace(/^\[/, '').replace(/\]$/, '');
  if (input === '*' || input === '0.0.0.0' || input === '::') return true;
  return isPublicIpAddress(input);
}
