import { Inject, Injectable } from '@nestjs/common';
import { eq, inArray, sql } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { InducksSyncStatus } from '@bookorbit/types';

import { DB } from '../../db';
import * as schema from '../../db/schema';
import { inducksCharacterNames, inducksIssues, inducksPublications, inducksSyncState, type InducksStoredStory } from '../../db/schema/inducks';
import { normalizeInducksIssueNumber, normalizePublicationText } from './inducks-isv.utils';

type Db = NodePgDatabase<typeof schema>;

export const INDUCKS_SYNC_STATE_ID = 1;

export interface InducksIssueRecord {
  issueCode: string;
  publicationCode: string;
  publicationTitle: string;
  countryCode: string | null;
  languageCode: string | null;
  publicationIssueCount: number;
  issueNumber: string;
  title: string | null;
  pages: number | null;
  publishedDate: string | null;
  publishers: string[];
  coverUrl: string | null;
  stories: InducksStoredStory[];
  writers: string[];
  pencillers: string[];
  inkers: string[];
  colorists: string[];
  letterers: string[];
  coverArtists: string[];
  characters: string[];
}

export interface InducksSearchInput {
  directCode?: { publicationCode: string; issueNumber: string };
  publicationQuery?: string;
  issueNumber?: string;
  freeText?: string;
}

interface RawIssueRow {
  issueCode: string;
  publicationCode: string;
  publicationTitle: string;
  countryCode: string | null;
  languageCode: string | null;
  publicationIssueCount: number;
  issueNumber: string;
  title: string | null;
  pages: number | null;
  publishedDate: string | null;
  publishers: string[];
  coverUrl: string | null;
  stories: InducksStoredStory[];
  writers: string[];
  pencillers: string[];
  inkers: string[];
  colorists: string[];
  letterers: string[];
  coverArtists: string[];
  characterCodes: string[];
}

const DEFAULT_SYNC_STATUS: InducksSyncStatus = {
  status: 'idle',
  lastSyncedAt: null,
  sourceLastModified: null,
  publicationCount: 0,
  issueCount: 0,
  characterCount: 0,
  durationMs: null,
  lastError: null,
};

const PARENTHETICAL = /\s*\([^)]*\)/g;

function stripParenthetical(text: string): string {
  return normalizePublicationText(text.replace(PARENTHETICAL, ' '));
}

function scorePublicationRow(pub: { title: string; aliases: string[]; issueCount: number }, queryNorm: string): number {
  const titleNorm = normalizePublicationText(pub.title);
  const titleBase = stripParenthetical(pub.title);
  const aliasNorms = pub.aliases.map(normalizePublicationText).filter(Boolean);

  let matchTier: number;
  if (titleNorm === queryNorm) matchTier = 5;
  else if (titleBase === queryNorm) matchTier = 4;
  else if (aliasNorms.includes(queryNorm)) matchTier = 4;
  else if (titleBase.startsWith(`${queryNorm} `) || titleNorm.startsWith(`${queryNorm} `)) matchTier = 3;
  else if (titleNorm.includes(queryNorm) || aliasNorms.some((alias) => alias.includes(queryNorm))) matchTier = 2;
  else matchTier = 1;

  // Higher issue counts disambiguate flagship runs (e.g. Topolino libretto with 3600+ issues) from one-shots.
  return matchTier * 1_000_000 + Math.min(pub.issueCount, 999_999);
}

@Injectable()
export class InducksRepository {
  constructor(@Inject(DB) private readonly db: Db) {}

  async getSyncStatus(): Promise<InducksSyncStatus> {
    const [row] = await this.db.select().from(inducksSyncState).where(eq(inducksSyncState.id, INDUCKS_SYNC_STATE_ID)).limit(1);
    if (!row) return { ...DEFAULT_SYNC_STATUS };
    return {
      status: row.status,
      lastSyncedAt: row.lastSyncedAt ? row.lastSyncedAt.toISOString() : null,
      sourceLastModified: row.sourceLastModified ?? null,
      publicationCount: row.publicationCount,
      issueCount: row.issueCount,
      characterCount: row.characterCount,
      durationMs: row.durationMs ?? null,
      lastError: row.lastError ?? null,
    };
  }

  async getSyncMetadata(): Promise<{ sourceEtag: string | null; sourceLastModified: string | null; status: string } | null> {
    const [row] = await this.db
      .select({
        sourceEtag: inducksSyncState.sourceEtag,
        sourceLastModified: inducksSyncState.sourceLastModified,
        status: inducksSyncState.status,
      })
      .from(inducksSyncState)
      .where(eq(inducksSyncState.id, INDUCKS_SYNC_STATE_ID))
      .limit(1);
    return row ?? null;
  }

  async markSyncStarted(): Promise<void> {
    await this.db
      .insert(inducksSyncState)
      .values({
        id: INDUCKS_SYNC_STATE_ID,
        status: 'syncing',
        lastError: null,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: inducksSyncState.id,
        set: {
          status: 'syncing',
          lastError: null,
          updatedAt: new Date(),
        },
      });
  }

