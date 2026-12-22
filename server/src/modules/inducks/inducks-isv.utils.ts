import { createReadStream, createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';

export interface InducksSiteInfo {
  urlbase: string;
  isImage: boolean;
}

const TAR_BLOCK_SIZE = 512;
const MAX_SINGLE_ISV_BYTES = 512 * 1024 * 1024;
const MAX_TOTAL_EXTRACTED_BYTES = 1536 * 1024 * 1024;

const INVALID_PERSON_CODES = new Set(['', '-', '?', 'b/w', 'unknown']);
const LEADING_ZEROS = /^0+(?=\d)/;
const PARENTHETICAL = /\s*\([^)]*\)/g;

export function stripNullBytes(value: string): string {
  return value.includes('\0') ? value.replace(/\0/g, '') : value;
}

export function parseIsvLine(line: string): string[] {
  const clean = stripNullBytes(line.endsWith('\r') ? line.slice(0, -1) : line);
  const trimmed = clean.endsWith('^') ? clean.slice(0, -1) : clean;
  return trimmed.split('^');
}

export async function streamIsvFile(filePath: string, onRow: (row: Record<string, string>) => void | Promise<void>): Promise<void> {
  const stream = createReadStream(filePath, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  let headers: string[] | null = null;
  try {
    for await (const line of rl) {
      if (!line) continue;
      if (!headers) {
        headers = parseIsvLine(line);
        continue;
      }
      const cols = parseIsvLine(line);
      const record: Record<string, string> = {};
      for (let i = 0; i < headers.length; i += 1) {
        record[headers[i]] = cols[i] ?? '';
      }
      await onRow(record);
    }
  } finally {
    rl.close();
    stream.destroy();
  }
}

export function parseSummaryCodes(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const code = part.trim();
    if (!code || seen.has(code)) continue;
    seen.add(code);
    out.push(code);
  }
  return out;
}

export function isValidInducksPerson(code: string, fullName: string | undefined, isFake?: string): boolean {
  const trimmedCode = code.trim();
  if (!trimmedCode || INVALID_PERSON_CODES.has(trimmedCode.toLowerCase())) return false;
  if (isFake === 'Y') return false;
  const trimmedName = fullName?.trim() ?? '';
  if (!trimmedName || trimmedName === '?' || trimmedName === '(no one)') return false;
  return true;
}

export function parseInducksPageCount(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Inducks page counts can look like "184", "164+4", or "164?".
  const parts = trimmed.split('+');
  let total = 0;
  let foundAny = false;
  for (const part of parts) {
    const match = /^\s*(\d+)/.exec(part);
    if (!match) return null;
    total += parseInt(match[1], 10);
    foundAny = true;
  }
  if (!foundAny || !Number.isFinite(total) || total <= 0 || total > 10_000) return null;
  return total;
}

export function normalizeInducksIssueNumber(raw: string): string {
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (!trimmed) return '';
  return trimmed.replace(LEADING_ZEROS, '').toLowerCase();
}

