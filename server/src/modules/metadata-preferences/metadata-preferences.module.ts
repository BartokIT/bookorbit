import { forwardRef, Module } from '@nestjs/common';
import { InducksModule } from '../inducks/inducks.module';
import { SetupOverviewModule } from '../setup-overview/setup-overview.module';
import { MetadataPreferencesSetupFlow } from './metadata-preferences.setup-flow';

import { MetadataHttpProviderModule } from '../metadata-http-provider/metadata-http-provider.module';
import { MetadataPreferenceResolver } from './metadata-preference-resolver';
import { MetadataPreferencesController } from './metadata-preferences.controller';
import { MetadataPreferencesService } from './metadata-preferences.service';
import { ProviderConfigController } from './provider-config.controller';
import { ProviderConfigService } from './provider-config.service';
import { ProviderLinkSettingsController } from './provider-link-settings.controller';

@Module({
  imports: [SetupOverviewModule, MetadataHttpProviderModule, forwardRef(() => InducksModule)],
  controllers: [MetadataPreferencesController, ProviderConfigController, ProviderLinkSettingsController],
  providers: [MetadataPreferencesSetupFlow, MetadataPreferencesService, MetadataPreferenceResolver, ProviderConfigService],
  exports: [MetadataPreferencesService, MetadataPreferenceResolver, ProviderConfigService],
})
export class MetadataPreferencesModule {}
