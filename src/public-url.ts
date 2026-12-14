const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function parseIpv4(host: string): number[] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function isPrivateIpv4([a, b, c]: number[]): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 6to4 relay anycast
  if (a === 192 && b === 168) return true; // private
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function parseIpv6(host: string): number[] | null {
  const lower = host.toLowerCase();
  if (lower.includes('%')) return null;
  let normalized = lower;
  if (normalized.includes('.')) {
    const lastColon = normalized.lastIndexOf(':');
    if (lastColon < 0) return null;
    const ipv4 = parseIpv4(normalized.slice(lastColon + 1));
    if (!ipv4) return null;
    const high = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const low = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${high}:${low}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const parseGroups = (part: string): number[] | null => {
    if (!part) return [];
    const groups: number[] = [];
    for (const group of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      groups.push(Number.parseInt(group, 16));
    }
    return groups;
  };
  let groups: number[];
  if (halves.length === 2) {
    const left = parseGroups(halves[0]);
    const right = parseGroups(halves[1]);
    if (!left || !right) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array<number>(missing).fill(0), ...right];
  } else {
    const parsed = parseGroups(normalized);
    if (!parsed || parsed.length !== 8) return null;
    groups = parsed;
  }
  return groups;
}

function isPublicIpv6(groups: number[]): boolean {
  const [g0, g1] = groups;
  if (groups.every((group) => group === 0)) return false; // ::
  if (g0 === 0 && g1 === 0 && groups.slice(2, 7).every((g) => g === 0) && groups[7] === 1) {
    return false; // ::1
  }
  if (groups.slice(0, 5).every((g) => g === 0) && (groups[5] === 0xffff || groups[5] === 0)) {
    return false; // IPv4-mapped and IPv4-compatible
  }
  if ((g0 & 0xfe00) === 0xfc00) return false; // ULA fc00::/7
  if ((g0 & 0xffc0) === 0xfe80) return false; // link-local fe80::/10
  if ((g0 & 0xffc0) === 0xfec0) return false; // deprecated site-local fec0::/10
  if ((g0 & 0xff00) === 0xff00) return false; // multicast ff00::/8
  if (g0 === 0x2001 && g1 === 0x0db8) return false; // documentation 2001:db8::/32
  if (g0 === 0x2001 && g1 < 0x0200) return false; // IETF assignments incl. Teredo/ORCHID 2001::/23
  if (g0 === 0x2002) return false; // 6to4 2002::/16
  if ((g0 & 0xfff0) === 0x3ff0 && (g1 & 0xf000) === 0) return false; // documentation 3fff::/20
  return (g0 & 0xe000) === 0x2000; // global unicast 2000::/3
}

export function isPublicHostname(input: string): boolean {
  if (typeof input !== 'string') return false;
  let host = input.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  host = host.replace(/\.+$/, '');
  if (!host || host.length > 253 || host.includes('%')) return false;
  if (host.includes(':')) {
    const groups = parseIpv6(host);
    return groups !== null && isPublicIpv6(groups);
  }
  if (host === 'localhost' || BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return false;
  }
  const labels = host.split('.');
  if (labels.length < 2) return false;
  if (labels.every((label) => /^\d+$/.test(label))) {
    const octets = parseIpv4(host);
    return octets !== null && !isPrivateIpv4(octets);
  }
  if (labels.some((label) => !LABEL_RE.test(label))) return false;
  if (/^\d+$/.test(labels[labels.length - 1])) return false;
  return true;
}

export function isPublicHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  return isPublicHostname(url.hostname);
}
