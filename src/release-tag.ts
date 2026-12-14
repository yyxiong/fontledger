export function nextDataTag(tags: string[]): string {
  const versions = tags
    .map((tag) => tag.match(/^data-v(\d+)\.(\d+)\.(\d+)$/))
    .filter((match): match is RegExpMatchArray => Boolean(match))
    .map((match) => ({ major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }))
    .sort((a, b) => b.major - a.major || b.minor - a.minor || b.patch - a.patch);

  if (versions.length === 0) return 'data-v0.1.0';
  const latest = versions[0];
  return `data-v${latest.major}.${latest.minor}.${latest.patch + 1}`;
}
