import { Body, Controller, Get, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { Permission } from '@bookorbit/types';

import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { TriggerInducksSyncDto } from './dto/trigger-inducks-sync.dto';
import { InducksSyncService } from './inducks-sync.service';

@Controller('inducks')
@RequirePermission(Permission.ManageMetadataConfig)
export class InducksController {
  constructor(private readonly syncService: InducksSyncService) {}

  @Get('status')
  getStatus() {
    return this.syncService.getStatus();
  }

  @Post('sync')
  @HttpCode(HttpStatus.ACCEPTED)
  triggerSync(@Body() dto: TriggerInducksSyncDto = {}) {
    return this.syncService.triggerSync({ force: dto.force });
  }
}