  async markSyncUnchanged(durationMs: number): Promise<void> {
    await this.db
      .insert(inducksSyncState)
      .values({
        id: INDUCKS_SYNC_STATE_ID,
        status: 'ready',
        lastSyncedAt: new Date(),
        durationMs,
        lastError: null,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: inducksSyncState.id,
        set: {
          status: 'ready',
          lastSyncedAt: new Date(),
          durationMs,
          lastError: null,
          updatedAt: new Date(),
        },
      });
  }

  async markSyncFailed(errorMessage: string, durationMs: number): Promise<void> {
    await this.db
      .insert(inducksSyncState)
      .values({
        id: INDUCKS_SYNC_STATE_ID,
        status: 'error',
        lastError: errorMessage,
        durationMs,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: inducksSyncState.id,
        set: {
          status: 'error',
          lastError: errorMessage,
          durationMs,
          updatedAt: new Date(),
        },
      });
  }

  async findIssueByCode(rawCode: string, characterLanguage: string): Promise<InducksIssueRecord | null> {
    const trimmed = rawCode.trim();
    if (!trimmed) return null;

    const exactRows = await this.selectIssuesWhere(eq(inducksIssues.issueCode, trimmed), 1);
    if (exactRows.length > 0) {
      return (await this.attachCharacterNames(exactRows, characterLanguage))[0] ?? null;
    }

    // Inducks issue codes often pad spaces between publication code and issue number (e.g. "it/TL    1").
    const parsed = parseLooseIssueCode(trimmed);
    if (!parsed) return null;

    const fallbackRows = await this.findByPublicationAndNumber([parsed.publicationCode], parsed.issueNumber, 1);
    if (fallbackRows.length === 0) return null;
    return (await this.attachCharacterNames(fallbackRows, characterLanguage))[0] ?? null;
  }

  async searchIssues(input: InducksSearchInput, characterLanguage: string, limit: number): Promise<InducksIssueRecord[]> {
    const boundedLimit = Math.max(1, Math.min(limit, 50));

    if (input.directCode) {
      const exactRows = await this.findByPublicationAndNumber([input.directCode.publicationCode], input.directCode.issueNumber, boundedLimit);
      return this.attachCharacterNames(exactRows, characterLanguage);
    }

    if (input.publicationQuery && input.issueNumber) {
      const pubs = await this.findMatchingPublications(input.publicationQuery, 20);
      if (pubs.length === 0) return [];
      const pubCodes = pubs.map((p) => p.publicationCode);
      const rawRows = await this.findByPublicationAndNumber(pubCodes, input.issueNumber, boundedLimit * 2);
      if (rawRows.length === 0) return [];

      const pubOrder = new Map(pubCodes.map((code, idx) => [code, idx]));
      const targetNorm = normalizeInducksIssueNumber(input.issueNumber);
      rawRows.sort((a, b) => {
        const aExact = normalizeInducksIssueNumber(a.issueNumber) === targetNorm ? 0 : 1;
        const bExact = normalizeInducksIssueNumber(b.issueNumber) === targetNorm ? 0 : 1;
        if (aExact !== bExact) return aExact - bExact;
        return (pubOrder.get(a.publicationCode) ?? 999) - (pubOrder.get(b.publicationCode) ?? 999);
      });

      return this.attachCharacterNames(rawRows.slice(0, boundedLimit), characterLanguage);
    }

    const freeText = input.freeText?.trim();
    if (!freeText) return [];

    const pubs = await this.findMatchingPublications(freeText, 6);
    if (pubs.length > 0) {
      const pubCodes = pubs.map((p) => p.publicationCode);
      const rows = await this.db
        .select(issueSelectColumns())
        .from(inducksIssues)
        .innerJoin(inducksPublications, eq(inducksIssues.publicationCode, inducksPublications.publicationCode))
        .where(inArray(inducksIssues.publicationCode, pubCodes))
        .orderBy(sql`${inducksIssues.publishedDate} DESC NULLS LAST`, sql`${inducksIssues.issueCode} DESC`)
        .limit(boundedLimit);
      return this.attachCharacterNames(rows, characterLanguage);
    }

    const pattern = `%${escapeLike(freeText)}%`;
    const titleRows = await this.db
      .select(issueSelectColumns())
      .from(inducksIssues)
      .innerJoin(inducksPublications, eq(inducksIssues.publicationCode, inducksPublications.publicationCode))
      .where(sql`${inducksIssues.title} ILIKE ${pattern}`)
      .orderBy(sql`${inducksPublications.issueCount} DESC`, sql`${inducksIssues.publishedDate} DESC NULLS LAST`)
      .limit(boundedLimit);

    return this.attachCharacterNames(titleRows, characterLanguage);
  }

