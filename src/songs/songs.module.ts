import { Module } from '@nestjs/common';
import { FirestoreModule } from '../firestore/firestore.module';
import { AuthModule } from '../auth/auth.module';
import { SyncModule } from '../sync/sync.module';
import { SongsService } from './songs.service';
import { SongsController } from './songs.controller';
import { SearchRefreshScheduler } from './search-refresh.scheduler';
import { SongDeduplicationService } from './song-deduplication.service';
import { MetadataBackfillScheduler } from './metadata-backfill.scheduler';
import { TrendingRefreshScheduler } from './trending-refresh.scheduler';
import { CountrySearchScheduler } from './country-search.scheduler';
import { MusicMetadataService } from './music-metadata.service';
import { ModelController } from './model.controller';

@Module({
  imports: [FirestoreModule, AuthModule, SyncModule],
  controllers: [SongsController, ModelController],
  providers: [SongsService, SearchRefreshScheduler, SongDeduplicationService, MetadataBackfillScheduler, TrendingRefreshScheduler, CountrySearchScheduler, MusicMetadataService],
  exports: [SongsService, SongDeduplicationService],
})
export class SongsModule {}
