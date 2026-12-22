import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { CronExpression } from '@nestjs/schedule';
import { sql } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { InducksSyncStatus } from '@bookorbit/types';

import { SystemCron } from '../../common/decorators/system-cron.decorator';
import { sanitizeLogValue } from '../../common/utils/log-sanitize.utils';
import { DB } from '../../db';
import * as schema from '../../db/schema';
import {
  buildPublicationSearchText,
  coverUrlPriority,
  extractNeededIsvFiles,
  type InducksSiteInfo,
  isValidInducksPerson,
  normalizeInducksIssueNumber,
  parseInducksPageCount,
  parseSummaryCodes,
  resolveInducksCoverUrl,
  streamIsvFile,
  stripNullBytes,
} from './inducks-isv.utils';
import { INDUCKS_SYNC_STATE_ID, InducksRepository } from './inducks.repository';

type Db = NodePgDatabase<typeof schema>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export const INDUCKS_ISV_DUMP_URL = 'https://inducks.org/inducks/isv.tgz';
const INDUCKS_SYNC_ADVISORY_LOCK_KEY = 'bookorbit:inducks:isv_sync';
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const BATCH_SIZE = 2_000;

const NEEDED_ISV_FILES = new Set([
  'inducks_country.isv',
  'inducks_site.isv',
  'inducks_publisher.isv',
  'inducks_person.isv',
  'inducks_publicationname.isv',
  'inducks_publication.isv',
  'inducks_character.isv',
  'inducks_charactername.isv',
  'inducks_story.isv',
  'inducks_storyversion.isv',
  'inducks_publishingjob.isv',
  'inducks_entryjob.isv',
  'inducks_entry.isv',
  'inducks_entryurl.isv',
  'inducks_issue.isv',
]);

interface PublicationLookupRow {
  publicationCode: string;
  countryCode: string | null;
  languageCode: string | null;
  title: string;
  aliases: string[];
  searchText: string;
}

@Injectable()
export class InducksSyncService {
  private readonly logger = new Logger(InducksSyncService.name);
  private inFlight: Promise<InducksSyncStatus> | null = null;

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly repository: InducksRepository,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  getStatus(): Promise<InducksSyncStatus> {
    return this.repository.getSyncStatus();
  }

  /**
   * Starts an asynchronous sync if none is currently running and returns the live status immediately,
   * so HTTP requests do not time out while downloading and indexing the daily dump.
   */
  async triggerSync(options: { force?: boolean } = {}): Promise<InducksSyncStatus> {
    if (this.inFlight) {
      return this.repository.getSyncStatus();
    }
    await this.repository.markSyncStarted();
    const run = this.sync(options).finally(() => {
      if (this.inFlight === run) this.inFlight = null;
    });
    this.inFlight = run;
    void run.catch(() => undefined);
    return this.repository.getSyncStatus();
  }

  /** Triggered when Inducks is enabled for the first time and the local index has never been built. */
  async ensureInitialSyncIfNeeded(): Promise<void> {
    const status = await this.repository.getSyncStatus();
    if (status.status === 'ready' && status.issueCount > 0) return;
    if (status.status === 'syncing' || this.inFlight) return;
    await this.triggerSync({ force: false });
  }

  /** Runs daily right after Inducks refreshes its ISV dump (~03:00-04:00 UTC). */
  @SystemCron(CronExpression.EVERY_DAY_AT_5AM)
  async scheduledSync(): Promise<void> {
    if (!this.moduleRef) return;
    const { ProviderConfigService } = await import('../metadata-preferences/provider-config.service.js');
    const providerConfig = this.moduleRef.get(ProviderConfigService, { strict: false });
    if (!providerConfig) return;
    const config = await providerConfig.getConfig();
    if (!config.inducks.enabled) return;
    if (this.inFlight) return;
    await this.sync({ force: false });
  }