export function normalizePublicationText(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function buildPublicationSearchText(title: string, aliases: readonly string[]): string {
  const parts = new Set<string>();
  const add = (value: string) => {
    const norm = normalizePublicationText(value);
    if (norm) parts.add(norm);
    const stripped = normalizePublicationText(value.replace(PARENTHETICAL, ' '));
    if (stripped) parts.add(stripped);
  };
  add(title);
  for (const alias of aliases) add(alias);
  return [...parts].join(' | ');
}

export function resolveInducksCoverUrl(siteCode: string, url: string, sites: ReadonlyMap<string, InducksSiteInfo>): string | null {
  const cleanUrl = url.trim();
  if (!cleanUrl) return null;
  const site = sites.get(siteCode);
  if (!site || !site.urlbase) return null;
  const base = site.urlbase.trim();
  if (!base) return null;
  const full = `${base}${cleanUrl}`;
  if (base.toLowerCase().includes('outducks')) {
    return `https://inducks.org/hr.php?normalsize=1&image=${encodeURIComponent(full)}`;
  }
  if (full.startsWith('https://') || full.startsWith('http://')) {
    return full;
  }
  return null;
}

export function coverUrlPriority(siteCode: string, isPublic: string, sites: ReadonlyMap<string, InducksSiteInfo>): number {
  const site = sites.get(siteCode);
  if (!site || !site.isImage) return 0;
  const publicPenalty = isPublic === 'N' ? 0 : 10;
  if (!siteCode.startsWith('thumbnails')) return publicPenalty + 3;
  if (siteCode === 'thumbnails') return publicPenalty + 2;
  return publicPenalty + 1;
}

function readTarString(buf: Buffer, start: number, end: number): string {
  const slice = buf.subarray(start, end);
  const zeroIdx = slice.indexOf(0);
  return slice.subarray(0, zeroIdx === -1 ? slice.length : zeroIdx).toString('utf8');
}

function parseTarOctal(buf: Buffer, start: number, end: number): number {
  const str = readTarString(buf, start, end).trim();
  if (!str) return 0;
  const parsed = parseInt(str, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function isZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function safeBaseName(entryPath: string): string {
  const normalized = entryPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = normalized.split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

/**
 * Streams a `.tgz` archive directly through gunzip + a minimal POSIX/USTAR tar parser,
 * writing only files whose basename is in `neededFiles` into `destDir`.
 * Rejects oversized entries to protect against archive bombs and never follows tar paths outside `destDir`.
 */
export async function extractNeededIsvFiles(tgzStream: Readable, destDir: string, neededFiles: ReadonlySet<string>): Promise<Map<string, string>> {
  const gunzip = createGunzip();
  tgzStream.pipe(gunzip);

  const extracted = new Map<string, string>();
  let totalExtracted = 0;

  let state: 'header' | 'body' | 'padding' | 'longname' = 'header';
  let headerBuf: Buffer = Buffer.alloc(0);
  let remainingBody = 0;
  let remainingPadding = 0;
  let currentWriteStream: ReturnType<typeof createWriteStream> | null = null;
  let longNameChunks: Buffer[] = [];
  let pendingLongName: string | null = null;

  const closeCurrentStream = async (): Promise<void> => {
    if (!currentWriteStream) return;
    const stream = currentWriteStream;
    currentWriteStream = null;
    await new Promise<void>((resolve, reject) => {
      stream.once('error', reject);
      stream.end(() => resolve());
    });
  };

  const writeChunkToStream = async (stream: ReturnType<typeof createWriteStream>, chunk: Buffer): Promise<void> => {
    if (stream.write(chunk)) return;
    await new Promise<void>((resolve, reject) => {
      stream.once('drain', resolve);
      stream.once('error', reject);
    });
  };

  try {
    for await (const rawChunk of gunzip) {
      let chunk = rawChunk as Buffer;
      let offset = 0;

      while (offset < chunk.length) {
        if (state === 'header') {
          const needed = TAR_BLOCK_SIZE - headerBuf.length;
          const take = Math.min(needed, chunk.length - offset);
          headerBuf =
            headerBuf.length === 0 ? chunk.subarray(offset, offset + take) : Buffer.concat([headerBuf, chunk.subarray(offset, offset + take)]);
          offset += take;
          if (headerBuf.length < TAR_BLOCK_SIZE) break;

          const block = headerBuf;
          headerBuf = Buffer.alloc(0);

          if (isZeroBlock(block)) {
            continue;
          }

          const typeFlag = String.fromCharCode(block[156]);
          const size = parseTarOctal(block, 124, 136);
          const pad = (TAR_BLOCK_SIZE - (size % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;

          if (typeFlag === 'L') {
            if (size > 65_536) throw new Error('Inducks archive contains an oversized GNU longname entry');
            longNameChunks = [];
            remainingBody = size;
            remainingPadding = pad;
            state = 'longname';
            continue;
          }

          const rawName = readTarString(block, 0, 100);
          const prefix = readTarString(block, 345, 500);
          const entryName = pendingLongName ?? (prefix ? `${prefix}/${rawName}` : rawName);
          pendingLongName = null;

          const isRegularFile = typeFlag === '0' || typeFlag === '\0';
          const baseName = safeBaseName(entryName);

          if (isRegularFile && neededFiles.has(baseName)) {
            if (size > MAX_SINGLE_ISV_BYTES) {
              throw new Error(`Inducks ISV file ${baseName} exceeds maximum allowed size`);
            }
            totalExtracted += size;
            if (totalExtracted > MAX_TOTAL_EXTRACTED_BYTES) {
              throw new Error('Inducks ISV archive exceeds maximum extracted size limit');
            }
            const targetPath = join(destDir, baseName);
            extracted.set(baseName, targetPath);
            currentWriteStream = createWriteStream(targetPath);
          }

          remainingBody = size;
          remainingPadding = pad;
          if (remainingBody > 0) {
            state = 'body';
          } else {
            await closeCurrentStream();
            state = remainingPadding > 0 ? 'padding' : 'header';
          }
        } else if (state === 'longname') {
          const take = Math.min(remainingBody, chunk.length - offset);
          longNameChunks.push(chunk.subarray(offset, offset + take));
          offset += take;
          remainingBody -= take;
          if (remainingBody === 0) {
            pendingLongName = Buffer.concat(longNameChunks).toString('utf8').replace(/\0+$/, '');
            longNameChunks = [];
            state = remainingPadding > 0 ? 'padding' : 'header';
          }
        } else if (state === 'body') {
          const take = Math.min(remainingBody, chunk.length - offset);
          if (currentWriteStream) {
            await writeChunkToStream(currentWriteStream, chunk.subarray(offset, offset + take));
          }
          offset += take;
          remainingBody -= take;
          if (remainingBody === 0) {
            await closeCurrentStream();
            state = remainingPadding > 0 ? 'padding' : 'header';
          }
        } else {
          const take = Math.min(remainingPadding, chunk.length - offset);
          offset += take;
          remainingPadding -= take;
          if (remainingPadding === 0) {
            state = 'header';
          }
        }
      }
      // Help GC drop references to processed chunk buffers.
      chunk = Buffer.alloc(0);
    }
    await closeCurrentStream();
  } catch (err) {
    if (currentWriteStream) {
      currentWriteStream.destroy();
      currentWriteStream = null;
    }
    gunzip.destroy();
    throw err;
  }

  return extracted;
}
