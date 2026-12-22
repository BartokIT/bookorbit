import { Injectable } from '@nestjs/common';
import { MetadataCandidate, MetadataProviderKey } from '@bookorbit/types';

import type { ProviderCacheSpec } from '../../../../common/provider-cache/provider-cache-spec';
import { InducksRepository } from '../../../inducks/inducks.repository';
import { ProviderConfigService } from '../../../metadata-preferences/provider-config.service';
import { IdentifiableProvider } from '../metadata-provider';
import { MetadataSearchParams } from '../metadata-search-params';
import { pickSearchInputs, providerCacheContext, requestedMax } from '../provider-cache';
import { normalizeMaxCandidates } from '../provider-utils';
import { buildInducksIssueUrl, mapInducksIssueToCandidate } from './inducks.mapper';
import { resolveInducksIssueQuery } from './inducks.matching';

const DEFAULT_INDUCKS_MAX_RESULTS = 10;

@Injectable()
export class InducksProvider implements IdentifiableProvider {
  readonly key = MetadataProviderKey.INDUCKS;
  readonly label = 'Inducks';
  readonly identifiable = true as const;
  readonly coverShape = 'portrait' as const;
  readonly mediaKinds = ['comic'] as const;

  readonly cache: ProviderCacheSpec<MetadataSearchParams> = {
    version: 1,
    trustEmpty: false,
    context: async () => {
      const { enabled, characterLanguage } = (await this.providerConfig.getConfig()).inducks;
      return providerCacheContext(enabled, { characterLanguage });
    },
    describeSearch: (params) => ({
      inputs: pickSearchInputs(params, ['title', 'seriesName', 'seriesIndex', 'titleIsExplicitQuery']),
      maxCandidates: requestedMax(params),
    }),
    describeLookup: (providerId) => ({ inputs: { id: providerId } }),
  };

  constructor(
    private readonly repository: InducksRepository,
    private readonly providerConfig: ProviderConfigService,
  ) {}

  bookUrl(id: string): string | undefined {
    const trimmed = id.trim();
    return trimmed ? buildInducksIssueUrl(trimmed) : undefined;
  }

  async search(params: MetadataSearchParams): Promise<MetadataCandidate[]> {
    const { enabled, characterLanguage } = await this.providerConfig.getConfig().then((c) => c.inducks);
    if (!enabled) return [];

    const resolved = resolveInducksIssueQuery(params);
    if (!resolved) return [];

    const maxCandidates = normalizeMaxCandidates(params.maxCandidatesPerProvider, DEFAULT_INDUCKS_MAX_RESULTS);
    const records = await this.repository.searchIssues(resolved.searchInput, characterLanguage, maxCandidates);
    return records.map(mapInducksIssueToCandidate);
  }

  async lookupById(providerId: string): Promise<MetadataCandidate | null> {
    const { enabled, characterLanguage } = await this.providerConfig.getConfig().then((c) => c.inducks);
    if (!enabled) return null;

    const record = await this.repository.findIssueByCode(providerId, characterLanguage);
    return record ? mapInducksIssueToCandidate(record) : null;
  }
}
