import { MetadataProviderKey, type ProviderConfigurations } from '@bookorbit/types';
import { describe, expect, it, vi } from 'vitest';

import type { InducksIssueRecord, InducksRepository } from '../../../inducks/inducks.repository';
import type { ProviderConfigService } from '../../../metadata-preferences/provider-config.service';
import { InducksProvider } from './inducks.provider';

function makeConfig(overrides: Partial<ProviderConfigurations['inducks']> = {}): ProviderConfigService {
  const config = {
    inducks: {
      enabled: true,
      characterLanguage: 'it',
      ...overrides,
    },
  } as ProviderConfigurations;
  return { getConfig: vi.fn().mockResolvedValue(config) } as unknown as ProviderConfigService;
}

const SAMPLE_RECORD: InducksIssueRecord = {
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
  stories: [{ storyCode: 'I TL 3500-1', title: 'Zio Paperone e il mistero del Monte Orso', kind: 'n', pages: 30 }],
  writers: ['Tito Faraci'],
  pencillers: ['Giorgio Cavazzano'],
  inkers: ['Sandro Zemolin'],
  colorists: [],
  letterers: [],
  coverArtists: ['Andrea Freccero'],
  characters: ['Paperino', 'Zio Paperone'],
};

describe('InducksProvider', () => {
  it('returns empty results when disabled', async () => {
    const repository = {
      searchIssues: vi.fn(),
      findIssueByCode: vi.fn(),
    } as unknown as InducksRepository;
    const provider = new InducksProvider(repository, makeConfig({ enabled: false }));

    expect(await provider.search({ title: 'Topolino 3500' })).toEqual([]);
    expect(await provider.lookupById('it/TL 3500')).toBeNull();
    expect(repository.searchIssues).not.toHaveBeenCalled();
    expect(repository.findIssueByCode).not.toHaveBeenCalled();
  });

  it('passes configured characterLanguage to repository on search and lookup', async () => {
    const repository = {
      searchIssues: vi.fn().mockResolvedValue([SAMPLE_RECORD]),
      findIssueByCode: vi.fn().mockResolvedValue(SAMPLE_RECORD),
    } as unknown as InducksRepository;
    const provider = new InducksProvider(repository, makeConfig({ characterLanguage: 'it' }));

    const results = await provider.search({ title: 'Topolino 3500' });
    expect(results).toHaveLength(1);
    expect(results[0].provider).toBe(MetadataProviderKey.INDUCKS);
    expect(results[0].providerId).toBe('it/TL 3500');
    expect(repository.searchIssues).toHaveBeenCalledWith({ publicationQuery: 'Topolino', issueNumber: '3500' }, 'it', 10);

    const lookedUp = await provider.lookupById('it/TL 3500');
    expect(lookedUp?.seriesName).toBe('Topolino (libretto)');
    expect(repository.findIssueByCode).toHaveBeenCalledWith('it/TL 3500', 'it');
  });

  it('builds canonical inducks.org issue URLs', () => {
    const repository = {} as InducksRepository;
    const provider = new InducksProvider(repository, makeConfig());
    expect(provider.bookUrl('it/TL 3500')).toBe('https://inducks.org/issue.php?c=it%2FTL%203500');
  });
});
