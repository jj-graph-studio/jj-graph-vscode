import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { getGitExecutable } from './jjClient';

export const MAX_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024; // 2 MiB
const BINARY_SNIFF_BYTES = 8192;

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function isBinaryBuffer(buf: Uint8Array): boolean {
  const limit = Math.min(buf.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function formatBinaryPlaceholder(size: number, digest: string): string {
  return `Binary file (${formatBytes(size)}, sha256: ${digest.slice(0, 12)}) — content not shown in text diff.\n`;
}

export function formatLargeFilePlaceholder(size: number, oid?: string): string {
  const suffix = oid ? `, oid: ${oid.slice(0, 12)}` : '';
  return `Large file (${formatBytes(size)}${suffix}) — content omitted from diff preview.\n`;
}

export function formatDiffBuffer(buf: Buffer): string {
  if (isBinaryBuffer(buf)) {
    const digest = createHash('sha256').update(buf).digest('hex');
    return formatBinaryPlaceholder(buf.length, digest);
  }
  if (buf.length > MAX_TEXT_PREVIEW_BYTES) {
    return formatLargeFilePlaceholder(buf.length);
  }
  return buf.toString('utf8');
}

export interface BatchCheckEntry {
  key: string;
  spec: string;
  oid?: string;
  type?: string;
  size?: number;
  missing: boolean;
}

export function parseBatchCheck(
  stdout: string,
  items: readonly { key: string; spec: string }[],
): BatchCheckEntry[] {
  const lines = stdout.split('\n');
  const results: BatchCheckEntry[] = [];
  for (let i = 0; i < items.length; i++) {
    const line = (lines[i] ?? '').replace(/\r$/, '');
    const item = items[i];
    if (!line || line.endsWith(' missing')) {
      results.push({ ...item, missing: true });
      continue;
    }
    const parts = line.split(' ');
    if (parts.length !== 3) {
      results.push({ ...item, missing: true });
      continue;
    }
    const size = Number(parts[2]);
    if (!Number.isFinite(size) || size < 0) {
      results.push({ ...item, missing: true });
      continue;
    }
    results.push({ ...item, oid: parts[0], type: parts[1], size, missing: false });
  }
  return results;
}

export function parseBatchBlobs(
  stdout: Buffer,
  expected: readonly { key: string; oid: string; size: number }[],
): Map<string, Buffer> {
  const map = new Map<string, Buffer>();
  let offset = 0;
  for (const item of expected) {
    if (offset >= stdout.length) break;
    const nl = stdout.indexOf(0x0a, offset);
    if (nl < 0) break;
    const header = stdout.subarray(offset, nl).toString('utf8').replace(/\r$/, '');
    offset = nl + 1;
    if (header.endsWith(' missing')) continue;
    const parts = header.split(' ');
    const size = Number(parts[2]);
    if (parts.length !== 3 || !Number.isFinite(size) || size < 0 || offset + size > stdout.length) {
      break;
    }
    map.set(item.key, stdout.subarray(offset, offset + size));
    offset += size;
    if (stdout[offset] === 0x0a) offset += 1;
  }
  return map;
}

function runGitBatch(
  gitDir: string,
  args: readonly string[],
  input: string,
  timeoutMs = 15_000,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(getGitExecutable(), [`--git-dir=${gitDir}`, ...args], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill();
      reject(Error('git cat-file timed out'));
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(Error(Buffer.concat(errChunks).toString('utf8') || `git exited with code ${code}`));
      } else {
        resolve(Buffer.concat(chunks));
      }
    });
    child.stdin.end(input, 'utf8');
  });
}

export interface RevisionContentCache {
  get(key: string): string | undefined;
  set(key: string, value: string, meta?: { binary?: boolean; large?: boolean }): void;
  has(key: string): boolean;
  isNonText(key: string): boolean;
  clear(): void;
}

