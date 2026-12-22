import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import {
  buildPublicationSearchText,
  coverUrlPriority,
  extractNeededIsvFiles,
  isValidInducksPerson,
  normalizeInducksIssueNumber,
  parseInducksPageCount,
  parseIsvLine,
  parseSummaryCodes,
  resolveInducksCoverUrl,
  type InducksSiteInfo,
} from './inducks-isv.utils';

function buildTarArchive(entries: Array<{ name: string; content: string }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.content, 'utf8');
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, Math.min(entry.name.length, 100), 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    blocks.push(header);
    blocks.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

describe('inducks-isv.utils', () => {
  it('parses caret-delimited ISV lines with trailing delimiter and CRLF', () => {
    expect(parseIsvLine('it/TL^it^it^Topolino (libretto)^\r')).toEqual(['it/TL', 'it', 'it', 'Topolino (libretto)']);
    expect(parseIsvLine('a^b\0c^d^')).toEqual(['a', 'bc', 'd']);
  });

  it('parses comma-bounded summary codes without duplicates', () => {
    expect(parseSummaryCodes(',TFa,GCa,TFa,')).toEqual(['TFa', 'GCa']);
    expect(parseSummaryCodes('')).toEqual([]);
  });

  it('filters fake and sentinel Inducks person codes', () => {
    expect(isValidInducksPerson('TFa', 'Tito Faraci', 'N')).toBe(true);
    expect(isValidInducksPerson('-', '(no one)', 'N')).toBe(false);
    expect(isValidInducksPerson('?', '?', 'Y')).toBe(false);
    expect(isValidInducksPerson('b/w', 'Black and white', 'N')).toBe(false);
    expect(isValidInducksPerson('Unknown', 'Unknown creator', 'Y')).toBe(false);
  });

  it('parses Inducks page counts including cover additions and uncertain markers', () => {
    expect(parseInducksPageCount('184')).toBe(184);
    expect(parseInducksPageCount('164+4')).toBe(168);
    expect(parseInducksPageCount('164?')).toBe(164);
    expect(parseInducksPageCount('?')).toBeNull();
    expect(parseInducksPageCount('')).toBeNull();
  });

  it('normalizes issue numbers while preserving zero and variant suffixes', () => {
    expect(normalizeInducksIssueNumber('03500')).toBe('3500');
    expect(normalizeInducksIssueNumber('0001')).toBe('1');
    expect(normalizeInducksIssueNumber('0')).toBe('0');
    expect(normalizeInducksIssueNumber('03500B')).toBe('3500b');
  });

  it('builds publication search text with parentheticals stripped and aliases included', () => {
    expect(buildPublicationSearchText('Topolino (libretto)', ['Topolino'])).toBe('topolino libretto | topolino');
  });

  it('resolves outducks cover URLs through inducks hr.php proxy and prioritizes full images over thumbnails', () => {
    const sites = new Map<string, InducksSiteInfo>([
      ['webusers', { urlbase: 'https://outducks.org/webusers/webusers/', isImage: true }],
      ['thumbnails', { urlbase: 'https://outducks.org/thumbnails/', isImage: true }],
      ['dbp/other', { urlbase: 'https://example.org/scans/', isImage: false }],
    ]);

    expect(resolveInducksCoverUrl('webusers', '2022/12/it_tl_3500a_001.jpg', sites)).toBe(
      'https://inducks.org/hr.php?normalsize=1&image=https%3A%2F%2Foutducks.org%2Fwebusers%2Fwebusers%2F2022%2F12%2Fit_tl_3500a_001.jpg',
    );
    expect(coverUrlPriority('webusers', 'Y', sites)).toBeGreaterThan(coverUrlPriority('thumbnails', 'Y', sites));
    expect(coverUrlPriority('thumbnails', 'Y', sites)).toBeGreaterThan(coverUrlPriority('thumbnails', 'N', sites));
    expect(coverUrlPriority('dbp/other', 'Y', sites)).toBe(0);
  });

  it('extracts only requested ISV files from a tgz stream safely', async () => {
    const tar = buildTarArchive([
      { name: 'isv/inducks_publication.isv', content: 'publicationcode^title^\nit/TL^Topolino (libretto)^\n' },
      { name: 'isv/ignored_file.isv', content: 'ignored^\n' },
      { name: '../../../etc/passwd', content: 'nope' },
    ]);
    const tgz = gzipSync(tar);
    const destDir = await mkdtemp(join(tmpdir(), 'inducks-test-'));
    try {
      const files = await extractNeededIsvFiles(Readable.from([tgz]), destDir, new Set(['inducks_publication.isv']));
      expect([...files.keys()]).toEqual(['inducks_publication.isv']);
      const content = await readFile(files.get('inducks_publication.isv')!, 'utf8');
      expect(content).toContain('Topolino (libretto)');
    } finally {
      await rm(destDir, { recursive: true, force: true });
    }
  });
});
