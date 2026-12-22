import { MetadataProviderKey, type MetadataCandidate } from '@bookorbit/types';
import { describe, expect, it } from 'vitest';

import { resolveInducksIssueQuery, scoreInducksIssue } from './inducks.matching';

describe('inducks.matching', () => {
  it('parses direct Inducks issue codes', () => {
    expect(resolveInducksIssueQuery({ title: 'it/TL 3500' })).toEqual({
      searchInput: { directCode: { publicationCode: 'it/TL', issueNumber: '3500' } },
      directCode: { publicationCode: 'it/TL', issueNumber: '3500' },
      issueNumber: '3500',
    });
    expect(resolveInducksIssueQuery({ title: 'it/TL    1' })?.directCode).toEqual({
      publicationCode: 'it/TL',
      issueNumber: '1',
    });
  });

  it('parses Italian Topolino title formats', () => {
    expect(resolveInducksIssueQuery({ title: 'Topolino 3500' })).toMatchObject({
      publicationQuery: 'Topolino',
      issueNumber: '3500',
    });
    expect(resolveInducksIssueQuery({ title: 'Topolino #03500' })).toMatchObject({
      publicationQuery: 'Topolino',
      issueNumber: '3500',
    });
    expect(resolveInducksIssueQuery({ title: 'Topolino n. 3500 - Speciale Natale' })).toMatchObject({
      publicationQuery: 'Topolino',
      issueNumber: '3500',
    });
    expect(resolveInducksIssueQuery({ title: 'Topolino (libretto) 3500B' })).toMatchObject({
      publicationQuery: 'Topolino (libretto)',
      issueNumber: '3500b',
    });
    expect(resolveInducksIssueQuery({ title: 'Topolino 3500 (2022)' })).toMatchObject({
      publicationQuery: 'Topolino',
      issueNumber: '3500',
    });
  });

  it('falls back to stored seriesName and seriesIndex when title has no issue number', () => {
    expect(
      resolveInducksIssueQuery({
        title: 'Zio Paperone e il mistero del Monte Orso',
        seriesName: 'Topolino',
        seriesIndex: '3500',
      }),
    ).toMatchObject({
      publicationQuery: 'Topolino',
      issueNumber: '3500',
    });
  });

  it('scores Topolino (libretto) #3500 highly for query "Topolino 3500"', () => {
    const candidate: MetadataCandidate = {
      provider: MetadataProviderKey.INDUCKS,
      providerId: 'it/TL 3500',
      displayTitle: 'Topolino (libretto) #3500',
      seriesName: 'Topolino (libretto)',
      seriesIndex: '3500',
      comicMetadata: {
        issueNumber: '3500',
        volumeName: 'Topolino (libretto)',
      },
    };

    const matchScore = scoreInducksIssue(candidate, { title: 'Topolino 3500' });
    const wrongIssueScore = scoreInducksIssue(candidate, { title: 'Topolino 3499' });
    const directCodeScore = scoreInducksIssue(candidate, { title: 'it/TL 3500' });

    expect(matchScore).toBeGreaterThanOrEqual(8);
    expect(wrongIssueScore).toBe(0);
    expect(directCodeScore).toBe(10);
  });
});
