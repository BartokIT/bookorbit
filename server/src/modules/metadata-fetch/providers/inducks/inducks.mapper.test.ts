import { MetadataProviderKey } from '@bookorbit/types';
import { describe, expect, it } from 'vitest';

import type { InducksIssueRecord } from '../../../inducks/inducks.repository';
import { mapInducksIssueToCandidate } from './inducks.mapper';

describe('inducks.mapper', () => {
  it('maps a Topolino issue record into a full BookOrbit MetadataCandidate', () => {
    const record: InducksIssueRecord = {
      issueCode: 'it/TL 3500',
      publicationCode: 'it/TL',
      publicationTitle: 'Topolino (libretto)',
      countryCode: 'it',
      languageCode: 'it',
      publicationIssueCount: 3650,
      issueNumber: '3500',
      title: null,
      pages: 184,
      publishedDate: '2022-12-21',
      publishers: ['Panini Comics'],
      coverUrl: 'https://inducks.org/hr.php?normalsize=1&image=https%3A%2F%2Foutducks.org%2Fwebusers%2Fwebusers%2F2022%2F12%2Fit_tl_3500a_001.jpg',
      stories: [
        { storyCode: 'I TL 3500-1', title: 'Zio Paperone e il mistero del Monte Orso', kind: 'n', pages: 30 },
        { storyCode: 'I TL 3500-2', title: 'Pippo e la conta natalizia', kind: 'n', pages: 24 },
      ],
      writers: ['Tito Faraci'],
      pencillers: ['Giorgio Cavazzano'],
      inkers: ['Sandro Zemolin'],
      colorists: ['Manuel Giarolli'],
      letterers: [],
      coverArtists: ['Andrea Freccero'],
      characters: ['Banda Bassotti', 'Paperino', 'Zio Paperone'],
    };

    const candidate = mapInducksIssueToCandidate(record);

    expect(candidate).toEqual({
      provider: MetadataProviderKey.INDUCKS,
      providerId: 'it/TL 3500',
      title: undefined,
      displayTitle: 'Topolino (libretto) #3500',
      authors: ['Tito Faraci'],
      description: '- Zio Paperone e il mistero del Monte Orso (I TL 3500-1, 30 pp.)\n- Pippo e la conta natalizia (I TL 3500-2, 24 pp.)',
      publisher: 'Panini Comics',
      publishedDate: '2022-12-21',
      publishedYear: 2022,
      language: 'it',
      pageCount: 184,
      seriesName: 'Topolino (libretto)',
      seriesIndex: '3500',
      seriesTotalBooks: 3650,
      coverUrl: 'https://inducks.org/hr.php?normalsize=1&image=https%3A%2F%2Foutducks.org%2Fwebusers%2Fwebusers%2F2022%2F12%2Fit_tl_3500a_001.jpg',
      sourceUrl: 'https://inducks.org/issue.php?c=it%2FTL%203500',
      mediaKind: 'comic',
      comicMetadata: {
        issueNumber: '3500',
        volumeName: 'Topolino (libretto)',
        pencillers: ['Giorgio Cavazzano'],
        inkers: ['Sandro Zemolin'],
        colorists: ['Manuel Giarolli'],
        letterers: [],
        coverArtists: ['Andrea Freccero'],
        characters: ['Banda Bassotti', 'Paperino', 'Zio Paperone'],
        teams: [],
        locations: [],
        storyArcs: [],
      },
    });
  });
});
