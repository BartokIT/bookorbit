import { IsBoolean, IsOptional } from 'class-validator';

export class TriggerInducksSyncDto {
  @IsOptional()
  @IsBoolean()
  force?: boolean;
}
