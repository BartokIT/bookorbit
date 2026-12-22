import { forwardRef, Module } from '@nestjs/common';

import { MetadataPreferencesModule } from '../metadata-preferences/metadata-preferences.module';
import { InducksController } from './inducks.controller';
import { InducksRepository } from './inducks.repository';
import { InducksSyncService } from './inducks-sync.service';

@Module({
  imports: [forwardRef(() => MetadataPreferencesModule)],
  controllers: [InducksController],
  providers: [InducksRepository, InducksSyncService],
  exports: [InducksRepository, InducksSyncService],
})
export class InducksModule {}
