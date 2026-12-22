import { parseSeriesIndex, type MetadataCandidate } from '@bookorbit/types';

import { normalizeTitleText, scoreTitleMatch } from '../../../../common/text-match/title-match';
import { normalizeInducksIssueNumber, normalizePublicationText } from '../../../inducks/inducks-isv.utils';
import { parseLooseIssueCode, type InducksSearchInput } from '../../../inducks/inducks.repository';
import type { MetadataSearchParams } from '../metadata-search-params';

const PARENTHETICAL_YEAR = /\s*\((?:19|20)\d{2}(?:[-–]\d{2,4})?\)\s*/g;
const PARENTHETICAL = /\s*\([^)]*\)/g;
const EXPLICIT_ISSUE_MARKER = /^(.*?)(?:\s*#|\s+(?:n(?:r|o|um)?\.?|n°|issue)\s*)(\d+[a-z]?)(?:\s*[-:].*)?$/i;
const TRAILING_NUMBER = /^(.*?)\s+(\d+[a-z]?)$/i;

export interface ResolvedInducksQuery {
  searchInput: InducksSearchInput;
  publicationQuery?: string;
  issueNumber?: string;
  directCode?: { publicationCode: string; issueNumber: string };
}

function cleanSeriesTitle(raw: string): string {
  return raw.replace(PARENTHETICAL_YEAR, ' ').replace(/\s+/g, ' ').trim();
}

function parseTitleForIssue(title: string): { publicationQuery: string; issueNumber: string } | null {
  const cleaned = cleanSeriesTitle(title);
  if (!cleaned) return null;

  const markerMatch = EXPLICIT_ISSUE_MARKER.exec(cleaned);
  if (markerMatch && markerMatch[1].trim()) {
    return {
      publicationQuery: markerMatch[1].trim(),
      issueNumber: normalizeInducksIssueNumber(markerMatch[2]),
    };
  }

  const trailingMatch = TRAILING_NUMBER.exec(cleaned);
  if (trailingMatch && trailingMatch[1].trim()) {
    const candidateSeries = trailingMatch[1].trim();
    // Avoid mistaking a bare year like "1949" as a series title.
    if (!/^\d+$/.test(candidateSeries)) {
      return {
        publicationQuery: candidateSeries,
        issueNumber: normalizeInducksIssueNumber(trailingMatch[2]),
      };
    }
  }

  return null;
}

export function resolveInducksIssueQuery(params: MetadataSearchParams): ResolvedInducksQuery | null {
  const rawTitle = params.title?.trim();
  if (rawTitle) {
    const direct = parseLooseIssueCode(rawTitle);
    if (direct) {
      return {
        searchInput: { directCode: direct },
        directCode: direct,
        issueNumber: normalizeInducksIssueNumber(direct.issueNumber),
      };
    }

    const parsedTitle = parseTitleForIssue(rawTitle);
    if (parsedTitle) {
      return {
        searchInput: {
          publicationQuery: parsedTitle.publicationQuery,
          issueNumber: parsedTitle.issueNumber,
        },
        publicationQuery: parsedTitle.publicationQuery,
        issueNumber: parsedTitle.issueNumber,
      };
    }
  }

  const seriesIndex = parseSeriesIndex(params.seriesIndex);
  const normalizedIndex = seriesIndex ? normalizeInducksIssueNumber(seriesIndex) : '';
  const typedSeries = params.titleIsExplicitQuery ? rawTitle : undefined;
  if (typedSeries && normalizedIndex) {
    const publicationQuery = cleanSeriesTitle(typedSeries);
    return {
      searchInput: { publicationQuery, issueNumber: normalizedIndex },
      publicationQuery,
      issueNumber: normalizedIndex,
    };
  }

  const storedSeries = params.seriesName?.trim();
  if (storedSeries && normalizedIndex) {
    const publicationQuery = cleanSeriesTitle(storedSeries);
    return {
      searchInput: { publicationQuery, issueNumber: normalizedIndex },
      publicationQuery,
      issueNumber: normalizedIndex,
    };
  }

  if (rawTitle) {
    return { searchInput: { freeText: rawTitle } };
  }

  if (storedSeries) {
    return { searchInput: { freeText: storedSeries } };
  }

  return null;
}

export function scoreInducksIssue(candidate: MetadataCandidate, params: MetadataSearchParams): number | null {
  const query = resolveInducksIssueQuery(params);
  if (!query) return null;

  if (query.directCode) {
    const parsedCandidate = parseLooseIssueCode(candidate.providerId);
    if (
      parsedCandidate &&
      parsedCandidate.publicationCode.toLowerCase() === query.directCode.publicationCode.toLowerCase() &&
      normalizeInducksIssueNumber(parsedCandidate.issueNumber) === normalizeInducksIssueNumber(query.directCode.issueNumber)
    ) {
      return 10;
    }
    return 0;
  }

  if (!query.publicationQuery || !query.issueNumber) return null;

  const seriesName = candidate.comicMetadata?.volumeName ?? candidate.seriesName;
  const issueNumber = candidate.comicMetadata?.issueNumber ?? parseSeriesIndex(candidate.seriesIndex);
  if (!seriesName || !issueNumber) return null;

  const candidateNum = normalizeInducksIssueNumber(issueNumber);
  if (candidateNum !== query.issueNumber && !candidateNum.startsWith(query.issueNumber)) {
    return 0;
  }

  const exactSeriesScore = scoreTitleMatch(normalizeTitleText(query.publicationQuery), normalizeTitleText(seriesName));
  const strippedSeriesScore = scoreTitleMatch(
    normalizePublicationText(query.publicationQuery),
    normalizePublicationText(seriesName.replace(PARENTHETICAL, ' ')),
  );

  const baseScore = Math.max(exactSeriesScore, strippedSeriesScore);
  return candidateNum === query.issueNumber ? baseScore : Math.max(0, baseScore - 1);
}
