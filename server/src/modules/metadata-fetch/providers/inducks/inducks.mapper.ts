import { ComicMetadataFields, MetadataCandidate, MetadataProviderKey, parseSeriesIndex as parseSeriesIndexLabel } from '@bookorbit/types';

import { parsePublishedDateKey, parsePublishedYear, publishedYearFromDateKey } from '../../../../common/utils/published-date.utils';
import { normalizeSeriesTotalBooks } from '../../../../common/utils/series-total-books.utils';
import type { InducksIssueRecord } from '../../../inducks/inducks.repository';

function buildDisplayTitle(record: InducksIssueRecord): string {
  const parts = [record.publicationTitle, `#${record.issueNumber}`];
  const cleanTitle = record.title?.trim();
  if (cleanTitle) parts.push(`- ${cleanTitle}`);
  return parts.join(' ');
}

function buildDescription(record: InducksIssueRecord): string | undefined {
  if (!record.stories.length) return undefined;
  const lines = record.stories
    .map((story) => {
      const title = story.title?.trim();
      if (!title) return null;
      const meta: string[] = [];
      if (story.storyCode) meta.push(story.storyCode);
      if (story.pages && story.pages > 0) meta.push(`${story.pages} pp.`);
      return meta.length > 0 ? `- ${title} (${meta.join(', ')})` : `- ${title}`;
    })
    .filter((line): line is string => line !== null);
  return lines.length > 0 ? lines.join('\n') : undefined;
}

function buildComicMetadata(record: InducksIssueRecord): ComicMetadataFields {
  return {
    issueNumber: record.issueNumber,
    volumeName: record.publicationTitle,
    pencillers: record.pencillers,
    inkers: record.inkers,
    colorists: record.colorists,
    letterers: record.letterers,
    coverArtists: record.coverArtists,
    characters: record.characters,
    teams: [],
    locations: [],
    storyArcs: [],
  };
}

export function buildInducksIssueUrl(issueCode: string): string {
  return `https://inducks.org/issue.php?c=${encodeURIComponent(issueCode)}`;
}

export function mapInducksIssueToCandidate(record: InducksIssueRecord): MetadataCandidate {
  const publishedDate = parsePublishedDateKey(record.publishedDate ?? undefined);
  const publishedYear = publishedDate ? publishedYearFromDateKey(publishedDate) : parsePublishedYear(record.publishedDate ?? undefined);
  const publisher = record.publishers.length > 0 ? record.publishers.join(', ') : undefined;

  return {
    provider: MetadataProviderKey.INDUCKS,
    providerId: record.issueCode,
    title: record.title?.trim() || undefined,
    displayTitle: buildDisplayTitle(record),
    authors: record.writers,
    description: buildDescription(record),
    publisher,
    publishedDate,
    publishedYear,
    language: record.languageCode ?? undefined,
    pageCount: record.pages ?? undefined,
    seriesName: record.publicationTitle,
    seriesIndex: parseSeriesIndexLabel(record.issueNumber) ?? undefined,
    seriesTotalBooks: normalizeSeriesTotalBooks(record.publicationIssueCount),
    coverUrl: record.coverUrl ?? undefined,
    sourceUrl: buildInducksIssueUrl(record.issueCode),
    comicMetadata: buildComicMetadata(record),
    mediaKind: 'comic',
  };
}
