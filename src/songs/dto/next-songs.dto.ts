import { Type } from 'class-transformer';
import {
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';

export class NextSongsDto {
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  excludeIds?: string[];

  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  limit?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Type(() => Number)
  minDurationSeconds?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  maxDurationSeconds?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  maxPerArtist?: number;
}
