const DATA_TAG = /^data-v(\d+)\.(\d+)\.(\d+)$/;

export function assertDataTag(tag: string): string {
  const value = tag.trim();
  const match = value.match(DATA_TAG);
  if (!match) {
    throw new Error(`invalid data tag: ${JSON.stringify(tag)} (expected data-v<major>.<minor>.<patch>)`);
  }
  if (match.slice(1).some((part) => part.length > 1 && part.startsWith('0'))) {
    throw new Error(`invalid data tag: ${JSON.stringify(tag)} (numeric parts must not have leading zeros)`);
  }
  return value;
}

export function resolveDataTag(tags: string[], explicit?: string | null): string {
  const value = explicit?.trim();
  return value ? assertDataTag(value) : nextDataTag(tags);
}

export function nextDataTag(tags: string[]): string {
  const versions = tags
    .map((tag) => tag.match(DATA_TAG))
    .filter((match): match is RegExpMatchArray => Boolean(match))
    .map((match) => ({ major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }))
    .sort((a, b) => b.major - a.major || b.minor - a.minor || b.patch - a.patch);

  if (versions.length === 0) return 'data-v0.1.0';
  const latest = versions[0];
  return `data-v${latest.major}.${latest.minor}.${latest.patch + 1}`;
}
