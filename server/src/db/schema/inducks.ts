import { sql } from 'drizzle-orm';
import { index, integer, jsonb, pgTable, primaryKey, text, timestamp, varchar } from 'drizzle-orm/pg-core';
import type { InducksSyncStateStatus } from '@bookorbit/types';

export interface InducksStoredStory {
  storyCode: string;
  title: string | null;
  kind: string | null;
  pages: number | null;
}

export const inducksPublications = pgTable(
  'inducks_publications',
  {
    publicationCode: varchar('publication_code', { length: 32 }).primaryKey(),
    countryCode: varchar('country_code', { length: 8 }),
    languageCode: varchar('language_code', { length: 16 }),
    title: text('title').notNull(),
    aliases: text('aliases')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    searchText: text('search_text').notNull(),
    issueCount: integer('issue_count').notNull().default(0),
  },
  (t) => [
    index('inducks_publications_country_idx').on(t.countryCode),
    index('inducks_publications_search_trgm_idx').using('gin', t.searchText.op('gin_trgm_ops')),
  ],
);

export const inducksIssues = pgTable(
  'inducks_issues',
  {
    issueCode: varchar('issue_code', { length: 50 }).primaryKey(),
    publicationCode: varchar('publication_code', { length: 32 }).notNull(),
    issueNumber: varchar('issue_number', { length: 32 }).notNull(),
    issueNumberNorm: varchar('issue_number_norm', { length: 32 }).notNull(),
    title: text('title'),
    pages: integer('pages'),
    publishedDate: varchar('published_date', { length: 16 }),
    publishers: text('publishers')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    coverUrl: text('cover_url'),
    stories: jsonb('stories')
      .$type<InducksStoredStory[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    writers: text('writers')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    pencillers: text('pencillers')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    inkers: text('inkers')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    colorists: text('colorists')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    letterers: text('letterers')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    coverArtists: text('cover_artists')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    characterCodes: text('character_codes')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
  },
  (t) => [index('inducks_issues_pub_num_idx').on(t.publicationCode, t.issueNumberNorm), index('inducks_issues_pub_idx').on(t.publicationCode)],
);

export const inducksCharacterNames = pgTable(
  'inducks_character_names',
  {
    characterCode: varchar('character_code', { length: 80 }).notNull(),
    languageCode: varchar('language_code', { length: 16 }).notNull(),
    characterName: text('character_name').notNull(),
  },
  (t) => [primaryKey({ columns: [t.characterCode, t.languageCode] })],
);

export const inducksSyncState = pgTable('inducks_sync_state', {
  id: integer('id').primaryKey(),
  status: varchar('status', { length: 16 }).$type<InducksSyncStateStatus>().notNull().default('idle'),
  lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
  sourceEtag: varchar('source_etag', { length: 255 }),
  sourceLastModified: varchar('source_last_modified', { length: 128 }),
  publicationCount: integer('publication_count').notNull().default(0),
  issueCount: integer('issue_count').notNull().default(0),
  characterCount: integer('character_count').notNull().default(0),
  durationMs: integer('duration_ms'),
  lastError: text('last_error'),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .defaultNow()
    .notNull()
    .$onUpdateFn(() => new Date()),
});