  private async findMatchingPublications(
    query: string,
    limit: number,
  ): Promise<Array<{ publicationCode: string; title: string; aliases: string[]; issueCount: number }>> {
    const queryNorm = normalizePublicationText(query);
    if (!queryNorm) return [];

    const likePattern = `%${escapeLike(queryNorm)}%`;
    const candidates = await this.db
      .select({
        publicationCode: inducksPublications.publicationCode,
        title: inducksPublications.title,
        aliases: inducksPublications.aliases,
        issueCount: inducksPublications.issueCount,
      })
      .from(inducksPublications)
      .where(sql`${inducksPublications.searchText} ILIKE ${likePattern} OR ${inducksPublications.searchText} % ${queryNorm}`)
      .orderBy(sql`${inducksPublications.issueCount} DESC`)
      .limit(Math.max(limit * 3, 40));

    return candidates
      .map((pub) => ({ pub, score: scorePublicationRow(pub, queryNorm) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((entry) => entry.pub);
  }

  private async findByPublicationAndNumber(pubCodes: string[], issueNumber: string, limit: number): Promise<RawIssueRow[]> {
    const norm = normalizeInducksIssueNumber(issueNumber);
    if (!norm || pubCodes.length === 0) return [];
    const variantPattern = `${escapeLike(norm)}%`;

    return this.db
      .select(issueSelectColumns())
      .from(inducksIssues)
      .innerJoin(inducksPublications, eq(inducksIssues.publicationCode, inducksPublications.publicationCode))
      .where(
        sql`${inducksIssues.publicationCode} IN (${sql.join(
          pubCodes.map((code) => sql`${code}`),
          sql`, `,
        )}) AND (${inducksIssues.issueNumberNorm} = ${norm} OR ${inducksIssues.issueNumberNorm} LIKE ${variantPattern})`,
      )
      .limit(limit);
  }

  private async selectIssuesWhere(condition: ReturnType<typeof eq>, limit: number): Promise<RawIssueRow[]> {
    return this.db
      .select(issueSelectColumns())
      .from(inducksIssues)
      .innerJoin(inducksPublications, eq(inducksIssues.publicationCode, inducksPublications.publicationCode))
      .where(condition)
      .limit(limit);
  }

  private async attachCharacterNames(rows: RawIssueRow[], characterLanguage: string): Promise<InducksIssueRecord[]> {
    if (rows.length === 0) return [];

    const allCodes = new Set<string>();
    for (const row of rows) {
      for (const code of row.characterCodes) allCodes.add(code);
    }

    const nameMap = new Map<string, string>();
    if (allCodes.size > 0) {
      const preferredLang = characterLanguage.trim().toLowerCase() || 'it';
      const languages = [...new Set([preferredLang, 'en', 'default'])];
      const charRows = await this.db
        .select({
          characterCode: inducksCharacterNames.characterCode,
          languageCode: inducksCharacterNames.languageCode,
          characterName: inducksCharacterNames.characterName,
        })
        .from(inducksCharacterNames)
        .where(
          sql`${inducksCharacterNames.characterCode} IN (${sql.join(
            [...allCodes].map((c) => sql`${c}`),
            sql`, `,
          )}) AND ${inducksCharacterNames.languageCode} IN (${sql.join(
            languages.map((l) => sql`${l}`),
            sql`, `,
          )})`,
        );

      const byCode = new Map<string, Map<string, string>>();
      for (const entry of charRows) {
        let langMap = byCode.get(entry.characterCode);
        if (!langMap) {
          langMap = new Map();
          byCode.set(entry.characterCode, langMap);
        }
        langMap.set(entry.languageCode, entry.characterName);
      }

      for (const [code, langMap] of byCode.entries()) {
        const resolved = langMap.get(preferredLang) ?? langMap.get('en') ?? langMap.get('default');
        if (resolved) nameMap.set(code, resolved);
      }
    }

    return rows.map(({ characterCodes, ...rest }) => {
      const seen = new Set<string>();
      const characters: string[] = [];
      for (const code of characterCodes) {
        const name = nameMap.get(code);
        if (!name || seen.has(name)) continue;
        seen.add(name);
        characters.push(name);
      }
      return { ...rest, characters };
    });
  }
}

function issueSelectColumns() {
  return {
    issueCode: inducksIssues.issueCode,
    publicationCode: inducksIssues.publicationCode,
    publicationTitle: inducksPublications.title,
    countryCode: inducksPublications.countryCode,
    languageCode: inducksPublications.languageCode,
    publicationIssueCount: inducksPublications.issueCount,
    issueNumber: inducksIssues.issueNumber,
    title: inducksIssues.title,
    pages: inducksIssues.pages,
    publishedDate: inducksIssues.publishedDate,
    publishers: inducksIssues.publishers,
    coverUrl: inducksIssues.coverUrl,
    stories: inducksIssues.stories,
    writers: inducksIssues.writers,
    pencillers: inducksIssues.pencillers,
    inkers: inducksIssues.inkers,
    colorists: inducksIssues.colorists,
    letterers: inducksIssues.letterers,
    coverArtists: inducksIssues.coverArtists,
    characterCodes: inducksIssues.characterCodes,
  };
}

function escapeLike(value: string): string {
  return value.replace(/[%_\\]/g, (ch) => `\\${ch}`);
}

export function parseLooseIssueCode(raw: string): { publicationCode: string; issueNumber: string } | null {
  const match = /^([a-z]{2}\/[A-Za-z0-9._-]+)[\s/]+([^\s]+)$/.exec(raw.trim());
  if (!match) return null;
  return { publicationCode: match[1], issueNumber: match[2] };
}