export function createRevisionContentCache(
  maxEntries = 512,
  maxTotalBytes = 24 * 1024 * 1024,
): RevisionContentCache {
  const map = new Map<string, { value: string; bytes: number; binary: boolean; large: boolean }>();
  let totalBytes = 0;

  return {
    get(key) {
      const entry = map.get(key);
      if (!entry) return undefined;
      map.delete(key);
      map.set(key, entry);
      return entry.value;
    },
    has(key) {
      return map.has(key);
    },
    isNonText(key) {
      const entry = map.get(key);
      return !!entry && (entry.binary || entry.large);
    },
    set(key, value, meta) {
      const bytes = Buffer.byteLength(value, 'utf8');
      if (bytes > maxTotalBytes) return;
      const existing = map.get(key);
      if (existing) {
        totalBytes -= existing.bytes;
        map.delete(key);
      }
      map.set(key, { value, bytes, binary: !!meta?.binary, large: !!meta?.large });
      totalBytes += bytes;
      while (map.size > maxEntries || totalBytes > maxTotalBytes) {
        const oldestKey = map.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = map.get(oldestKey)!;
        totalBytes -= oldest.bytes;
        map.delete(oldestKey);
      }
    },
    clear() {
      map.clear();
      totalBytes = 0;
    },
  };
}

export function createSemaphore(limit = 6) {
  let active = 0;
  const queue: Array<() => void> = [];

  return async function run<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= limit) {
      await new Promise<void>((resolve) => queue.push(resolve));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}

export interface PreloadRequest {
  key: string;
  rev: string;
  path: string;
}

// Preload immutable blobs in 2 Git batch calls (batch-check + batch) so opening
// a multi-file commit never spawns 100+ concurrent `jj file show` processes or
// feeds multi-megabyte binary files into Monaco's diff engine.
export async function preloadGitBlobs(
  gitDir: string,
  requests: readonly PreloadRequest[],
  cache: RevisionContentCache,
): Promise<{ binaryKeys: Set<string>; largeKeys: Set<string> }> {
  const binaryKeys = new Set<string>();
  const largeKeys = new Set<string>();
  const todo: PreloadRequest[] = [];
  for (const r of requests) {
    if (cache.has(r.key)) {
      if (cache.isNonText(r.key)) binaryKeys.add(r.key);
    } else if (!/[\r\n]/.test(r.path) && !/[\r\n]/.test(r.rev)) {
      todo.push(r);
    }
  }
  if (!todo.length) return { binaryKeys, largeKeys };

  const items = todo.map((r) => ({ key: r.key, spec: `${r.rev}:${r.path}` }));
  const checkOut = await runGitBatch(
    gitDir,
    ['cat-file', '--batch-check'],
    `${items.map((i) => i.spec).join('\n')}\n`,
  );
  const checked = parseBatchCheck(checkOut.toString('utf8'), items);

  const toRead: Array<{ key: string; oid: string; size: number }> = [];
  for (const entry of checked) {
    if (entry.missing || entry.type !== 'blob' || !entry.oid || entry.size === undefined) continue;
    if (entry.size > MAX_TEXT_PREVIEW_BYTES) {
      cache.set(entry.key, formatLargeFilePlaceholder(entry.size, entry.oid), { large: true });
      largeKeys.add(entry.key);
      continue;
    }
    toRead.push({ key: entry.key, oid: entry.oid, size: entry.size });
  }

  if (!toRead.length) return { binaryKeys, largeKeys };

  // Deduplicate identical blob OIDs (e.g. copied files) while mapping back to all keys.
  const uniqueOids: Array<{ key: string; oid: string; size: number }> = [];
  const keysByOid = new Map<string, string[]>();
  for (const item of toRead) {
    let list = keysByOid.get(item.oid);
    if (!list) {
      list = [];
      keysByOid.set(item.oid, list);
      uniqueOids.push(item);
    }
    list.push(item.key);
  }

  const batchOut = await runGitBatch(
    gitDir,
    ['cat-file', '--batch'],
    `${uniqueOids.map((i) => i.oid).join('\n')}\n`,
    30_000,
  );
  const blobs = parseBatchBlobs(batchOut, uniqueOids);
  for (const item of uniqueOids) {
    const buf = blobs.get(item.key);
    if (!buf) continue;
    const binary = isBinaryBuffer(buf);
    const formatted = formatDiffBuffer(buf);
    for (const key of keysByOid.get(item.oid) ?? []) {
      cache.set(key, formatted, { binary });
      if (binary) binaryKeys.add(key);
    }
  }

  return { binaryKeys, largeKeys };
}
