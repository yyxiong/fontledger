import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export const ROOT = resolve(process.cwd());

// 测试可通过 setDataDir 指向临时目录；生产默认 datasets/。
let dataDir = resolve(ROOT, 'datasets');

export function getDataDir(): string {
  return dataDir;
}

export function setDataDir(path: string): void {
  dataDir = resolve(path);
}

export function sha256(input: string | Uint8Array | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function stableId(prefix: string, parts: unknown[]): string {
  const key = JSON.stringify(parts);
  return `${prefix}_${sha256(key).slice(0, 16)}`;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as object).sort()) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value), null, 2) + '\n';
}

const SPDX_DEFINITION_URL = 'https://spdx.org/licenses';

export function licenseDefinitionUrl(spdxId: string | null | undefined): string | undefined {
  if (!spdxId) return undefined;
  return `${SPDX_DEFINITION_URL}/${encodeURIComponent(spdxId)}.html`;
}

export async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, stableStringify(value), 'utf8');
}

export async function readJson<T = unknown>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf8')) as T;
}

export async function readJsonSafe<T = unknown>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

const PRIVATE_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '0.0.0.0',
]);

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (PRIVATE_HOSTS.has(host)) return true;
  if (/^10\./.test(host)) return true;
  if (/^192\.168\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (/^169\.254\./.test(host)) return true;
  if (/^(fc|fd|fe[89ab])[0-9a-f]:/i.test(host)) return true;
  return false;
}

export interface FetchResult {
  text: string;
  finalUrl: string;
  sha256: string;
  fetchedAt: string;
  contentType: string | null;
  etag: string | null;
  // 条件请求命中 304 时为 true，此时 text/sha256 无内容。
  notModified?: boolean;
}

export async function safeFetchText(
  inputUrl: string,
  options: {
    maxBytes?: number;
    timeoutMs?: number;
    headers?: Record<string, string>;
    maxRedirects?: number;
    // 允许 304 Not Modified 作为正常返回（ETag 条件请求）。
    allowNotModified?: boolean;
  } = {},
): Promise<FetchResult> {
  const maxBytes = options.maxBytes ?? 1_000_000;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const maxRedirects = options.maxRedirects ?? 3;
  let url = inputUrl;

  for (let redirects = 0; redirects <= maxRedirects; redirects++) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') {
      throw new Error(`Refusing non-https URL: ${url}`);
    }
    if (isPrivateHost(parsed.hostname)) {
      throw new Error(`Refusing private host: ${parsed.hostname}`);
    }

    const response = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'user-agent': 'FontLedger-data-pipeline/0.1 (+https://github.com/yyxiong/fontledger)',
        ...options.headers,
      },
    });

    if (response.status >= 300 && response.status < 400) {
      if (response.status === 304 && options.allowNotModified) {
        return {
          text: '',
          finalUrl: url,
          sha256: '',
          fetchedAt: new Date().toISOString(),
          contentType: response.headers.get('content-type'),
          etag: response.headers.get('etag'),
          notModified: true,
        };
      }
      const location = response.headers.get('location');
      if (!location) throw new Error(`Redirect without Location: ${url}`);
      url = new URL(location, url).toString();
      continue;
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} for ${url}`);
    }

    const declared = response.headers.get('content-length');
    if (declared && Number(declared) > maxBytes) {
      throw new Error(`Response too large (content-length ${declared}): ${url}`);
    }

    const reader = response.body?.getReader();
    if (!reader) throw new Error(`No response body: ${url}`);
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const buffer = Buffer.from(value);
      total += buffer.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Response exceeded ${maxBytes} bytes: ${url}`);
      }
      chunks.push(buffer);
    }

    const bytes = Buffer.concat(chunks);
    return {
      text: bytes.toString('utf8'),
      finalUrl: url,
      sha256: sha256(bytes),
      fetchedAt: new Date().toISOString(),
      contentType: response.headers.get('content-type'),
      etag: response.headers.get('etag'),
    };
  }

  throw new Error(`Too many redirects: ${inputUrl}`);
}

export function parseArgs(): { command: string; args: string[] } {
  const [command, ...args] = process.argv.slice(2);
  return { command: command ?? 'help', args };
}