  async sync(options: { force?: boolean; archivePath?: string } = {}): Promise<InducksSyncStatus> {
    const startedAt = Date.now();
    const force = options.force === true;
    this.logger.log(`[inducks.sync] [start] force=${force} - Inducks ISV sync started`);

    let tempDir: string | null = null;
    try {
      await this.repository.markSyncStarted();
      const prevMeta = await this.repository.getSyncMetadata();

      let etag: string | null = prevMeta?.sourceEtag ?? null;
      let lastModified: string | null = prevMeta?.sourceLastModified ?? null;
      let files: Map<string, string>;

      tempDir = await mkdtemp(join(tmpdir(), 'bookorbit-inducks-'));

      if (options.archivePath) {
        const { createReadStream } = await import('node:fs');
        files = await extractNeededIsvFiles(createReadStream(options.archivePath), tempDir, NEEDED_ISV_FILES);
      } else {
        const headers: Record<string, string> = { 'User-Agent': 'BookOrbit/inducks-sync' };
        if (!force && prevMeta?.status === 'ready') {
          if (prevMeta.sourceEtag) headers['If-None-Match'] = prevMeta.sourceEtag;
          if (prevMeta.sourceLastModified) headers['If-Modified-Since'] = prevMeta.sourceLastModified;
        }

        const response = await fetch(INDUCKS_ISV_DUMP_URL, {
          headers,
          signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
        });

        if (response.status === 304) {
          const durationMs = Date.now() - startedAt;
          await this.repository.markSyncUnchanged(durationMs);
          this.logger.log(`[inducks.sync] [end] durationMs=${durationMs} unchanged=true - Inducks ISV dump unchanged`);
          return this.repository.getSyncStatus();
        }

        if (!response.ok || !response.body) {
          throw new Error(`Inducks ISV download returned HTTP ${response.status}`);
        }

        etag = response.headers.get('etag');
        lastModified = response.headers.get('last-modified');

        const nodeStream = Readable.fromWeb(response.body as unknown as NodeReadableStream);
        files = await extractNeededIsvFiles(nodeStream, tempDir, NEEDED_ISV_FILES);
      }

      for (const required of ['inducks_publication.isv', 'inducks_issue.isv', 'inducks_entry.isv']) {
        if (!files.has(required)) {
          throw new Error(`Inducks ISV archive missing required file ${required}`);
        }
      }

      const counts = await this.importExtractedFiles(files, { etag, lastModified, startedAt });
      const durationMs = Date.now() - startedAt;

      this.logger.log(
        `[inducks.sync] [end] durationMs=${durationMs} publications=${counts.publicationCount} issues=${counts.issueCount} characters=${counts.characterCount} - Inducks ISV sync completed`,
      );
      return this.repository.getSyncStatus();
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const errorClass = err instanceof Error ? err.constructor.name : 'UnknownError';
      const rawMessage = err instanceof Error ? err.message : String(err);
      const safeMessage = sanitizeLogValue(rawMessage.slice(0, 300));
      this.logger.error(`[inducks.sync] [fail] durationMs=${durationMs} errorClass=${errorClass} error="${safeMessage}" - Inducks ISV sync failed`);
      await this.repository.markSyncFailed(rawMessage.slice(0, 500), durationMs).catch(() => undefined);
      throw err;
    } finally {
      if (tempDir) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  private async importExtractedFiles(
    files: Map<string, string>,
    meta: { etag: string | null; lastModified: string | null; startedAt: number },
  ): Promise<{ publicationCount: number; issueCount: number; characterCount: number }> {
    // Load small reference tables into bounded in-memory maps (~4 MB total).
    const countryDefaultLang = new Map<string, string>();
    const countryFile = files.get('inducks_country.isv');
    if (countryFile) {
      await streamIsvFile(countryFile, (row) => {
        const code = row.countrycode?.trim();
        const lang = row.defaultlanguage?.trim();
        if (code && lang) countryDefaultLang.set(code, lang);
      });
    }

    const sites = new Map<string, InducksSiteInfo>();
    const siteFile = files.get('inducks_site.isv');
    if (siteFile) {
      await streamIsvFile(siteFile, (row) => {
        const code = row.sitecode?.trim();
        const urlbase = row.urlbase?.trim();
        if (code && urlbase) {
          sites.set(code, { urlbase, isImage: row.images === 'Y' });
        }
      });
    }

    const publishers = new Map<string, string>();
    const publisherFile = files.get('inducks_publisher.isv');
    if (publisherFile) {
      await streamIsvFile(publisherFile, (row) => {
        const id = row.publisherid?.trim();
        const name = row.publishername?.trim();
        if (id && name) publishers.set(id, name);
      });
    }

    const persons = new Map<string, string>();
    const personFile = files.get('inducks_person.isv');
    if (personFile) {
      await streamIsvFile(personFile, (row) => {
        const code = row.personcode?.trim();
        const fullName = row.fullname?.trim();
        if (code && isValidInducksPerson(code, fullName, row.isfake)) {
          persons.set(code, fullName);
        }
      });
    }

    const pubAliases = new Map<string, string[]>();
    const pubNameFile = files.get('inducks_publicationname.isv');
    if (pubNameFile) {
      await streamIsvFile(pubNameFile, (row) => {
        const code = row.publicationcode?.trim();
        const alias = row.publicationname?.trim();
        if (!code || !alias) return;
        const list = pubAliases.get(code) ?? [];
        if (!list.includes(alias)) list.push(alias);
        pubAliases.set(code, list);
      });
    }

    const publications: PublicationLookupRow[] = [];
    const pubFile = files.get('inducks_publication.isv')!;
    await streamIsvFile(pubFile, (row) => {
      const publicationCode = row.publicationcode?.trim();
      const title = row.title?.trim();
      if (!publicationCode || !title) return;
      const countryCode = row.countrycode?.trim() || null;
      const languageCode = row.languagecode?.trim() || (countryCode ? (countryDefaultLang.get(countryCode) ?? null) : null);
      const aliases = pubAliases.get(publicationCode) ?? [];
      publications.push({
        publicationCode,
        countryCode,
        languageCode,
        title,
        aliases,
        searchText: buildPublicationSearchText(title, aliases),
      });
    });

    const resolvePersonList = (summary: string | undefined): string[] => {
      const out: string[] = [];
      const seen = new Set<string>();
      for (const code of parseSummaryCodes(summary)) {
        const name = persons.get(code);
        if (!name || seen.has(name)) continue;
        seen.add(name);
        out.push(name);
      }
      return out;
    };

    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${INDUCKS_SYNC_ADVISORY_LOCK_KEY})::bigint)`);

      await createTempStagingTables(tx);

      // 1. Publications
      await flushBatches(publications, BATCH_SIZE, async (batch) => {
        await tx.execute(sql`
          INSERT INTO tmp_inducks_publications (publication_code, country_code, language_code, title, aliases, search_text)
          VALUES ${sql.join(
            batch.map(
              (p) => sql`(${p.publicationCode}, ${p.countryCode}, ${p.languageCode}, ${p.title}, ${toPgTextArray(p.aliases)}, ${p.searchText})`,
            ),
            sql`, `,
          )}
        `);
      });

      // 2. Character names (default + localized, preferring entries marked preferred='Y')
      const charBatch: Array<{ code: string; lang: string; name: string; pref: number }> = [];
      const flushCharBatch = async () => {
        if (charBatch.length === 0) return;
        const rows = charBatch.splice(0, charBatch.length);
        await tx.execute(sql`
          INSERT INTO tmp_inducks_character_names (character_code, language_code, character_name, priority)
          VALUES ${sql.join(
            rows.map((r) => sql`(${r.code}, ${r.lang}, ${r.name}, ${r.pref})`),
            sql`, `,
          )}
        `);
      };

      const charFile = files.get('inducks_character.isv');
      if (charFile) {
        await streamIsvFile(charFile, async (row) => {
          const code = row.charactercode?.trim();
          const name = row.charactername?.trim();
          if (!code || !name || code.length > 80) return;
          charBatch.push({ code, lang: 'default', name, pref: 1 });
          if (charBatch.length >= BATCH_SIZE) await flushCharBatch();
        });
      }

      const charNameFile = files.get('inducks_charactername.isv');
      if (charNameFile) {
        await streamIsvFile(charNameFile, async (row) => {
          const code = row.charactercode?.trim();
          const lang = row.languagecode?.trim().toLowerCase();
          const name = row.charactername?.trim();
          if (!code || !lang || !name || code.length > 80 || lang.length > 16) return;
          charBatch.push({ code, lang, name, pref: row.preferred === 'Y' ? 2 : 1 });
          if (charBatch.length >= BATCH_SIZE) await flushCharBatch();
        });
      }
      await flushCharBatch();

      // 3. Stories (fallback titles)
      const storyFile = files.get('inducks_story.isv');
      if (storyFile) {
        const batch: Array<{ code: string; title: string }> = [];
        const flush = async () => {
          if (batch.length === 0) return;
          const rows = batch.splice(0, batch.length);
          await tx.execute(sql`
            INSERT INTO tmp_inducks_stories (story_code, title)
            VALUES ${sql.join(
              rows.map((r) => sql`(${r.code}, ${r.title})`),
              sql`, `,
            )}
          `);
        };
        await streamIsvFile(storyFile, async (row) => {
          const code = row.storycode?.trim();
          const title = row.title?.trim();
          if (!code || !title) return;
          batch.push({ code, title });
          if (batch.length >= BATCH_SIZE) await flush();
        });
        await flush();
      }

      // 4. Storyversions (credits + characters already pre-summarized by Inducks)
      const svFile = files.get('inducks_storyversion.isv');
      if (svFile) {
        const batch: Array<{
          svCode: string;
          storyCode: string;
          kind: string | null;
          pages: number | null;
          writers: string[];
          pencillers: string[];
          inkers: string[];
          characterCodes: string[];
        }> = [];
        const flush = async () => {
          if (batch.length === 0) return;
          const rows = batch.splice(0, batch.length);
          await tx.execute(sql`
            INSERT INTO tmp_inducks_storyversions (sv_code, story_code, kind, entire_pages, writers, pencillers, inkers, character_codes)
            VALUES ${sql.join(
              rows.map(
                (r) =>
                  sql`(${r.svCode}, ${r.storyCode}, ${r.kind}, ${r.pages}, ${toPgTextArray(r.writers)}, ${toPgTextArray(r.pencillers)}, ${toPgTextArray(r.inkers)}, ${toPgTextArray(r.characterCodes)})`,
              ),
              sql`, `,
            )}
          `);
        };
        await streamIsvFile(svFile, async (row) => {
          const svCode = row.storyversioncode?.trim();
          if (!svCode) return;
          const storyCode = row.storycode?.trim() || svCode;
          const kind = row.kind?.trim() || null;
          const rawPages = row.entirepages ? parseInt(row.entirepages, 10) : NaN;
          const pages = Number.isFinite(rawPages) && rawPages > 0 ? rawPages : null;
          const writers = dedupeStrings([...resolvePersonList(row.plotsummary), ...resolvePersonList(row.writsummary)]);
          const pencillers = resolvePersonList(row.artsummary);
          const inkers = resolvePersonList(row.inksummary);
          const characterCodes = parseSummaryCodes(row.appsummary).filter((c) => c.length <= 80);
          batch.push({ svCode, storyCode, kind, pages, writers, pencillers, inkers, characterCodes });
          if (batch.length >= BATCH_SIZE) await flush();
        });
        await flush();
      }

      // 5. Publishing jobs
      const pubJobFile = files.get('inducks_publishingjob.isv');
      if (pubJobFile) {
        const batch: Array<{ issueCode: string; publisherName: string }> = [];
        const flush = async () => {
          if (batch.length === 0) return;
          const rows = batch.splice(0, batch.length);
          await tx.execute(sql`
            INSERT INTO tmp_inducks_pubjobs (issue_code, publisher_name)
            VALUES ${sql.join(
              rows.map((r) => sql`(${r.issueCode}, ${r.publisherName})`),
              sql`, `,
            )}
          `);
        };
        await streamIsvFile(pubJobFile, async (row) => {
          const issueCode = row.issuecode?.trim();
          const pubId = row.publisherid?.trim();
          if (!issueCode || !pubId) return;
          const publisherName = publishers.get(pubId) ?? pubId;
          batch.push({ issueCode, publisherName });
          if (batch.length >= BATCH_SIZE) await flush();
        });
        await flush();
      }

      // 6. Entry jobs (colorists & letterers only)
      const entryJobFile = files.get('inducks_entryjob.isv');
      if (entryJobFile) {
        const batch: Array<{ entryCode: string; role: string; personName: string }> = [];
        const flush = async () => {
          if (batch.length === 0) return;
          const rows = batch.splice(0, batch.length);
          await tx.execute(sql`
            INSERT INTO tmp_inducks_entryjobs (entry_code, role, person_name)
            VALUES ${sql.join(
              rows.map((r) => sql`(${r.entryCode}, ${r.role}, ${r.personName})`),
              sql`, `,
            )}
          `);
        };
        await streamIsvFile(entryJobFile, async (row) => {
          const role = row.transletcol?.trim();
          if (role !== 'c' && role !== 'l') return;
          const entryCode = row.entrycode?.trim();
          const personCode = row.personcode?.trim();
          if (!entryCode || !personCode) return;
          const personName = persons.get(personCode);
          if (!personName) return;
          batch.push({ entryCode, role, personName });
          if (batch.length >= BATCH_SIZE) await flush();
        });
        await flush();
      }

      // 7. Entries (top-level only) + collect candidate cover entry codes so entryurl streaming drops >90% of rows
      const coverEntryCandidates = new Set<string>();
      const entryFile = files.get('inducks_entry.isv')!;
      {
        const batch: Array<{ entryCode: string; issueCode: string; svCode: string; position: string; title: string | null }> = [];
        const flush = async () => {
          if (batch.length === 0) return;
          const rows = batch.splice(0, batch.length);
          await tx.execute(sql`
            INSERT INTO tmp_inducks_entries (entry_code, issue_code, sv_code, position, title)
            VALUES ${sql.join(
              rows.map((r) => sql`(${r.entryCode}, ${r.issueCode}, ${r.svCode}, ${r.position}, ${r.title})`),
              sql`, `,
            )}
          `);
        };
        await streamIsvFile(entryFile, async (row) => {
          // Skip sub-entries embedded inside articles (e.g. mini cover thumbnails in editorial pages).
          if (row.includedinentrycode?.trim()) return;
          const entryCode = row.entrycode?.trim();
          const issueCode = row.issuecode?.trim();
          if (!entryCode || !issueCode) return;
          const svCode = row.storyversioncode?.trim() ?? '';
          const position = row.position?.trim() ?? '';
          const title = row.title?.trim() || null;
          if (!position.startsWith('p')) {
            coverEntryCandidates.add(entryCode);
          }
          batch.push({ entryCode, issueCode, svCode, position, title });
          if (batch.length >= BATCH_SIZE) await flush();
        });
        await flush();
      }

      // 8. Entry URLs -> single best cover URL per candidate cover entry
      const entryUrlFile = files.get('inducks_entryurl.isv');
      if (entryUrlFile && coverEntryCandidates.size > 0) {
        const bestCoverByEntry = new Map<string, { priority: number; url: string }>();
        await streamIsvFile(entryUrlFile, (row) => {
          const entryCode = row.entrycode?.trim();
          if (!entryCode || !coverEntryCandidates.has(entryCode)) return;
          const siteCode = row.sitecode?.trim();
          const url = row.url?.trim();
          if (!siteCode || !url) return;
          const priority = coverUrlPriority(siteCode, row.public?.trim() ?? '', sites);
          if (priority <= 0) return;
          const prev = bestCoverByEntry.get(entryCode);
          if (prev && prev.priority >= priority) return;
          const resolved = resolveInducksCoverUrl(siteCode, url, sites);
          if (!resolved) return;
          bestCoverByEntry.set(entryCode, { priority, url: resolved });
        });

        await flushBatches([...bestCoverByEntry.entries()], BATCH_SIZE, async (batch) => {
          await tx.execute(sql`
            INSERT INTO tmp_inducks_entry_covers (entry_code, cover_url)
            VALUES ${sql.join(
              batch.map(([entryCode, info]) => sql`(${entryCode}, ${info.url})`),
              sql`, `,
            )}
          `);
        });
      }
      coverEntryCandidates.clear();

      // 9. Issues
      const issueFile = files.get('inducks_issue.isv')!;
      {
        const batch: Array<{
          issueCode: string;
          publicationCode: string;
          issueNumber: string;
          issueNumberNorm: string;
          title: string | null;
          pages: number | null;
          publishedDate: string | null;
        }> = [];
        const flush = async () => {
          if (batch.length === 0) return;
          const rows = batch.splice(0, batch.length);
          await tx.execute(sql`
            INSERT INTO tmp_inducks_issues (issue_code, publication_code, issue_number, issue_number_norm, title, pages, published_date)
            VALUES ${sql.join(
              rows.map(
                (r) =>
                  sql`(${r.issueCode}, ${r.publicationCode}, ${r.issueNumber}, ${r.issueNumberNorm}, ${r.title}, ${r.pages}, ${r.publishedDate})`,
              ),
              sql`, `,
            )}
          `);
        };
        await streamIsvFile(issueFile, async (row) => {
          const issueCode = row.issuecode?.trim();
          const publicationCode = row.publicationcode?.trim();
          const issueNumber = row.issuenumber?.trim();
          if (!issueCode || !publicationCode || !issueNumber || issueCode.length > 50 || publicationCode.length > 32) return;
          const issueNumberNorm = normalizeInducksIssueNumber(issueNumber);
          if (!issueNumberNorm || issueNumberNorm.length > 32) return;
          const title = row.title?.trim() || null;
          const pages = parseInducksPageCount(row.pages);
          // Prefer oldestdate over filledoldestdate because Inducks pads missing days as invalid dates like "1949-04-31".
          const publishedDate = sanitizeDate(row.oldestdate) ?? null;
          batch.push({ issueCode, publicationCode, issueNumber, issueNumberNorm, title, pages, publishedDate });
          if (batch.length >= BATCH_SIZE) await flush();
        });
        await flush();
      }

      // Build lightweight indexes on TEMP tables for fast aggregation
      await tx.execute(sql`CREATE INDEX tmp_inducks_entries_issue_idx ON tmp_inducks_entries (issue_code)`);
      await tx.execute(sql`CREATE INDEX tmp_inducks_sv_code_idx ON tmp_inducks_storyversions (sv_code)`);
      await tx.execute(sql`CREATE INDEX tmp_inducks_stories_code_idx ON tmp_inducks_stories (story_code)`);
      await tx.execute(sql`CREATE INDEX tmp_inducks_pubjobs_issue_idx ON tmp_inducks_pubjobs (issue_code)`);
      await tx.execute(sql`CREATE INDEX tmp_inducks_entryjobs_entry_idx ON tmp_inducks_entryjobs (entry_code)`);
      await tx.execute(sql`CREATE INDEX tmp_inducks_covers_entry_idx ON tmp_inducks_entry_covers (entry_code)`);

      // Atomic swap of live tables
      await tx.execute(sql`TRUNCATE TABLE inducks_publications, inducks_issues, inducks_character_names`);

      await tx.execute(sql`
        INSERT INTO inducks_character_names (character_code, language_code, character_name)
        SELECT DISTINCT ON (character_code, language_code) character_code, language_code, character_name
        FROM tmp_inducks_character_names
        ORDER BY character_code, language_code, priority DESC, character_name ASC
      `);

      await tx.execute(sql`
        INSERT INTO inducks_publications (publication_code, country_code, language_code, title, aliases, search_text, issue_count)
        SELECT
          p.publication_code,
          p.country_code,
          p.language_code,
          p.title,
          p.aliases,
          p.search_text,
          COALESCE(ic.cnt, 0)
        FROM tmp_inducks_publications p
        LEFT JOIN (
          SELECT publication_code, COUNT(*)::int AS cnt
          FROM tmp_inducks_issues
          GROUP BY publication_code
        ) ic ON ic.publication_code = p.publication_code
      `);

      await tx.execute(sql`
        WITH entry_enriched AS (
          SELECT
            e.entry_code,
            e.issue_code,
            e.position,
            COALESCE(NULLIF(e.title, ''), NULLIF(s.title, '')) AS resolved_title,
            sv.story_code,
            sv.kind,
            sv.entire_pages,
            sv.writers,
            sv.pencillers,
            sv.inkers,
            sv.character_codes,
            ec.cover_url
          FROM tmp_inducks_entries e
          LEFT JOIN tmp_inducks_storyversions sv ON sv.sv_code = e.sv_code
          LEFT JOIN tmp_inducks_stories s ON s.story_code = sv.story_code
          LEFT JOIN tmp_inducks_entry_covers ec ON ec.entry_code = e.entry_code
        ),
        issue_covers AS (
          SELECT DISTINCT ON (issue_code)
            issue_code,
            cover_url
          FROM entry_enriched
          WHERE cover_url IS NOT NULL
          ORDER BY
            issue_code,
            CASE WHEN position = 'a' THEN 0 WHEN kind = 'c' THEN 1 ELSE 2 END,
            position ASC
        ),
        issue_publishers AS (
          SELECT
            issue_code,
            ARRAY_AGG(DISTINCT publisher_name ORDER BY publisher_name) AS publishers
          FROM tmp_inducks_pubjobs
          GROUP BY issue_code
        ),
        issue_stories AS (
          SELECT
            issue_code,
            JSONB_AGG(
              JSONB_BUILD_OBJECT(
                'storyCode', COALESCE(story_code, entry_code),
                'title', resolved_title,
                'kind', kind,
                'pages', entire_pages
              )
              ORDER BY position ASC, entry_code ASC
            ) AS stories
          FROM entry_enriched
          WHERE (kind IN ('n', 'k', 'f', 't', 'g', 'a') OR kind IS NULL)
            AND resolved_title IS NOT NULL
          GROUP BY issue_code
        ),
        issue_writers AS (
          SELECT ee.issue_code, ARRAY_AGG(DISTINCT person ORDER BY person) AS names
          FROM entry_enriched ee, UNNEST(ee.writers) AS person
          WHERE COALESCE(ee.kind, '') <> 'c'
          GROUP BY ee.issue_code
        ),
        issue_pencillers AS (
          SELECT ee.issue_code, ARRAY_AGG(DISTINCT person ORDER BY person) AS names
          FROM entry_enriched ee, UNNEST(ee.pencillers) AS person
          WHERE COALESCE(ee.kind, '') <> 'c'
          GROUP BY ee.issue_code
        ),
        issue_inkers AS (
          SELECT ee.issue_code, ARRAY_AGG(DISTINCT person ORDER BY person) AS names
          FROM entry_enriched ee, UNNEST(ee.inkers) AS person
          WHERE COALESCE(ee.kind, '') <> 'c'
          GROUP BY ee.issue_code
        ),
        issue_cover_artists AS (
          SELECT ee.issue_code, ARRAY_AGG(DISTINCT person ORDER BY person) AS names
          FROM entry_enriched ee, UNNEST(ee.pencillers || ee.inkers) AS person
          WHERE ee.kind = 'c' OR ee.position = 'a'
          GROUP BY ee.issue_code
        ),
        issue_colorists AS (
          SELECT e.issue_code, ARRAY_AGG(DISTINCT ej.person_name ORDER BY ej.person_name) AS names
          FROM tmp_inducks_entries e
          INNER JOIN tmp_inducks_entryjobs ej ON ej.entry_code = e.entry_code AND ej.role = 'c'
          GROUP BY e.issue_code
        ),
        issue_letterers AS (
          SELECT e.issue_code, ARRAY_AGG(DISTINCT ej.person_name ORDER BY ej.person_name) AS names
          FROM tmp_inducks_entries e
          INNER JOIN tmp_inducks_entryjobs ej ON ej.entry_code = e.entry_code AND ej.role = 'l'
          GROUP BY e.issue_code
        ),
        issue_characters AS (
          SELECT ee.issue_code, ARRAY_AGG(DISTINCT ch ORDER BY ch) AS codes
          FROM entry_enriched ee, UNNEST(ee.character_codes) AS ch
          GROUP BY ee.issue_code
        )
        INSERT INTO inducks_issues (
          issue_code,
          publication_code,
          issue_number,
          issue_number_norm,
          title,
          pages,
          published_date,
          publishers,
          cover_url,
          stories,
          writers,
          pencillers,
          inkers,
          colorists,
          letterers,
          cover_artists,
          character_codes
        )
        SELECT
          i.issue_code,
          i.publication_code,
          i.issue_number,
          i.issue_number_norm,
          i.title,
          i.pages,
          i.published_date,
          COALESCE(ip.publishers, '{}'::text[]),
          ic.cover_url,
          COALESCE(ist.stories, '[]'::jsonb),
          COALESCE(iw.names, '{}'::text[]),
          COALESCE(ipen.names, '{}'::text[]),
          COALESCE(iink.names, '{}'::text[]),
          COALESCE(icol.names, '{}'::text[]),
          COALESCE(ilet.names, '{}'::text[]),
          COALESCE(ica.names, '{}'::text[]),
          COALESCE(ich.codes, '{}'::text[])
        FROM tmp_inducks_issues i
        LEFT JOIN issue_publishers ip ON ip.issue_code = i.issue_code
        LEFT JOIN issue_covers ic ON ic.issue_code = i.issue_code
        LEFT JOIN issue_stories ist ON ist.issue_code = i.issue_code
        LEFT JOIN issue_writers iw ON iw.issue_code = i.issue_code
        LEFT JOIN issue_pencillers ipen ON ipen.issue_code = i.issue_code
        LEFT JOIN issue_inkers iink ON iink.issue_code = i.issue_code
        LEFT JOIN issue_colorists icol ON icol.issue_code = i.issue_code
        LEFT JOIN issue_letterers ilet ON ilet.issue_code = i.issue_code
        LEFT JOIN issue_cover_artists ica ON ica.issue_code = i.issue_code
        LEFT JOIN issue_characters ich ON ich.issue_code = i.issue_code
      `);

      const countRes = await tx.execute(sql`
        SELECT
          (SELECT COUNT(*)::int FROM inducks_publications) AS pub_count,
          (SELECT COUNT(*)::int FROM inducks_issues) AS issue_count,
          (SELECT COUNT(DISTINCT character_code)::int FROM inducks_character_names) AS char_count
      `);
      const countRow = (countRes.rows?.[0] ?? {}) as { pub_count?: number; issue_count?: number; char_count?: number };
      const publicationCount = Number(countRow.pub_count ?? 0);
      const issueCount = Number(countRow.issue_count ?? 0);
      const characterCount = Number(countRow.char_count ?? 0);
      const durationMs = Date.now() - meta.startedAt;

      await tx.execute(sql`
        INSERT INTO inducks_sync_state (
          id, status, last_synced_at, source_etag, source_last_modified,
          publication_count, issue_count, character_count, duration_ms, last_error, updated_at
        )
        VALUES (
          ${INDUCKS_SYNC_STATE_ID}, 'ready', NOW(), ${meta.etag}, ${meta.lastModified},
          ${publicationCount}, ${issueCount}, ${characterCount}, ${durationMs}, NULL, NOW()
        )
        ON CONFLICT (id) DO UPDATE SET
          status = 'ready',
          last_synced_at = NOW(),
          source_etag = EXCLUDED.source_etag,
          source_last_modified = EXCLUDED.source_last_modified,
          publication_count = EXCLUDED.publication_count,
          issue_count = EXCLUDED.issue_count,
          character_count = EXCLUDED.character_count,
          duration_ms = EXCLUDED.duration_ms,
          last_error = NULL,
          updated_at = NOW()
      `);

      return { publicationCount, issueCount, characterCount };
    });
  }
}

async function createTempStagingTables(tx: Tx): Promise<void> {
  await tx.execute(sql`
    CREATE TEMP TABLE tmp_inducks_publications (
      publication_code text NOT NULL,
      country_code text,
      language_code text,
      title text NOT NULL,
      aliases text[] NOT NULL,
      search_text text NOT NULL
    ) ON COMMIT DROP
  `);
  await tx.execute(sql`
    CREATE TEMP TABLE tmp_inducks_character_names (
      character_code text NOT NULL,
      language_code text NOT NULL,
      character_name text NOT NULL,
      priority integer NOT NULL
    ) ON COMMIT DROP
  `);
  await tx.execute(sql`
    CREATE TEMP TABLE tmp_inducks_stories (
      story_code text NOT NULL,
      title text NOT NULL
    ) ON COMMIT DROP
  `);
  await tx.execute(sql`
    CREATE TEMP TABLE tmp_inducks_storyversions (
      sv_code text NOT NULL,
      story_code text NOT NULL,
      kind text,
      entire_pages integer,
      writers text[] NOT NULL,
      pencillers text[] NOT NULL,
      inkers text[] NOT NULL,
      character_codes text[] NOT NULL
    ) ON COMMIT DROP
  `);
  await tx.execute(sql`
    CREATE TEMP TABLE tmp_inducks_pubjobs (
      issue_code text NOT NULL,
      publisher_name text NOT NULL
    ) ON COMMIT DROP
  `);
  await tx.execute(sql`
    CREATE TEMP TABLE tmp_inducks_entryjobs (
      entry_code text NOT NULL,
      role text NOT NULL,
      person_name text NOT NULL
    ) ON COMMIT DROP
  `);
  await tx.execute(sql`
    CREATE TEMP TABLE tmp_inducks_entries (
      entry_code text NOT NULL,
      issue_code text NOT NULL,
      sv_code text NOT NULL,
      position text NOT NULL,
      title text
    ) ON COMMIT DROP
  `);
  await tx.execute(sql`
    CREATE TEMP TABLE tmp_inducks_entry_covers (
      entry_code text NOT NULL,
      cover_url text NOT NULL
    ) ON COMMIT DROP
  `);
  await tx.execute(sql`
    CREATE TEMP TABLE tmp_inducks_issues (
      issue_code text NOT NULL,
      publication_code text NOT NULL,
      issue_number text NOT NULL,
      issue_number_norm text NOT NULL,
      title text,
      pages integer,
      published_date text
    ) ON COMMIT DROP
  `);
}

function toPgTextArray(values: readonly string[]) {
  if (values.length === 0) return sql`'{}'::text[]`;
  return sql`ARRAY[${sql.join(
    values.map((v) => sql`${stripNullBytes(v)}`),
    sql`, `,
  )}]::text[]`;
}

function dedupeStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function sanitizeDate(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.length > 16) return null;
  if (!/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(trimmed)) return null;
  return trimmed;
}

async function flushBatches<T>(items: readonly T[], batchSize: number, fn: (batch: readonly T[]) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += batchSize) {
    await fn(items.slice(i, i + batchSize));
  }
}
