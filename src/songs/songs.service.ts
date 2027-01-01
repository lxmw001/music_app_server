import { Inject, Injectable, NotFoundException, Logger, OnModuleInit } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import * as admin from 'firebase-admin';
import { FirestoreService } from '../firestore/firestore.service';
import { GeminiService } from '../sync/gemini.service';
import { YouTubeService } from '../sync/youtube.service';
import { LastFmService } from '../sync/lastfm.service';
import { SongDeduplicationService } from './song-deduplication.service';
import { MusicMetadataService } from './music-metadata.service';
import { CacheKeys } from '../cache/cache-keys';
import { PaginationDto } from './dto/pagination.dto';
import { SongResponseDto } from './dto/song-response.dto';
import { SearchYouTubeDto } from './dto/search-youtube.dto';
import { SearchYouTubeResponseDto, SearchSongDto } from './dto/search-youtube-response.dto';
import { NextSongsDto } from './dto/next-songs.dto';

export interface NextSongsResult {
  source: 'related' | 'generated' | 'mixed' | 'none';
  songs: SearchSongDto[];
}

interface NextMixSeed {
  title: string;
  artist: string;
  genres: string[];
  releaseYear?: number;
}

const NEXT_MIX_BLOCKED_TITLE =
  /\b(live|en vivo|concierto|directo|cover|karaoke|karaoké|reaction|reacci[oó]n|tutorial|how to|full album|[aá]lbum completo|playlist|megamix|mix\s+\d|\d+\s*(hours?|horas?|hrs?)|slowed|reverb|sped up|speed up|nightcore|8d audio|instrumental|lofi|lo-fi|bass boosted|loop|ringtone|tono de llamada|behind the scenes|making of|trailer|entrevista|interview|audiolibro|podcast|compilation|recopilaci[oó]n|top \d+|grandes [eé]xitos|greatest hits)\b/i;
const NEXT_MIX_VARIANT_TITLE = /\b(remix|rmx|edit|bootleg|mashup|versi[oó]n)\b/i;
const NEXT_MIX_STOP_WORDS = new Set([
  'the', 'you', 'and', 'my', 'your', 'love', 'me', 'to', 'in', 'of', 'is', 'it',
  'baby', 'with', 'for', 'on', 'not', 'feel', 'we', 'this', 'that', 'all', 'night',
  'when', 'down', 'dont', "don't", 'que', 'contigo', 'como', 'para', 'una', 'uno',
]);

function normalizeMixText(value: string | null | undefined): string {
  return (value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeMixArtist(value: string | null | undefined): string {
  return normalizeMixText(value)
    .replace(/\b(topic|vevo|official|music|tv)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function mixGenreFamily(value: string): string | null {
  const genre = normalizeMixText(value);
  if (/(metal|rock|punk|grunge|alternat|indie|hardcore)/.test(genre)) return 'rock';
  if (/(electronic|electronica|edm|dance|house|techno|trance|disco|dubstep|synth)/.test(genre)) return 'electronic';
  if (/(hip hop|hiphop|rap|trap|urban|reggaeton|r b|rnb|soul|funk)/.test(genre)) return 'urban';
  if (/(reggae|dancehall|ska)/.test(genre)) return 'reggae';
  if (/(jazz|blues|classical|clasica|opera|soundtrack|banda sonora|orchestra|ambient)/.test(genre)) return 'jazz';
  if (/(folk|country|acoustic|acustic|flamenco|bolero|ranchera|regional|norteno|banda|cumbia|salsa|bachata|merengue|vallenato)/.test(genre)) return 'folk';
  if (/(pop|latin|latino|k pop|j pop)/.test(genre)) return 'pop';
  return null;
}

const NEXT_MIX_COMPATIBLE_FAMILIES: Record<string, string[]> = {
  rock: ['rock'],
  electronic: ['electronic', 'pop'],
  pop: ['pop', 'electronic', 'urban', 'folk', 'jazz'],
  urban: ['urban', 'pop', 'reggae'],
  reggae: ['reggae', 'urban'],
  folk: ['folk', 'pop'],
  jazz: ['jazz', 'pop'],
};

function mixGenreMatch(seedGenres: string[], candidateGenres: string[] | undefined): number {
  const candidate = candidateGenres ?? [];
  if (seedGenres.length === 0 || candidate.length === 0) return 0;

  const seedNormalized = new Set(seedGenres.map(normalizeMixText).filter(Boolean));
  if (candidate.some(g => seedNormalized.has(normalizeMixText(g)))) return 2;

  const seedFamilies = new Set(
    seedGenres.map(mixGenreFamily).filter((g): g is string => Boolean(g)),
  );
  const candidateFamilies = new Set(
    candidate.map(mixGenreFamily).filter((g): g is string => Boolean(g)),
  );
  for (const seedFamily of seedFamilies) {
    for (const candidateFamily of candidateFamilies) {
      if ((NEXT_MIX_COMPATIBLE_FAMILIES[seedFamily] ?? []).includes(candidateFamily)) {
        return 1;
      }
    }
  }
  return 0;
}

function isSameMixArtist(seed: NextMixSeed, candidate: SearchSongDto): boolean {
  const seedArtist = normalizeMixArtist(seed.artist);
  const candidateArtist = normalizeMixArtist(candidate.artistName);
  return Boolean(seedArtist) && seedArtist === candidateArtist;
}

function isRelevantNextMixCandidate(seed: NextMixSeed, candidate: SearchSongDto): boolean {
  if (isSameMixArtist(seed, candidate)) return true;
  return mixGenreMatch(seed.genres, candidate.genres) > 0;
}

function isBlockedNextMixTitle(title: string | null | undefined, seedTitle: string): boolean {
  const normalized = normalizeMixText(title);
  if (!normalized || normalized === normalizeMixText(seedTitle)) return true;
  if (NEXT_MIX_BLOCKED_TITLE.test(title ?? '') || NEXT_MIX_VARIANT_TITLE.test(title ?? '')) {
    return true;
  }
  return false;
}

function mixTitleTokens(title: string | null | undefined): string[] {
  return normalizeMixText(title)
    .split(' ')
    .filter(token => token.length > 2 && !NEXT_MIX_STOP_WORDS.has(token));
}

function mixReleaseYear(releaseDate: string | undefined): number | undefined {
  const match = /^(\d{4})/.exec(releaseDate ?? '');
  return match ? Number(match[1]) : undefined;
}

function nextMixScore(seed: NextMixSeed, candidate: SearchSongDto): number {
  let score = 0;
  if (isSameMixArtist(seed, candidate)) score += 4;

  const genreMatch = mixGenreMatch(seed.genres, candidate.genres);
  score += genreMatch === 2 ? 3 : genreMatch === 1 ? 1.5 : 0;

  const seedTokens = new Set(mixTitleTokens(seed.title));
  const sharedTokens = mixTitleTokens(candidate.title).filter(t => seedTokens.has(t));
  score += Math.min(2, sharedTokens.length * 0.5);

  const candidateYear = mixReleaseYear(candidate.releaseDate);
  if (seed.releaseYear && candidateYear) {
    const difference = Math.abs(seed.releaseYear - candidateYear);
    if (difference <= 20) score += Math.max(0, 1 - difference / 20);
  }
  return score;
}

interface SongDocument {
  title: string;
  artistName: string;
  originalName?: string;
  videoTitle?: string;
  channelTitle?: string;
  releaseDate?: string;
  durationSeconds: number;
  coverImageUrl: string | null;
  youtubeId: string | null;
  youtubeIdPendingReview: boolean;
  artistId: string | null;
  albumId: string | null;
  album?: string;
  genre: string | null;
  genres?: string[];
  tags: string[];
  listeners?: number;
  mbid?: string;
  searchQuery: string;
  streamUrl?: string | null;
  streamUrlExpiresAt?: FirebaseFirestore.Timestamp | null;
  createdAt: FirebaseFirestore.Timestamp;
  updatedAt: FirebaseFirestore.Timestamp;
}

@Injectable()
export class SongsService implements OnModuleInit {
  private readonly logger = new Logger(SongsService.name);
  private searchesCache: Array<{ query: string; searchCount: number; lastSearched: Date }> = [];

  constructor(
    private readonly firestore: FirestoreService,
    private readonly gemini: GeminiService,
    private readonly youtube: YouTubeService,
    private readonly lastfm: LastFmService,
    private readonly musicMetadata: MusicMetadataService,
    private readonly dedup: SongDeduplicationService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  async onModuleInit() {
    this.logger.log('Loading all searches into cache on startup');
    await this.loadSearchesCache();
  }

  private async loadSearchesCache() {
    try {
      const snapshot = await this.firestore.collection('youtube_searches')
        .orderBy('searchCount', 'desc')
        .limit(1000)
        .get();

      this.searchesCache = snapshot.docs.map(doc => {
        const data = doc.data();
        return {
          query: data.query || doc.id.replace(/-/g, ' '),
          searchCount: data.searchCount || 0,
          lastSearched: data.lastSearched?.toDate() || new Date(),
        };
      });

      this.logger.log(`Loaded ${this.searchesCache.length} searches into cache`);
    } catch (error) {
      this.logger.error(`Failed to load searches cache: ${error.message}`);
    }
  }

  async getAllSearches(): Promise<string[]> {
    return this.searchesCache.map(s => s.query);
  }

  private updateSearchesCache(query: string, searchCount: number, lastSearched: Date) {
    // Find existing entry
    const existingIndex = this.searchesCache.findIndex(s => s.query.toLowerCase() === query.toLowerCase());
    
    if (existingIndex >= 0) {
      // Update existing
      this.searchesCache[existingIndex].searchCount = searchCount;
      this.searchesCache[existingIndex].lastSearched = lastSearched;
    } else {
      // Add new
      this.searchesCache.push({ query, searchCount, lastSearched });
    }

    // Re-sort by searchCount
    this.searchesCache.sort((a, b) => b.searchCount - a.searchCount);

    // Keep only top 1000
    if (this.searchesCache.length > 1000) {
      this.searchesCache = this.searchesCache.slice(0, 1000);
    }
  }

  async findById(id: string): Promise<SearchSongDto> {
    const key = CacheKeys.song(id);
    const cached = await this.cache.get<SearchSongDto>(key);
    if (cached) return cached;

    const doc = await this.firestore.doc(`songs/${id}`).get();
    if (!doc.exists) throw new NotFoundException('Song not found');

    const data = doc.data() as SongDocument;
    const response: SearchSongDto = {
      id: doc.id,
      title: data.title,
      artistName: data.artistName,
      originalName: data.originalName || data.videoTitle || data.title,
      artistId: data.artistId,
      albumId: data.albumId,
      album: data.album,
      duration: data.durationSeconds,
      thumbnailUrl: data.coverImageUrl,
      youtubeId: data.youtubeId,
      genres: data.genres || [],
      tags: data.tags || [],
      listeners: data.listeners,
      mbid: data.mbid,
      rank: 0,
      ...this.resolveStreamUrl(data),
    };

    await this.cache.set(key, response, 300_000);
    return response;
  }

  /**
   * Fetch the tracks of a YouTube playlist. Maps video ids to known songs
   * docs; unknown videos are returned as lightweight song entries (no
   * Gemini/Last.fm enrichment — that happens on play, like search does).
   */
  async getPlaylistTracks(playlistId: string, limit: number = 50): Promise<SearchSongDto[]> {
    const key = CacheKeys.playlistTracks(playlistId);
    const cached = await this.cache.get<SearchSongDto[]>(key);
    if (cached) return cached;

    const videoIds = await this.youtube.getPlaylistVideoIds(playlistId, limit);
    if (videoIds.length === 0) return [];

    // Map video ids to known songs docs
    const idChunks = this.chunkArray(videoIds, 10);
    const snapshots = await Promise.all(
      idChunks.map(chunk =>
        this.firestore.collection('songs').where('youtubeId', 'in', chunk).get(),
      ),
    );
    const knownByVideoId = new Map<string, any>();
    for (const snapshot of snapshots) {
      for (const doc of snapshot.docs) {
        const data = doc.data();
        if (data.youtubeId) knownByVideoId.set(data.youtubeId, { id: doc.id, ...data });
      }
    }

    // Enrich unknown videos with YouTube metadata (title/channel/duration)
    // and drop non-music items (category != Music) and deleted/private videos.
    const unknownIds = videoIds.filter(id => !knownByVideoId.has(id));
    const details = unknownIds.length > 0
      ? await this.youtube.getVideoDetails(unknownIds)
      : [];
    const detailByVideoId = new Map(details.map(d => [d.videoId, d]));

    const tracks: SearchSongDto[] = videoIds
      .map((videoId, index) => {
        const known = knownByVideoId.get(videoId);
        if (known) {
          const data = known as SongDocument & { id: string };
          // Some songs docs exist but haven't been enriched yet (empty
          // title/artist) — fall back to the original YouTube video title
          // and, for the artist, to the YouTube channel name.
          const fallbackTitle = data.title || data.originalName || data.videoTitle || '';
          const fallbackArtist = data.artistName || data.channelTitle || '';
          return {
            id: known.id,
            title: this.decodeHtmlEntities(fallbackTitle),
            artistName: this.decodeHtmlEntities(fallbackArtist),
            originalName: data.originalName || data.videoTitle || fallbackTitle,
            duration: data.durationSeconds,
            thumbnailUrl: data.coverImageUrl,
            youtubeId: data.youtubeId,
            genres: data.genres || [],
            tags: data.tags || [],
            rank: index + 1,
            ...this.resolveStreamUrl(data as SongDocument),
          };
        }
        const detail = detailByVideoId.get(videoId);
        if (!detail) return null; // deleted/private video
        // Non-music uploads (podcasts, talk shows, vlogs...) don't belong
        // in a music playlist view.
        if (!detail.isMusic) return null;
        return {
          title: this.decodeHtmlEntities(detail.title),
          artistName: this.decodeHtmlEntities(detail.channelTitle),
          originalName: detail.title,
          duration: detail.durationSeconds,
          thumbnailUrl: detail.thumbnailUrl,
          youtubeId: videoId,
          genres: [],
          tags: [],
          rank: index + 1,
        } as SearchSongDto;
      })
      .filter((s): s is SearchSongDto => s !== null);

    await this.cache.set(key, tracks, 600_000);
    return tracks;
  }

  async findAll(pagination: PaginationDto): Promise<SearchSongDto[]> {
    const { page, pageSize } = pagination;
    const limit = page * pageSize;

    const snapshot = await this.firestore
      .collection('songs')
      .orderBy('createdAt')
      .limit(limit)
      .get();

    const docs = snapshot.docs.slice((page - 1) * pageSize);

    return docs.map((doc) => {
      const data = doc.data() as SongDocument;
      return {
        id: doc.id,
        title: data.title,
        artistName: data.artistName,
        originalName: data.originalName || data.videoTitle || data.title,
        artistId: data.artistId,
        albumId: data.albumId,
        album: data.album,
        duration: data.durationSeconds,
        thumbnailUrl: data.coverImageUrl,
        youtubeId: data.youtubeId,
        genres: data.genres || [],
        tags: data.tags || [],
        listeners: data.listeners,
        mbid: data.mbid,
        rank: 0,
        ...this.resolveStreamUrl(data),
      };
    });
  }

  private generateTagsFromQuery(query: string): string[] {
    const normalized = query.toLowerCase().trim();
    const tags = new Set<string>();

    tags.add(normalized);

    const words = normalized.split(/[\s\-_]+/).filter(w => w.length >= 3);
    words.forEach(word => tags.add(word));

    return Array.from(tags).filter(tag => !/^\d{4}$/.test(tag));
  }

  private generateSearchTokens(text: string): string[] {
    const normalized = text.toLowerCase();
    const tokens = new Set<string>();

    const words = normalized.split(/[\s\-_.,!?()]+/).filter(w => w.length > 0);

    for (const word of words) {
      if (word.length >= 3) {
        tokens.add(word);
        for (let i = 3; i <= word.length; i++) {
          tokens.add(word.substring(0, i));
        }
      }
    }

    return Array.from(tokens);
  }

  private chunkArray<T>(array: T[], size: number): T[][] {
    const chunks = [];
    for (let i = 0; i < array.length; i += size) {
      chunks.push(array.slice(i, i + size));
    }
    return chunks;
  }

  /** Decode HTML entities that YouTube API returns in titles/channels (e.g. &#39;). */
  private decodeHtmlEntities(text: string): string {
    if (!text || !text.includes('&')) return text;
    return text
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#0?39;/g, "'")
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&nbsp;/g, ' ');
  }

  async findAlternative(songId: string): Promise<SearchSongDto> {
    const doc = await this.firestore.doc(`songs/${songId}`).get();
    if (!doc.exists) throw new NotFoundException('Song not found');

    const song = doc.data()!;
    const query = `${song.title} ${song.artistName}`;
    this.logger.log(`Finding alternative for "${song.title}" - ${song.artistName} (youtubeId: ${song.youtubeId})`);

    const results = await this.youtube.searchVideos(query, 10);
    const candidates = results.filter(r =>
      r.videoId !== song.youtubeId &&
      r.playable !== false &&
      !this.isMixOrVideo(r.title, r.durationSeconds)
    );

    if (candidates.length === 0) {
      throw new NotFoundException('No alternative video found');
    }

    // Try each candidate in order — prefer already existing in DB
    for (const candidate of candidates) {
      const existingSnapshot = await this.firestore.collection('songs')
        .where('youtubeId', '==', candidate.videoId)
        .limit(1)
        .get();

      if (!existingSnapshot.empty) {
        const existingDoc = existingSnapshot.docs[0];
        const existingData = existingDoc.data();
        // Update original song's youtubeId to point to the working video
        const oldYoutubeId = song.youtubeId;
        await this.firestore.doc(`songs/${songId}`).update({
          youtubeId: candidate.videoId,
          updatedAt: new Date(),
        });
        // Record old youtubeId as duplicate so future searches redirect here
        await this.dedup.recordDuplicate(oldYoutubeId, songId, candidate.videoId);
        this.logger.log(`Updated "${song.title}" youtubeId: ${oldYoutubeId} → ${candidate.videoId}`);
        const updatedSong = await this.firestore.doc(`songs/${songId}`).get();
        return this.mapToSongResponse(songId, updatedSong.data()!);
      }
    }

    // No existing match — pick the best candidate and update the original song
    const best = candidates[0];
    const metadata = await this.lastfm.searchTrack(song.title, song.artistName);
    const allGenres = [...new Set([...(metadata?.tags || [])])].slice(0, 5);

    const oldYoutubeId = song.youtubeId;
    await this.firestore.doc(`songs/${songId}`).update({
      title: song.title,
      videoTitle: best.title,
      artistName: song.artistName,
      youtubeId: best.videoId,
      coverImageUrl: metadata?.albumArt || best.thumbnailUrl || song.coverImageUrl,
      durationSeconds: best.durationSeconds || song.durationSeconds,
      genres: allGenres.length > 0 ? allGenres : song.genres,
      tags: metadata?.rawTags || song.tags,
      updatedAt: new Date(),
    });
    // Record old youtubeId as duplicate
    await this.dedup.recordDuplicate(oldYoutubeId, songId, best.videoId);
    this.logger.log(`Updated "${song.title}" youtubeId: ${oldYoutubeId} → ${best.videoId}`);

    const updatedDoc = await this.firestore.doc(`songs/${songId}`).get();
    return this.mapToSongResponse(songId, updatedDoc.data()!);
  }

  private extractJson(text: string): string {
    const match = text.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (match) return match[1].trim();

    const start = text.search(/[\[{]/);
    const end = text.lastIndexOf(text[start] === '[' ? ']' : '}');

    if (start !== -1 && end !== -1 && end > start) {
      return text.slice(start, end + 1);
    }

    return text;
  }

  async searchYouTube(dto: SearchYouTubeDto): Promise<SearchYouTubeResponseDto> {
    const normalizedQuery = this.normalizeSearchQuery(dto.query);
    const force = dto.force === true;

    if (!force) {
      // 1. Check in-memory cache first (5 min TTL)
      const memCacheKey = `yt_search:${normalizedQuery}`;
      const memCached = await this.cache.get<SearchYouTubeResponseDto>(memCacheKey);
      if (memCached) {
        this.logger.log(`Memory cache hit for "${dto.query}"`);
        return memCached;
      }

      // 2. Check Firestore exact match
      let cached = await this.firestore.doc(`youtube_searches/${normalizedQuery}`).get();

      // 3. If no exact match, try fuzzy search
      if (!cached.exists) {
        const fuzzyMatch = await this.findSimilarSearch(dto.query);
        if (fuzzyMatch) {
          cached = fuzzyMatch;
          this.firestore.doc(`youtube_searches/${fuzzyMatch.id}`).update({
            variations: admin.firestore.FieldValue.arrayUnion(dto.query.toLowerCase()),
          }).catch(() => {});
        }
      }

      if (cached.exists) {
        const data = cached.data();
        const lastUpdated = data.lastUpdated?.toDate();
        const isStale = !lastUpdated || (Date.now() - lastUpdated.getTime()) > 7 * 24 * 60 * 60 * 1000;

        this.firestore.doc(`youtube_searches/${cached.id}`).update({
          searchCount: (data.searchCount || 0) + 1,
          lastSearched: new Date(),
        }).catch(() => {});

        // Update in-memory cache
        this.updateSearchesCache(data.query || dto.query, (data.searchCount || 0) + 1, new Date());

        if (!isStale) {
          const result = await this.enrichSearchResults(data);
          await this.cache.set(memCacheKey, result, 300_000);
          return result;
        }

        // Stale-while-revalidate
        this.logger.log(`Stale cache for "${dto.query}" — returning stale, refreshing in background`);
        const staleResult = await this.enrichSearchResults(data);
        await this.cache.set(memCacheKey, staleResult, 300_000);
        this.refreshSearchCache(dto, normalizedQuery).catch(err =>
          this.logger.error(`Background refresh failed for "${dto.query}": ${err.message}`)
        );
        return staleResult;
      }
    }

    this.logger.log(`Force refresh for "${dto.query}"`);
    return this.refreshSearchCache(dto, normalizedQuery, true);
  }

  private async refreshSearchCache(dto: SearchYouTubeDto, normalizedQuery: string, force: boolean = false): Promise<SearchYouTubeResponseDto> {
    // --- Natural language intent parsing ---
    let effectiveQuery = dto.query;
    let intentFilter: { genre?: string; mood?: string; tags?: string[] } | null = null;

    const intent = await this.gemini.parseSearchIntent(dto.query);
    if (intent?.isNaturalLanguage) {
      effectiveQuery = intent.refinedQuery || dto.query;
      intentFilter = {
        genre: intent.genre ?? undefined,
        mood: intent.mood ?? undefined,
        tags: intent.tags?.length ? intent.tags : undefined,
      };
      this.logger.log(
        `NL search: "${dto.query}" → query: "${effectiveQuery}", genre: ${intent.genre}, mood: ${intent.mood}`
      );
    }

    // YouTube search using refined query (videos + playlists in parallel)
    const [results, playlistResults] = await Promise.all([
      this.youtube.searchVideos(effectiveQuery, 20),
      this.youtube.searchPlaylists(effectiveQuery, 5).catch(() => []),
    ]);

    const allVideoIds = results.map(r => r.videoId).filter(Boolean);
    const idChunks = this.chunkArray(allVideoIds, 10);

    // Batch-check both collections in parallel
    const [knownSongSnapshots, knownItemSnapshots] = await Promise.all([
      Promise.all(idChunks.map(chunk =>
        this.firestore.collection('songs').where('youtubeId', 'in', chunk).get()
      )),
      Promise.all(idChunks.map(chunk =>
        this.firestore.collection('youtube_items').where('videoId', 'in', chunk).get()
      )),
    ]);

    // Build known songs map (videoId → song doc)
    const knownSongsMap = new Map<string, any>();
    for (const snapshot of knownSongSnapshots) {
      for (const doc of snapshot.docs) {
        const data = doc.data();
        if (data.youtubeId) knownSongsMap.set(data.youtubeId, { id: doc.id, ...data });
      }
    }

    // Build known items map (videoId → { type, title, thumbnailUrl })
    const knownItemsMap = new Map<string, any>();
    for (const snapshot of knownItemSnapshots) {
      for (const doc of snapshot.docs) {
        const data = doc.data();
        if (data.videoId) knownItemsMap.set(data.videoId, data);
      }
    }

    // Separate results into known and unknown
    const unknownForGemini = force
      ? results
      : results.filter(r => !knownSongsMap.has(r.videoId) && !knownItemsMap.has(r.videoId));

    this.logger.log(
      `YouTube: ${results.length} results — ${knownSongsMap.size} known songs, ` +
      `${knownItemsMap.size} known items, ${unknownForGemini.length} need Gemini`
    );

    // Build pre-classified lists from known items
    let classifiedMixes: any[] = [];
    let classifiedVideos: any[] = [];
    let classifiedArtists: any[] = [];

    let rankMix = 1, rankVideo = 1, rankArtist = 1;
    for (const result of results) {
      const item = knownItemsMap.get(result.videoId);
      if (!item) continue;
      const entry = { title: item.title, videoId: result.videoId, thumbnailUrl: result.thumbnailUrl || item.thumbnailUrl || '' };
      if (item.type === 'mix') classifiedMixes.push({ ...entry, rank: rankMix++ });
      else if (item.type === 'video') classifiedVideos.push({ ...entry, rank: rankVideo++ });
      else if (item.type === 'artist') classifiedArtists.push({ name: item.title, rank: rankArtist++, artistId: null });
    }

    // --- Hoisted: declared before if/else so both branches and searchData can access them ---
    const songRefs: Array<any> = [];
    const seenDbIds = new Set<string>();
    let rankCounter = 1;

    if (unknownForGemini.length > 0) {
      const prompt = `Classify these YouTube music results. EVERY song MUST have genres — guess from the title, artist, and channel name.

Rules:
- Songs: Single music tracks. Clean title (remove: Official Video, Lyrics, Audio, VEVO). Extract artist name. **Every song must have at least 2 genres** (e.g., pop, reggaeton, rock, latin, hip-hop, electronic, salsa, bachata, vallenato, merengue, trap, R&B, indie, k-pop, classical, jazz, blues, country, folk, metal, punk, soul, funk, disco, reggae, ska, gospel, house, techno, dubstep, dancehall, afrobeat, corridos, norteño, banda, cumbia, sertanejo, pagode, samba, bossa nova, tango, flamenco).
- Mixes: Playlists, compilations, DJ sets, "Best of" collections, "Top Hits" collections.
- Videos: Interviews, behind-the-scenes, live performances (not music videos).
- Artists: Artist channels or profiles.

Return JSON only — genres is REQUIRED for every song:
{
  "songs": [{"title":"Clean Title","artistName":"Artist","videoId":"abc","genres":["genre1","genre2"]}],
  "mixes": [{"title":"Mix Title","videoId":"xyz"}],
  "videos": [{"title":"Video Title","videoId":"def"}],
  "artists": [{"name":"Artist Name"}]
}

Input: ${JSON.stringify(unknownForGemini.map(r => ({ videoId: r.videoId, title: r.title, channel: r.channelTitle, duration: r.durationSeconds })))}`;

      const text = await this.gemini.generate(prompt);
      const classified = JSON.parse(this.extractJson(text));

      // Merge Gemini-classified non-song items
      const newMixes = (classified.mixes || []).map((m: any) => ({
        ...m, rank: rankMix++,
        thumbnailUrl: results.find(r => r.videoId === m.videoId)?.thumbnailUrl || '',
      }));
      const newVideos = (classified.videos || []).map((v: any) => ({
        ...v, rank: rankVideo++,
        thumbnailUrl: results.find(r => r.videoId === v.videoId)?.thumbnailUrl || '',
      }));
      const newArtists = (classified.artists || []).map((a: any) => ({
        ...a, rank: rankArtist++, artistId: null,
      }));

      classifiedMixes = [...classifiedMixes, ...newMixes];
      classifiedVideos = [...classifiedVideos, ...newVideos];
      classifiedArtists = [...classifiedArtists, ...newArtists];

      // Persist new non-song items to youtube_items (fire-and-forget)
      const itemsToSave = [
        ...newMixes.map(m => ({ videoId: m.videoId, type: 'mix', title: m.title, thumbnailUrl: m.thumbnailUrl })),
        ...newVideos.map(v => ({ videoId: v.videoId, type: 'video', title: v.title, thumbnailUrl: v.thumbnailUrl })),
        ...newArtists.map(a => ({ videoId: unknownForGemini.find(r => r.channelTitle === a.name)?.videoId, type: 'artist', title: a.name, thumbnailUrl: '' })),
      ].filter(item => item.videoId);

      Promise.all(
        itemsToSave.map(item =>
          this.firestore.doc(`youtube_items/${item.videoId}`).set({ ...item, seenAt: new Date() })
        )
      ).catch(err => this.logger.warn(`Failed to save youtube_items: ${err.message}`));

      // Handle classified songs from Gemini
      const geminiSongs = classified.songs || [];
      const knownClassifiedSongs = geminiSongs.filter((s: any) => knownSongsMap.has(s.videoId));
      const unknownClassifiedSongs = geminiSongs.filter((s: any) => !knownSongsMap.has(s.videoId));

      this.logger.log(
        `Gemini classified ${geminiSongs.length} songs — ${knownClassifiedSongs.length} already in DB, ${unknownClassifiedSongs.length} new`
      );

      // Add known songs to songRefs (update DB with cleaned names when force)
      for (const song of knownClassifiedSongs) {
        const known = knownSongsMap.get(song.videoId);
        if (known && !seenDbIds.has(known.id)) {
          seenDbIds.add(known.id);
          songRefs.push({ songId: known.id, rank: rankCounter++, videoId: song.videoId, title: song.title, artistName: song.artistName });
          if (force) {
            this.firestore.doc(`songs/${known.id}`).update({
              title: song.title,
              artistName: song.artistName,
              genres: song.genres || [],
              updatedAt: new Date(),
            }).catch(err => this.logger.warn(`Failed to update song ${known.id}: ${err.message}`));
          }
        }
      }

      // Process unknown songs: dedup + Last.fm enrichment
      if (unknownClassifiedSongs.length > 0) {
        // Step A: check song_duplicates cache
        const dedupChecks = await Promise.all(
          unknownClassifiedSongs.map(s => this.dedup.getCanonicalSongId(s.videoId))
        );
        const trulyUnknown = unknownClassifiedSongs.filter((_, i) => !dedupChecks[i]);
        const knownDuplicates = unknownClassifiedSongs.filter((_, i) => !!dedupChecks[i]);

        for (let i = 0; i < unknownClassifiedSongs.length; i++) {
          const canonicalId = dedupChecks[i];
          if (canonicalId && !seenDbIds.has(canonicalId)) {
            seenDbIds.add(canonicalId);
            const s = unknownClassifiedSongs[i];
            songRefs.push({ songId: canonicalId, rank: rankCounter++, videoId: s.videoId, title: s.title, artistName: s.artistName });
          }
        }

        if (knownDuplicates.length > 0) {
          this.logger.log(`Skipped ${knownDuplicates.length} known duplicates from song_duplicates cache`);
        }

        if (trulyUnknown.length > 0) {
          // Step B: code-based dedup
          const dedupInput = trulyUnknown.map(s => ({
            videoId: s.videoId,
            title: s.title,
            artistName: s.artistName,
            durationSeconds: results.find(r => r.videoId === s.videoId)?.durationSeconds,
            playable: results.find(r => r.videoId === s.videoId)?.playable,
          }));
          const { unique: dedupedUnknown, duplicateMap } = this.dedup.deduplicateByCode(dedupInput);

          for (const [removedId, keptId] of duplicateMap.entries()) {
            this.dedup.recordDistinct(removedId, keptId, 'code_dedup_kept_shorter').catch(() => {});
          }

          this.logger.log(
            `Code dedup: ${trulyUnknown.length} → ${dedupedUnknown.length} (removed ${duplicateMap.size} duplicates)`
          );

          // Step C: parallel Last.fm enrichment
          if (dedupedUnknown.length > 0) {
            this.logger.log(`Enriching ${dedupedUnknown.length} new songs with Last.fm (parallel)`);
            const metadataResults = await Promise.all(
              dedupedUnknown.map(song => this.lastfm.searchTrack(song.title, song.artistName).catch(() => null))
            );

            await Promise.all(
              dedupedUnknown.map(async (song, i) => {
                if (!song.videoId) return;
                // Per-song isolation: one bad result must not 500 the search.
                try {
                const original = results.find(r => r.videoId === song.videoId);
                const classifiedSong = unknownClassifiedSongs.find(s => s.videoId === song.videoId);
                const metadata = metadataResults[i];
                const allGenres = [...new Set([...(classifiedSong?.genres || []), ...(metadata?.tags || [])])].slice(0, 5);

                // Look up song metadata via music APIs (Apple Music, Deezer, MusicBrainz)
                const songMeta = await this.musicMetadata.getSongMetadata(original?.title || song.title).catch(() => null);

            const songData: any = {
              title: songMeta?.title || original?.title || song.title,
              videoTitle: original?.title || song.title,
              originalName: original?.title || song.title,
              artistName: songMeta?.artist || song.artistName,
              youtubeId: song.videoId,
              nameLower: (songMeta?.title || original?.title || song.title).toLowerCase(),
              coverImageUrl: songMeta?.imageUrl || metadata?.albumArt || original?.thumbnailUrl || '',
              durationSeconds: original?.durationSeconds || 0,
              genres: allGenres,
              listeners: metadata?.listeners || 0,
              tags: metadata?.rawTags || [],
              searchTokens: this.generateSearchTokens((songMeta?.title || original?.title || song.title) + ' ' + (songMeta?.artist || song.artistName || '')),
              releaseDate: songMeta?.releaseDate,
              createdAt: new Date(),
              updatedAt: new Date(),
            };

                // Only add optional fields if they exist
                if (metadata?.album) songData.album = metadata.album;
                if (metadata?.releaseDate) songData.releaseDate = metadata.releaseDate;
                if (metadata?.mbid) songData.mbid = metadata.mbid;

                // Reject undefined field values — Firestore throws INVALID_ARGUMENT
                for (const [k, v] of Object.entries(songData)) {
                  if (v === undefined) delete songData[k];
                }

                const docRef = await this.firestore.collection('songs').add(songData);
                if (!seenDbIds.has(docRef.id)) {
                  seenDbIds.add(docRef.id);
                  songRefs.push({ songId: docRef.id, rank: rankCounter++, videoId: song.videoId, title: songData.title, artistName: songMeta?.artist || song.artistName });

                  const dupeVideoIds = [...duplicateMap.entries()]
                    .filter(([, keptId]) => keptId === song.videoId)
                    .map(([removedId]) => removedId);
                  for (const dupeId of dupeVideoIds) {
                    this.dedup.recordDuplicate(dupeId, docRef.id, song.videoId).catch(() => {});
                  }
                }
                } catch (err) {
                  this.logger.warn(`Skipping bad search song "${song.title}" (${song.videoId}): ${err.message}`);
                }
              })
            );
          }
        }
      }
    } else {
      // All results are already known — add known songs directly to songRefs
      for (const result of results) {
        const known = knownSongsMap.get(result.videoId);
        if (known && !seenDbIds.has(known.id)) {
          seenDbIds.add(known.id);
          songRefs.push({ songId: known.id, rank: rankCounter++, videoId: result.videoId, title: known.title, artistName: known.artistName });
        }
      }
    }

    // Save to search cache
    const searchData = {
      query: dto.query,
      normalizedQuery,
      variations: [dto.query.toLowerCase()],
      songs: songRefs.map(s => ({
        youtubeId: s.videoId,
        rank: s.rank,
        songId: s.songId,
        title: s.title,
        artistName: s.artistName,
      })),
      mixes: classifiedMixes,
      videos: classifiedVideos,
      artists: classifiedArtists,
      playlists: playlistResults.map((p, i) => ({
        playlistId: p.playlistId,
        title: this.decodeHtmlEntities(p.title),
        channelTitle: this.decodeHtmlEntities(p.channelTitle),
        thumbnailUrl: p.thumbnailUrl || '',
        rank: i + 1,
      })),
      searchCount: 1,
      lastSearched: new Date(),
      lastUpdated: new Date(),
      createdAt: new Date(),
    };

    await this.firestore.doc(`youtube_searches/${normalizedQuery}`).set(searchData);

    // Update in-memory cache in background
    this.updateSearchesCache(dto.query, 1, new Date());

    const result = await this.enrichSearchResults(searchData);

    // Apply intent-based post-filtering on enriched songs
    if (intentFilter && result.songs.length > 0) {
      this.logger.log(`Applying intent filter: ${JSON.stringify(intentFilter)}`);
      result.songs = result.songs.filter((song: any) => {
        if (intentFilter.genre) {
          const songGenres = [...(song.genres || []), song.genre].filter(Boolean).map((g: string) => g.toLowerCase());
          if (!songGenres.some(g => g.includes(intentFilter.genre!.toLowerCase()))) return false;
        }
        if (intentFilter.tags?.length) {
          const songTags = (song.tags || []).map((t: string) => t.toLowerCase());
          if (!intentFilter.tags.some(tag => songTags.includes(tag.toLowerCase()))) return false;
        }
        return true;
      });
      result.songs = result.songs.map((s: any, i: number) => ({ ...s, rank: i + 1 }));
    }

    // Populate memory cache
    const memCacheKey = `yt_search:${normalizedQuery}`;
    await this.cache.set(memCacheKey, result, 300_000);
    return result;
  }

  private async findSimilarSearch(query: string): Promise<any> {
    const queryLower = query.toLowerCase();
    this.logger.log(`Searching for similar queries to: "${queryLower}"`);

    const snapshot = await this.firestore.collection('youtube_searches')
      .orderBy('createdAt', 'desc')
      .limit(100)
      .get();

    this.logger.log(`Found ${snapshot.size} cached searches to compare`);

    let bestMatch = null;
    let bestSimilarity = 0;

    for (const doc of snapshot.docs) {
      const data = doc.data();
      const variations = data.variations || [data.query?.toLowerCase()];

      for (const variation of variations) {
        if (!variation) continue;

        const similarity = this.calculateSimilarity(queryLower, variation);

        this.logger.debug(`Comparing "${queryLower}" vs "${variation}": ${Math.round(similarity * 100)}%`);

        if (similarity > bestSimilarity && similarity >= 0.85) {
          bestSimilarity = similarity;
          bestMatch = doc;
        }
      }
    }

    if (bestMatch) {
      this.logger.log(`✓ Found similar search: "${query}" matched "${bestMatch.data().query}" (${Math.round(bestSimilarity * 100)}% similar)`);
    } else {
      this.logger.log(`✗ No similar search found for "${query}"`);
    }

    return bestMatch;
  }

  normalizeSearchQuery(query: string): string {
    return query
      .toLowerCase()
      .trim()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '') // Remove accents
      .replace(/^(el|la|los|las|the)\s+/i, '') // Remove leading articles
      .replace(/\s+(el|la|los|las|the)\s+/gi, ' ') // Remove articles in middle
      .replace(/[^\w\s]/g, '')
      .replace(/\s+/g, '-');
  }

  private normalizeArtistName(artist: string): string {
    return artist
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/^(el|la|los|las|the)\s+/i, '')
      .replace(/\s+de\s+/gi, ' ')
      .replace(/[^\w\s]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private calculateSimilarity(str1: string, str2: string): number {
    const bigrams1 = this.getBigrams(str1);
    const bigrams2 = this.getBigrams(str2);

    const intersection = bigrams1.filter(b => bigrams2.includes(b)).length;
    return (2 * intersection) / (bigrams1.length + bigrams2.length);
  }

  private getBigrams(str: string): string[] {
    const bigrams = [];
    for (let i = 0; i < str.length - 1; i++) {
      bigrams.push(str.substring(i, i + 2));
    }
    return bigrams;
  }

  async getTrendingMusic(country: string = 'EC', limit: number = 50, force: boolean = false): Promise<SearchYouTubeResponseDto> {
    const maxLimit = 50;
    const memCacheKey = `trending_v2_${country}`;

    // Track this country for scheduled refresh
    await this.firestore.doc(`trending_countries/${country}`).set({
      lastRequested: new Date(),
      requestCount: admin.firestore.FieldValue.increment(1),
    }, { merge: true });

    // 1. In-memory cache (fastest — no network)
    if (!force) {
      const memCached = await this.cache.get<SearchYouTubeResponseDto>(memCacheKey);
      if (memCached) {
        this.logger.log(`Memory cache hit for trending ${country}`);
        return {
          songs: memCached.songs.slice(0, limit),
          mixes: memCached.mixes.slice(0, limit),
          videos: memCached.videos.slice(0, limit),
          artists: memCached.artists.slice(0, limit),
        };
      }
    }

    // 2. Firestore cache (survives restarts, shared across instances)
    const firestoreCacheRef = this.firestore.doc(`trending_cache_v2/${country}`);
    if (!force) {
      const firestoreCached = await firestoreCacheRef.get();
      if (firestoreCached.exists) {
        const data = firestoreCached.data();
        const lastUpdated = data.lastUpdated?.toDate();
        const isStale = !lastUpdated || (Date.now() - lastUpdated.getTime()) > 60 * 60 * 1000; // 1h

        if (!isStale) {
          this.logger.log(`Firestore cache hit for trending ${country}`);
          const result = data.result as SearchYouTubeResponseDto;
          await this.cache.set(memCacheKey, result, 3600000); // 1h in-memory
          return {
            songs: result.songs.slice(0, limit),
            mixes: result.mixes.slice(0, limit),
            videos: result.videos.slice(0, limit),
            artists: result.artists.slice(0, limit),
          };
        }

        // Stale — return old data immediately, refresh in background
        this.logger.log(`Stale Firestore cache for trending ${country} — returning stale, refreshing in background`);
        const staleResult = data.result as SearchYouTubeResponseDto;
        await this.cache.set(memCacheKey, staleResult, 3600000); // 1h in-memory
        this.refreshTrendingCache(country, maxLimit).catch(err =>
          this.logger.error(`Background trending refresh failed for ${country}: ${err.message}`)
        );
        return {
          songs: staleResult.songs.slice(0, limit),
          mixes: staleResult.mixes.slice(0, limit),
          videos: staleResult.videos.slice(0, limit),
          artists: staleResult.artists.slice(0, limit),
        };
      }
    }

    // 3. No cache or force refresh — fetch fresh
    this.logger.log(`Fetching fresh trending for ${country}${force ? ' (forced)' : ''}`);
    const result = await this.refreshTrendingCache(country, maxLimit);
    return {
      songs: result.songs.slice(0, limit),
      mixes: result.mixes.slice(0, limit),
      videos: result.videos.slice(0, limit),
      artists: result.artists.slice(0, limit),
    };
  }

  private async refreshTrendingCache(country: string, maxLimit: number): Promise<SearchYouTubeResponseDto> {
    this.logger.log(`Fetching trending music for ${country} from YouTube`);

    const trendingVideos = await this.youtube.getTrendingVideos(country, maxLimit);

    // Batch-check known songs and items in parallel
    const allVideoIds = trendingVideos.map(r => r.videoId).filter(Boolean);
    const idChunks = this.chunkArray(allVideoIds, 10);

    const [knownSongSnapshots, knownItemSnapshots] = await Promise.all([
      Promise.all(idChunks.map(chunk =>
        this.firestore.collection('songs').where('youtubeId', 'in', chunk).get()
      )),
      Promise.all(idChunks.map(chunk =>
        this.firestore.collection('youtube_items').where('videoId', 'in', chunk).get()
      )),
    ]);

    const knownSongsMap = new Map<string, any>();
    for (const snapshot of knownSongSnapshots) {
      for (const doc of snapshot.docs) {
        const data = doc.data();
        if (data.youtubeId) knownSongsMap.set(data.youtubeId, { id: doc.id, ...data });
      }
    }

    const knownItemsMap = new Map<string, any>();
    for (const snapshot of knownItemSnapshots) {
      for (const doc of snapshot.docs) {
        const data = doc.data();
        if (data.videoId) knownItemsMap.set(data.videoId, data);
      }
    }

    const unknownForGemini = trendingVideos.filter(
      r => !knownSongsMap.has(r.videoId) && !knownItemsMap.has(r.videoId)
    );

    this.logger.log(
      `Trending ${country}: ${trendingVideos.length} videos — ${knownSongsMap.size} known songs, ` +
      `${knownItemsMap.size} known items, ${unknownForGemini.length} need Gemini`
    );

    // Build result from known items
    let classifiedMixes: any[] = [];
    let classifiedVideos: any[] = [];
    let classifiedArtists: any[] = [];
    const songRefs: Array<any> = [];
    const seenDbIds = new Set<string>();
    let rankCounter = 1;
    let rankMix = 1, rankVideo = 1, rankArtist = 1;

    for (const video of trendingVideos) {
      const item = knownItemsMap.get(video.videoId);
      if (!item) continue;
      const entry = { title: item.title, videoId: video.videoId, thumbnailUrl: video.thumbnailUrl || item.thumbnailUrl || '' };
      if (item.type === 'mix') classifiedMixes.push({ ...entry, rank: rankMix++ });
      else if (item.type === 'video') classifiedVideos.push({ ...entry, rank: rankVideo++ });
      else if (item.type === 'artist') classifiedArtists.push({ name: item.title, rank: rankArtist++, artistId: null });
    }

    // Add known songs directly
    for (const video of trendingVideos) {
      const known = knownSongsMap.get(video.videoId);
      if (known && !seenDbIds.has(known.id)) {
        seenDbIds.add(known.id);
        songRefs.push({
          songId: known.id,
          rank: rankCounter++,
          videoId: video.videoId,
          title: known.title,
          artistName: known.artistName,
        });
      }
    }

    // Classify and enrich unknown videos via Gemini + Last.fm
    if (unknownForGemini.length > 0) {
      const prompt = `Classify YouTube trending music videos into: songs, mixes, videos, artists.
Rules:
- Songs: Single tracks. Clean title (remove: Official Video, Lyrics, Audio, VEVO). Extract artist. Assign 1-3 music genres.
- Mixes: Playlists, compilations, DJ sets
- Videos: Interviews, behind-scenes, live performances
- Artists: Artist channels

Return JSON only:
{
  "songs": [{"title":"Song","artistName":"Artist","videoId":"abc","genres":["genre1"]}],
  "mixes": [{"title":"Mix","videoId":"xyz"}],
  "videos": [{"title":"Video","videoId":"def"}],
  "artists": [{"name":"Artist"}]
}

Input: ${JSON.stringify(unknownForGemini.map(r => ({ videoId: r.videoId, title: r.title, channel: r.channelTitle, duration: r.durationSeconds })))}`;

      const text = await this.gemini.generate(prompt);
      const classified = JSON.parse(this.extractJson(text));

      // Merge non-song items
      const newMixes = (classified.mixes || []).map((m: any) => ({
        ...m, rank: rankMix++,
        thumbnailUrl: trendingVideos.find(r => r.videoId === m.videoId)?.thumbnailUrl || '',
      }));
      const newVideos = (classified.videos || []).map((v: any) => ({
        ...v, rank: rankVideo++,
        thumbnailUrl: trendingVideos.find(r => r.videoId === v.videoId)?.thumbnailUrl || '',
      }));
      const newArtists = (classified.artists || []).map((a: any) => ({
        ...a, rank: rankArtist++, artistId: null,
      }));

      classifiedMixes = [...classifiedMixes, ...newMixes];
      classifiedVideos = [...classifiedVideos, ...newVideos];
      classifiedArtists = [...classifiedArtists, ...newArtists];

      // Persist new non-song items
      const itemsToSave = [
        ...newMixes.map(m => ({ videoId: m.videoId, type: 'mix', title: m.title, thumbnailUrl: m.thumbnailUrl })),
        ...newVideos.map(v => ({ videoId: v.videoId, type: 'video', title: v.title, thumbnailUrl: v.thumbnailUrl })),
      ].filter(item => item.videoId);

      Promise.all(
        itemsToSave.map(item =>
          this.firestore.doc(`youtube_items/${item.videoId}`).set({ ...item, seenAt: new Date() })
        )
      ).catch(() => {});

      // Enrich new songs with Last.fm and save to songs collection
      const newSongs: any[] = classified.songs || [];
      if (newSongs.length > 0) {
        this.logger.log(`Enriching ${newSongs.length} trending songs with Last.fm (parallel)`);
        const metadataResults = await Promise.all(
          newSongs.map(song => this.lastfm.searchTrack(song.title, song.artistName))
        );

        await Promise.all(
          newSongs.map(async (song, i) => {
            if (!song.videoId) return;
            const original = trendingVideos.find(r => r.videoId === song.videoId);
            const metadata = metadataResults[i];
            const allGenres = [...new Set([...(song.genres || []), ...(metadata?.tags || [])])].slice(0, 5);

            // Look up song metadata via music APIs
            const songMeta = await this.musicMetadata.getSongMetadata(original?.title || song.title).catch(() => null);

            const songData: any = {
              title: songMeta?.title || original?.title || song.title,
              videoTitle: original?.title || song.title,
              originalName: original?.title || song.title,
              artistName: songMeta?.artist || song.artistName,
              youtubeId: song.videoId,
              nameLower: (songMeta?.title || original?.title || song.title).toLowerCase(),
              coverImageUrl: songMeta?.imageUrl || metadata?.albumArt || original?.thumbnailUrl || '',
              durationSeconds: original?.durationSeconds || 0,
              genres: allGenres,
              listeners: metadata?.listeners || 0,
              tags: metadata?.rawTags || [],
              searchTokens: this.generateSearchTokens((songMeta?.title || original?.title || song.title) + ' ' + (songMeta?.artist || song.artistName || '')),
              releaseDate: songMeta?.releaseDate,
              createdAt: new Date(),
              updatedAt: new Date(),
            };

            // Only add optional fields if they exist
            if (metadata?.album) songData.album = metadata.album;
            if (metadata?.releaseDate) songData.releaseDate = metadata.releaseDate;
            if (metadata?.mbid) songData.mbid = metadata.mbid;

            const docRef = await this.firestore.collection('songs').add(songData);
            if (!seenDbIds.has(docRef.id)) {
              seenDbIds.add(docRef.id);
              songRefs.push({ songId: docRef.id, rank: rankCounter++, videoId: song.videoId, title: songData.title, artistName: songMeta?.artist || song.artistName });
            }
          })
        );
      }
    }

    // Enrich songRefs with full song data for response
    const enrichedSongs = await Promise.all(
      songRefs.map(async s => {
        if (s.songId) {
          const doc = await this.firestore.doc(`songs/${s.songId}`).get();
          if (doc.exists) {
            const data = doc.data();
            const song: any = {
              id: doc.id,
              title: data.title,
              artistName: data.artistName,
              youtubeId: s.videoId,
              thumbnailUrl: data.coverImageUrl || '',
              duration: data.durationSeconds || 0,
              rank: s.rank,
              genres: data.genres || [],
              tags: data.tags || [],
              listeners: data.listeners || 0,
            };
            // Only add optional fields if they exist
            if (data.album) song.album = data.album;
            if (data.releaseDate) song.releaseDate = data.releaseDate;
            if (data.mbid) song.mbid = data.mbid;
            return song;
          }
        }
        return { ...s, genres: [], tags: [], listeners: 0 };
      })
    );

    const result: SearchYouTubeResponseDto = {
      songs: enrichedSongs,
      mixes: classifiedMixes,
      videos: classifiedVideos,
      artists: classifiedArtists,
    };

    // Persist to Firestore cache (survives restarts)
    await this.firestore.doc(`trending_cache_v2/${country}`).set({
      result,
      lastUpdated: new Date(),
    });

    // Populate in-memory cache
    await this.cache.set(`trending_v2_${country}`, result, 3600000); // 1h

    return result;
  }

  /**
   * YouTube "Up Next" suggestions for a video (InnerTube next endpoint),
   * classified by Gemini exactly like search results (songs vs mixes vs
   * videos vs artists), then enriched (Last.fm) and persisted (Firestore).
   */
  async getRelatedSongs(videoId: string, limit: number = 25): Promise<SearchSongDto[]> {
    const related = await this.youtube.getRelatedForVideo(videoId, 60);
    this.logger.log(`Related for ${videoId}: ${related.length} raw results`);

    // Many InnerTube entries lack the duration badge — batch-fetch those
    // via the Data API (1 quota unit per 50 ids).
    const missingDurations = related.filter(r => !r.durationSeconds).map(r => r.videoId);
    if (missingDurations.length > 0) {
      const durations = await this.youtube.getVideoDurations(missingDurations);
      for (const r of related) {
        if (!r.durationSeconds && durations[r.videoId]) {
          r.durationSeconds = durations[r.videoId];
        }
      }
      this.logger.log(`Filled durations for ${missingDurations.length} videos`);
    }

    // Duration sanity: real songs, not clips or mega-mixes
    const candidates = related.filter(r => {
      const d = r.durationSeconds || 0;
      return d >= 60 && d <= 20 * 60;
    });
    if (candidates.length === 0) return [];

    // Gemini classification — same quality bar as the search path: only
    // its 'songs' output makes the playlist, with clean titles and artists.
    // popular:false songs (covers, karaoke, obscure tracks) are excluded.
    let classified: { songs: any[]; mixes?: any[]; videos?: any[]; artists?: any[] };
    const prompt = `Classify these YouTube music results. EVERY song MUST have genres and a popularity assessment.

Rules:
- Songs: Single music tracks. Clean title (remove: Official Video, Lyrics, Audio, VEVO). Extract artist name. **Every song must have at least 2 genres** (e.g., pop, reggaeton, rock, latin, hip-hop, electronic, salsa, bachata, vallenato, merengue, trap, R&B, indie, k-pop, classical, jazz, blues, country, folk, metal, punk, soul, funk, disco, reggae, ska, gospel, house, techno, dubstep, dancehall, afrobeat, corridos, norteño, banda, cumbia, sertanejo, pagode, samba, bossa nova, tango, flamenco).
- popular: true if the song is well-known in its genre or region. Set false for: covers by unknown artists, karaoke/instrumental versions, deep cuts with low recognition, obscure regional acts with minimal following. When in doubt, prefer false.
- Mixes: Playlists, compilations, DJ sets, "Best of" collections, "Top Hits" collections, medleys, popurrís.
- Videos: Interviews, behind-the-scenes, live performances (not music videos).
- Artists: Artist channels or profiles.

Return JSON only — genres and popular are REQUIRED for every song:
{
  "songs": [{"title":"Clean Title","artistName":"Artist","videoId":"abc","genres":["genre1","genre2"],"popular":true}],
  "mixes": [{"title":"Mix Title","videoId":"xyz"}],
  "videos": [{"title":"Video Title","videoId":"def"}],
  "artists": [{"name":"Artist Name"}]
}

Input: ${JSON.stringify(candidates.map(c => ({ videoId: c.videoId, title: c.title, channel: c.channelTitle, duration: c.durationSeconds })))}`;

    try {
      const text = await this.gemini.generate(prompt);
      classified = JSON.parse(this.extractJson(text));
      const popularSongs = (classified.songs || []).filter(s => s.popular !== false);
      this.logger.log(
        `Related classification: ${candidates.length} candidates → ` +
        `${(classified.songs || []).length} songs (${popularSongs.length} popular), ` +
        `${(classified.mixes || []).length} mixes, ${(classified.videos || []).length} videos`
      );
      classified.songs = popularSongs;
    } catch (err) {
      this.logger.warn(`Gemini classification failed for related songs: ${err.message}`);
      return [];
    }

    const geminiSongs = (classified.songs || []).slice(0, limit * 2);
    if (geminiSongs.length === 0) return [];

    // Parallel Last.fm enrichment (per-item failures → null)
    const metadataResults = await Promise.all(
      geminiSongs.map(s => this.lastfm.searchTrack(s.title, s.artistName).catch(() => null))
    );

    const out: SearchSongDto[] = [];
    let rank = 1;

    for (const song of geminiSongs) {
      if (out.length >= limit) break;
      if (!song.videoId || song.videoId === videoId) continue; // never suggest the seed

      try {
        const original = candidates.find(c => c.videoId === song.videoId);
        const idx = geminiSongs.indexOf(song);
        const metadata = metadataResults[idx];
        const allGenres = [...new Set([...(song.genres || []), ...(metadata?.tags || [])])].slice(0, 5);

        // Existing song? Use its enriched doc.
        const existingSnapshot = await this.firestore.collection('songs')
          .where('youtubeId', '==', song.videoId)
          .limit(1)
          .get();

            if (!existingSnapshot.empty) {
          const doc = existingSnapshot.docs[0];
          out.push(this.mapToSongResponse(doc.id, doc.data(), rank++));
          continue;
        }

        const songMeta = await this.musicMetadata.getSongMetadata(original?.title || song.title).catch(() => null);

        const songData: any = {
          title: songMeta?.title || original?.title || song.title,
          videoTitle: original?.title || song.title,
          originalName: original?.title || song.title,
          artistName: songMeta?.artist || song.artistName,
          youtubeId: song.videoId,
          nameLower: (songMeta?.title || original?.title || song.title).toLowerCase(),
          coverImageUrl: songMeta?.imageUrl || metadata?.albumArt || original?.thumbnailUrl || '',
          durationSeconds: original?.durationSeconds || 0,
          genres: allGenres,
          listeners: metadata?.listeners || 0,
          tags: metadata?.rawTags || [],
          searchTokens: this.generateSearchTokens((songMeta?.title || original?.title || song.title) + ' ' + (songMeta?.artist || song.artistName || '')),
          releaseDate: songMeta?.releaseDate,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        if (metadata?.album) songData.album = metadata.album;
        if (metadata?.releaseDate) songData.releaseDate = metadata.releaseDate;
        if (metadata?.mbid) songData.mbid = metadata.mbid;
        for (const [k, v] of Object.entries(songData)) {
          if (v === undefined) delete songData[k];
        }

        const docRef = await this.firestore.collection('songs').add(songData);
        out.push(this.mapToSongResponse(docRef.id, songData, rank++));
      } catch (err) {
        // Per-song isolation — skip, never 500
        this.logger.warn(`Skipping bad related song "${song.title}" (${song.videoId}): ${err.message}`);
      }
    }

    this.logger.log(`Related for ${videoId}: ${out.length} enriched songs`);
    return this.deduplicateByTitleArtist(out);
  }

  async generatePlaylist(songId: string, limit: number = 30, search?: string, genreFirst: boolean = false): Promise<SearchSongDto[]> {    const normalizedSearch = search?.trim()
      ? search.toLowerCase().trim().replace(/\s+/g, '_')
      : null;
    const modeKey = genreFirst ? '_genre' : '';
    // v3: v2 caches from the unconditional genre-first deploy are poisoned —
    // the default (artist) mode was serving cached genre-diverse results.
    const cacheKey = normalizedSearch
      ? `playlists_generated/v3${modeKey}_${songId}_${normalizedSearch}`
      : `playlists_generated/v3${modeKey}_${songId}`;

    // Resolve seed song data: Firestore doc ID → youtubeId field → YouTube API title
    let seedSong: any = null;
    let seedKey: string;
    let resolvedDocId: string = songId;

    const directDoc = await this.firestore.doc(`songs/${songId}`).get();
    if (directDoc.exists) {
      seedSong = directDoc.data();
      resolvedDocId = songId;
    } else {
      // Try by youtubeId field (song exists in Firestore but keyed differently)
      const snap = await this.firestore.collection('songs')
        .where('youtubeId', '==', songId)
        .limit(1)
        .get();
      if (!snap.empty && snap.docs[0]) {
        seedSong = snap.docs[0].data();
        resolvedDocId = snap.docs[0].id;
      }
    }

    if (!seedSong) {
      // Not in Firestore — resolve title via YouTube Data API and fall back to search
      const titles = await this.youtube.getVideoTitles(songId).catch(() => ({} as Record<string, string>));
      const title = titles[songId] || songId;
      seedSong = { title, artistName: '', genres: [], genre: '' };
    }

    seedKey = `${(seedSong.title || '').toLowerCase().trim()}::${(seedSong.artistName || '').toLowerCase().trim()}`;

    const playlistDoc = await this.firestore.doc(cacheKey).get();

    if (playlistDoc.exists) {
      const data = playlistDoc.data();
      const lastUpdated = data.lastUpdated?.toDate();
      const isStale = !lastUpdated || (Date.now() - lastUpdated.getTime()) > 7 * 24 * 60 * 60 * 1000;

      if (!isStale) {
        this.logger.log(`Returning saved playlist for song ${songId}`);
        const songIds = data.songs.slice(0, limit).filter((id: string) => id !== songId);
        const songs = await Promise.all(
          songIds.map(async (id: string) => {
            const doc = await this.firestore.doc(`songs/${id}`).get();
            if (doc.exists) {
              return this.mapToSongResponse(doc.id, doc.data());
            }
            return null;
          })
        );
        return this.deduplicateByTitleArtist(songs.filter(s => s !== null)).filter(s =>
          `${(s.title || '').toLowerCase().trim()}::${(s.artistName || '').toLowerCase().trim()}` !== seedKey
        );
      }
    }

    this.logger.log(`Generating playlist based on: ${seedSong.title} by ${seedSong.artistName}`);

    const playlist: SearchSongDto[] = [];
    const seenIds = new Set<string>([songId]);

    // Build a richer search query using artist, genre, and title
    const genre = seedSong.genres?.[0] || seedSong.genre || '';
    const artist = seedSong.artistName || '';
    const title = seedSong.title || '';
    // Default (manual pick auto-playlist): artist-based — the "by artist
    // best songs" playlist that always worked.
    // genreFirst=true (post-playlist radio): genre-only search so the
    // follow-up spans the genre's artists.
    const searchQuery = genreFirst && genre
      ? `${genre} best songs`
      : (artist
        ? (genre ? `${artist} ${genre} music` : `${artist} best songs`)
        : `${title} similar songs`);
    const relatedVideos = await this.youtube.searchVideos(searchQuery, limit * 2);
    
    // Clean and classify with Gemini
    const searchContext = normalizedSearch
      ? `The user searched for: "${search!.trim()}". Prioritize songs that match this mood, vibe, and intent.\n\n`
      : '';
    const prompt = `${searchContext}Classify YouTube results into: songs, mixes, videos, artists.
Rules:
- Songs: Single tracks. Clean title (remove: Official Video, Lyrics, Audio, VEVO). Extract artist. Assign 1-3 music genres.
- popular: true if the song is well-known in its genre or region. Set false for: covers by unknown artists, karaoke/instrumental versions, deep cuts with low recognition, obscure regional acts with minimal following. When in doubt, prefer false.
- Mixes: Playlists, compilations, DJ sets
- Videos: Interviews, behind-scenes, live performances
- Remove duplicates

Return JSON:
{
  "songs": [{"title":"Song","artistName":"Artist","videoId":"abc","genres":["genre1"],"popular":true}],
  "mixes": [{"title":"Mix","videoId":"xyz"}],
  "videos": [{"title":"Video","videoId":"def"}],
  "artists": [{"name":"Artist"}]
}

Input: ${JSON.stringify(relatedVideos.map(r => ({ videoId: r.videoId, title: r.title, channel: r.channelTitle, duration: r.durationSeconds })))}`;

    let classified: { songs: any[] };
    try {
      const text = await this.gemini.generate(prompt);
      classified = JSON.parse(this.extractJson(text));
      const before = (classified.songs || []).length;
      classified.songs = (classified.songs || []).filter(s => s.popular !== false);
      this.logger.log(`Playlist classification: ${before} songs → ${classified.songs.length} popular`);
    } catch (err) {
      this.logger.warn(`Gemini classification failed for playlist, using heuristic fallback: ${err.message}`);
      classified = { songs: relatedVideos.filter(r => !this.isMixOrVideo(r.title, r.durationSeconds)).map(r => ({
        title: r.title,
        artistName: r.channelTitle,
        videoId: r.videoId,
        genres: [],
      })) };
    }

    // Deduplicate classified songs — prefer playable, then shorter duration
    const dedupInput = (classified.songs || [])
      .filter(s => s.videoId)
      .map(s => {
        const original = relatedVideos.find(r => r.videoId === s.videoId);
        return {
          videoId: s.videoId,
          title: s.title,
          artistName: s.artistName,
          durationSeconds: original?.durationSeconds,
          playable: original?.playable,
        };
      });
    const deduped = this.dedup.deduplicateByCode(dedupInput);
    const dedupedSongs = deduped.unique;

    // Process songs
    for (const song of dedupedSongs) {
      if (playlist.length >= limit) break;

      const original = relatedVideos.find(r => r.videoId === song.videoId);
      
      // Check if song exists
      const existingSnapshot = await this.firestore.collection('songs')
        .where('youtubeId', '==', song.videoId)
        .limit(1)
        .get();

      if (!existingSnapshot.empty && !seenIds.has(existingSnapshot.docs[0].id)) {
        const doc = existingSnapshot.docs[0];
        seenIds.add(doc.id);
        playlist.push(this.mapToSongResponse(doc.id, doc.data(), playlist.length + 1));
      } else if (existingSnapshot.empty) {
        // Create new song — isolated per song: garbage data (stylized-Unicode
        // mixes, bad metadata) must skip this song, not 500 the whole request.
        try {
          const classifiedSong = (classified.songs || []).find(s => s.videoId === song.videoId);
          const metadata = await this.lastfm.searchTrack(song.title, song.artistName);
          const geminiGenres = classifiedSong?.genres || [];
          const lastfmGenres = metadata?.tags || [];
          const allGenres = [...new Set([...geminiGenres, ...lastfmGenres])].slice(0, 5);

          const songMeta = await this.musicMetadata.getSongMetadata(original?.title || song.title).catch(() => null);

          const songData: any = {
            title: songMeta?.title || song.title,
            videoTitle: original?.title || song.title,
            originalName: original?.title || song.title,
            artistName: songMeta?.artist || song.artistName,
            youtubeId: song.videoId,
            nameLower: (songMeta?.title || original?.title || song.title).toLowerCase(),
            coverImageUrl: songMeta?.imageUrl || metadata?.albumArt || original?.thumbnailUrl || '',
            durationSeconds: Math.floor(Number(original?.durationSeconds) || 0),
            genres: allGenres,
            listeners: metadata?.listeners || 0,
            tags: metadata?.rawTags || [],
            searchTokens: this.generateSearchTokens((songMeta?.title || original?.title || song.title) + ' ' + (songMeta?.artist || song.artistName || '')),
            releaseDate: songMeta?.releaseDate,
            createdAt: new Date(),
            updatedAt: new Date(),
          };

          // Only add optional fields if they exist
          if (metadata?.album) songData.album = metadata.album;
          if (metadata?.releaseDate) songData.releaseDate = metadata.releaseDate;
          if (metadata?.mbid) songData.mbid = metadata.mbid;

          // Reject undefined field values — Firestore throws INVALID_ARGUMENT
          for (const [k, v] of Object.entries(songData)) {
            if (v === undefined) delete songData[k];
          }

          const docRef = await this.firestore.collection('songs').add(songData);
          seenIds.add(docRef.id);
          playlist.push(this.mapToSongResponse(docRef.id, songData, playlist.length + 1));
        } catch (err) {
          this.logger.warn(`Skipping bad song "${song.title}" (${song.videoId}): ${err.message}`);
        }
      }
    }

    const dedupedPlaylist = this.deduplicateByTitleArtist(playlist).filter(s =>
      s.id !== songId && `${(s.title || '').toLowerCase().trim()}::${(s.artistName || '').toLowerCase().trim()}` !== seedKey
    );
    this.logger.log(`Generated playlist with ${dedupedPlaylist.length} songs from YouTube related videos`);

    await this.firestore.doc(cacheKey).set({
      songs: dedupedPlaylist.map(s => s.id).filter(Boolean),
      generatedAt: playlistDoc.exists ? playlistDoc.data().generatedAt : new Date(),
      lastUpdated: new Date(),
    });

    return dedupedPlaylist;
  }

  /**
   * Returns a filtered, ordered continuation batch for the player's Up Next
   * queue. Related videos are the primary source; the generated playlist is a
   * fallback when the related results cannot fill the requested batch.
   */
  async getNextSongs(videoId: string, options: NextSongsDto = {}): Promise<NextSongsResult> {
    const limit = Math.min(30, Math.max(1, options.limit ?? 15));
    const minDurationSeconds = Math.max(0, options.minDurationSeconds ?? 60);
    const maxDurationSeconds = Math.max(
      minDurationSeconds,
      options.maxDurationSeconds ?? 10 * 60,
    );
    const maxPerArtist = Math.max(1, options.maxPerArtist ?? 2);
    const excludeIds = new Set<string>([videoId, ...(options.excludeIds ?? [])]);
    const candidateWindow = Math.max(limit * 3, 30);
    const seed: NextMixSeed = {
      title: (options.seedTitle ?? '').trim(),
      artist: (options.seedArtist ?? '').trim(),
      genres: options.seedGenres ?? [],
      releaseYear: options.seedReleaseYear,
    };
    const hasSeedMetadata = Boolean(seed.artist || seed.genres.length > 0);

    const seenIds = new Set<string>();
    const seenKeys = new Set<string>();
    const artistCounts = new Map<string, number>();
    const songs: SearchSongDto[] = [];
    let usedRelated = false;
    let usedGenerated = false;
    let lastArtist = '';

    const addCandidates = (candidates: SearchSongDto[]): number => {
      let pool = candidates;
      if (hasSeedMetadata) {
        pool = pool
          .filter(candidate =>
            !isBlockedNextMixTitle(candidate.title, seed.title) &&
            isRelevantNextMixCandidate(seed, candidate),
          )
          .map((candidate, order) => ({
            candidate,
            order,
            score: nextMixScore(seed, candidate),
          }))
          .sort((a, b) => b.score - a.score || a.order - b.order)
          .map(entry => entry.candidate);
      }

      let added = 0;
      for (let index = 0; index < pool.length; index++) {
        const candidate = pool[index];
        if (songs.length >= limit) break;
        const candidateId = candidate.youtubeId || candidate.id || '';
        if (!candidateId || excludeIds.has(candidateId) || seenIds.has(candidateId)) continue;

        const title = (candidate.title || '').trim();
        const artist = (candidate.artistName || '').trim();
        const dedupeKey = title && artist
          ? `${title.toLowerCase()}::${artist.toLowerCase()}`
          : `orig::${(candidate.originalName || candidateId).toLowerCase()}`;
        if (seenKeys.has(dedupeKey)) continue;

        if (candidate.duration < minDurationSeconds || candidate.duration > maxDurationSeconds) {
          continue;
        }

        const artistKey = artist.toLowerCase();
        const artistCount = artistCounts.get(artistKey) ?? 0;
        if (artistKey && artistCount >= maxPerArtist) continue;
        if (hasSeedMetadata && artistKey && artistKey === lastArtist) {
          const hasDifferentArtistLater = pool.slice(index + 1).some(nextCandidate => {
            const nextArtist = normalizeMixArtist(nextCandidate.artistName);
            const nextId = nextCandidate.youtubeId || nextCandidate.id || '';
            return Boolean(nextId) &&
              !excludeIds.has(nextId) &&
              !seenIds.has(nextId) &&
              nextArtist !== normalizeMixArtist(artist);
          });
          if (hasDifferentArtistLater) continue;
        }

        seenIds.add(candidateId);
        seenKeys.add(dedupeKey);
        if (artistKey) artistCounts.set(artistKey, artistCount + 1);
        songs.push(candidate);
        lastArtist = artistKey;
        added++;
      }
      return added;
    };

    let related: SearchSongDto[] = [];
    try {
      related = await this.getRelatedSongs(videoId, candidateWindow);
    } catch (err) {
      this.logger.warn(`Next songs related lookup failed for ${videoId}: ${err?.message ?? err}`);
    }
    if (addCandidates(related) > 0) usedRelated = true;

    if (songs.length < limit) {
      try {
        const generated = await this.generatePlaylist(
          videoId,
          candidateWindow,
          undefined,
          true,
        );
        if (addCandidates(generated) > 0) usedGenerated = true;
      } catch (err) {
        this.logger.warn(`Next songs playlist fallback failed for ${videoId}: ${err?.message ?? err}`);
        if (songs.length === 0) throw err;
      }
    }

    const source = usedRelated && usedGenerated
      ? 'mixed'
      : usedRelated
        ? 'related'
        : usedGenerated
          ? 'generated'
          : 'none';

    this.logger.log(`Next songs for ${videoId}: ${songs.length} (${source})`);
    return { source, songs };
  }

  async refreshMetadata(songId: string): Promise<{ success: boolean; message: string }> {
    const doc = await this.firestore.doc(`songs/${songId}`).get();
    if (!doc.exists) {
      throw new NotFoundException('Song not found');
    }

    const song = doc.data();
    const metadata = await this.lastfm.searchTrack(song.title, song.artistName);

    if (!metadata) {
      return { success: false, message: 'No metadata found on Last.fm' };
    }

    const genres = metadata.tags || [];

    await this.firestore.doc(`songs/${songId}`).update({
      genres,
      tags: metadata.tags || [],
      album: metadata.album || null,
      listeners: metadata.listeners || 0,
      mbid: metadata.mbid || null,
      coverImageUrl: metadata.albumArt || song.coverImageUrl,
      updatedAt: new Date(),
    });

    this.logger.log(`Refreshed metadata for song ${songId}: genres=${genres.length}, tags=${metadata.tags?.length || 0}`);
    return { success: true, message: `Updated with ${genres.length} genres, ${metadata.tags?.length || 0} tags` };
  }

  async backfillVideoTitles(): Promise<{ processed: number; skipped: number; failed: number }> {
    this.logger.log('Starting videoTitle backfill for songs missing the field');

    let processed = 0;
    let skipped = 0;
    let failed = 0;
    let lastDoc: any = null;
    const batchSize = 50;

    // Process in batches to avoid memory issues
    while (true) {
      let query = this.firestore
        .collection('songs')
        .orderBy('createdAt')
        .limit(batchSize);

      if (lastDoc) {
        query = query.startAfter(lastDoc);
      }

      const snapshot = await query.get();
      if (snapshot.empty) break;

      lastDoc = snapshot.docs[snapshot.docs.length - 1];

      // Filter to only songs missing videoTitle
      const needsUpdate = snapshot.docs.filter(doc => {
        const data = doc.data();
        return !data.videoTitle && data.youtubeId;
      });

      if (needsUpdate.length === 0) {
        skipped += snapshot.docs.length;
        if (snapshot.docs.length < batchSize) break;
        continue;
      }

      // Batch-fetch YouTube titles for all songs in this batch
      const videoIds = needsUpdate.map(doc => doc.data().youtubeId).join(',');
      try {
        const response = await this.youtube.getVideoTitles(videoIds);

        await Promise.all(
          needsUpdate.map(async doc => {
            const data = doc.data();
            const videoTitle = response[data.youtubeId];
            if (videoTitle) {
              await this.firestore.doc(`songs/${doc.id}`).update({ videoTitle });
              processed++;
            } else {
              // No YouTube data — use existing title as fallback
              await this.firestore.doc(`songs/${doc.id}`).update({ videoTitle: data.title });
              processed++;
            }
          })
        );
      } catch (error) {
        this.logger.error(`Batch failed: ${(error as Error).message}`);
        failed += needsUpdate.length;
      }

      skipped += snapshot.docs.length - needsUpdate.length;

      if (snapshot.docs.length < batchSize) break;
    }

    this.logger.log(`videoTitle backfill complete — processed: ${processed}, skipped: ${skipped}, failed: ${failed}`);
    return { processed, skipped, failed };
  }

  private mapToSongResponse(id: string, data: any, rank: number = 0): SearchSongDto {
    return {
      id,
      title: data.title,
      artistName: data.artistName,
      originalName: data.originalName || data.videoTitle || data.title,
      youtubeId: data.youtubeId,
      thumbnailUrl: data.coverImageUrl,
      duration: data.durationSeconds,
      rank,
      artistId: data.artistId,
      albumId: data.albumId,
      genres: data.genres || [],
      tags: data.tags || [],
      album: data.album,
      releaseDate: data.releaseDate,
      listeners: data.listeners,
      mbid: data.mbid,
      ...this.resolveStreamUrl(data),
    };
  }

  private isMixOrVideo(title: string, durationSeconds: number = 0): boolean {
    // NFKD normalization maps Mathematical Alphanumeric Unicode (𝙥𝙡𝙖𝙮𝙡𝙞𝙨𝙩)
    // to plain ASCII — stylized titles were slipping past the regex as "songs".
    const t = title
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
    const mixKeywords = /\b(mix\w*|remix|playlist|compilation|megamix|nonstop|non-stop|mashup|medley|popurr[ií]?|exitos|en vivo|en directo|vol\.|best of|greatest hits|top \d|hits|album completo)\b/;
    const videoKeywords = /\b(interview|behind the scenes|making of|live|concert|tour|reaction|review|acoustic|unplugged|documentary|trailer)\b/;
    // Medley heuristic: a "title" made of 3+ comma-separated song names
    const isMedley = title.split(',').length >= 3;
    return mixKeywords.test(t) || videoKeywords.test(t) || isMedley || durationSeconds > 20 * 60;
  }

  private resolveStreamUrl(data: SongDocument): { streamUrl: string | null; streamUrlExpiresAt: string | null } {
    if (!data.streamUrl || !data.streamUrlExpiresAt) return { streamUrl: null, streamUrlExpiresAt: null };
    const expiresAt = data.streamUrlExpiresAt.toDate();
    if (expiresAt <= new Date()) return { streamUrl: null, streamUrlExpiresAt: null };
    // Reject localhost/private URLs mistakenly stored from youtube_explode_dart's local proxy
    if (this.isLocalUrl(data.streamUrl)) return { streamUrl: null, streamUrlExpiresAt: null };
    return { streamUrl: data.streamUrl, streamUrlExpiresAt: expiresAt.toISOString() };
  }

  async saveStreamUrl(id: string, streamUrl: string, expiresAt: Date): Promise<void> {
    if (this.isLocalUrl(streamUrl)) {
      console.warn(`[SongsService] Rejected localhost streamUrl for song ${id}: ${streamUrl.substring(0, 60)}`);
      return;
    }
    const doc = await this.firestore.doc(`songs/${id}`).get();
    if (!doc.exists) throw new NotFoundException('Song not found');

    await this.firestore.doc(`songs/${id}`).update({ streamUrl, streamUrlExpiresAt: expiresAt });
    await this.cache.del(CacheKeys.song(id));
  }

  async saveMixStreamUrl(youtubeId: string, streamUrl: string, expiresAt: Date): Promise<void> {
    if (this.isLocalUrl(streamUrl)) {
      console.warn(`[SongsService] Rejected localhost streamUrl for mix ${youtubeId}: ${streamUrl.substring(0, 60)}`);
      return;
    }
    await this.firestore.doc(`mixes/${youtubeId}`).set({ streamUrl, streamUrlExpiresAt: expiresAt }, { merge: true });
  }

  private isLocalUrl(url: string): boolean {
    try {
      const host = new URL(url).hostname;
      return host === '127.0.0.1' || host === 'localhost' || host.startsWith('192.168.') || host.startsWith('10.');
    } catch (_) {
      return true; // reject unparseable URLs
    }
  }

  // In-memory cache for YouTube cookies loaded from Firestore
  private _ytCookies: string | null = null;
  private _ytCookiesLoadedAt: Date | null = null;

  private async loadYtCookies(): Promise<string | null> {
    // Refresh cache every 12 hours
    const now = new Date();
    if (this._ytCookies && this._ytCookiesLoadedAt &&
        (now.getTime() - this._ytCookiesLoadedAt.getTime()) < 12 * 60 * 60 * 1000) {
      return this._ytCookies;
    }
    try {
      const doc = await this.firestore.doc('config/yt_cookies').get();
      if (doc.exists) {
        this._ytCookies = doc.data().cookies as string;
        this._ytCookiesLoadedAt = now;
        this.logger.log('[streamAudio] Loaded YouTube cookies from Firestore');
        return this._ytCookies;
      }
    } catch (e) {
      this.logger.warn(`[streamAudio] Failed to load yt cookies: ${(e as Error).message}`);
    }
    return null;
  }

  async streamAudio(videoId: string, range: string, res: any): Promise<void> {
    const ytCookies = await this.loadYtCookies();
    this.logger.log(`[streamAudio] Starting for ${videoId} hasCookies=${!!ytCookies}`);

    // Use Python helper (scripts/fetch_stream.py) which mirrors
    // youtube-audio-player/backend/app/main.py:
    //   - yt-dlp android client → no PO-token gating
    //   - urllib.urlopen → carries exact headers/cookies (plain https.get 403s)
    const { spawn } = await import('child_process');
    const scriptPath = '/app/scripts/fetch_stream.py';
    const args = [scriptPath, videoId, range || '', ytCookies || ''];

    const proc = spawn('python3', args, { stdio: ['ignore', 'pipe', 'pipe'] });

    let headerLine = '';
    let headerParsed = false;
    let buffer = Buffer.alloc(0);

    proc.stdout.on('data', (chunk: Buffer) => {
      if (headerParsed) {
        res.write(chunk);
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      const newlineIdx = buffer.indexOf('\n');
      if (newlineIdx === -1) return;

      headerLine = buffer.slice(0, newlineIdx).toString();
      const rest = buffer.slice(newlineIdx + 1);
      headerParsed = true;

      let info: any;
      try { info = JSON.parse(headerLine); } catch (_) { info = {}; }

      if (info.error) {
        this.logger.error(`[streamAudio] fetch_stream.py: ${info.error}`);
        if (!res.headersSent) res.status(500).json({ message: info.error, needsCookies: !ytCookies });
        proc.kill();
        return;
      }

      this.logger.log(`[streamAudio] streaming ${videoId} status=${info.status}`);
      const headers: Record<string, string> = {
        'Content-Type': info.content_type || 'audio/mp4',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache',
      };
      if (info.content_length) headers['Content-Length'] = info.content_length;
      if (info.content_range) headers['Content-Range'] = info.content_range;

      if (!res.headersSent) res.writeHead(info.status || 200, headers);
      if (rest.length > 0) res.write(rest);
    });

    proc.stderr.on('data', (data: Buffer) => {
      this.logger.warn(`[streamAudio] py stderr: ${data.toString().substring(0, 200)}`);
    });

    proc.on('close', (code) => {
      if (!res.headersSent) res.status(502).json({ message: 'fetch_stream.py exited: ' + code });
      else res.end();
    });

    res.on('close', () => { try { proc.kill(); } catch (_) {} });
  }

  private async enrichSearchResults(data: any): Promise<SearchYouTubeResponseDto> {
    const songs = await Promise.all(
      (data.songs || []).map(async (s) => {
        if (s.songId) {
          const doc = await this.firestore.doc(`songs/${s.songId}`).get();
          if (doc.exists) {
            const songData = doc.data();
            return {
              id: doc.id,
              title: songData.title,
              artistName: songData.artistName,
              originalName: songData.originalName || songData.videoTitle || songData.title,
              youtubeId: songData.youtubeId,
              thumbnailUrl: songData.coverImageUrl || s.thumbnailUrl,
              duration: songData.durationSeconds,
              rank: s.rank,
              artistId: songData.artistId,
              albumId: songData.albumId,
              genres: songData.genres || [],
              tags: songData.tags || [],
              album: songData.album,
              releaseDate: songData.releaseDate,
              listeners: songData.listeners,
              mbid: songData.mbid,
              ...this.resolveStreamUrl(songData as SongDocument),
            };
          }
        }
        return s;
      })
    );

    const artists = await Promise.all(
      (data.artists || []).map(async (a) => {
        if (a.artistId) {
          const doc = await this.firestore.doc(`artists/${a.artistId}`).get();
          if (doc.exists) {
            const artistData = doc.data();
            return {
              id: doc.id,
              name: artistData.name,
              imageUrl: artistData.imageUrl,
              followerCount: artistData.followerCount,
              rank: a.rank,
            };
          }
        }
        return a;
      })
    );

    const mixYoutubeIds: string[] = (data.mixes || []).map((m) => m.youtubeId).filter(Boolean);
    const mixDocs = await Promise.all(mixYoutubeIds.map((id) => this.firestore.doc(`mixes/${id}`).get()));
    const mixStreamUrls: Record<string, { streamUrl: string | null; streamUrlExpiresAt: string | null }> = {};
    for (const doc of mixDocs) {
      if (doc.exists) {
        const d = doc.data()!;
        const expiresAt: Date = d.streamUrlExpiresAt?.toDate?.();
        mixStreamUrls[doc.id] = expiresAt && expiresAt > new Date()
          ? { streamUrl: d.streamUrl, streamUrlExpiresAt: expiresAt.toISOString() }
          : { streamUrl: null, streamUrlExpiresAt: null };
      }
    }

    return {
      songs: this.deduplicateByTitleArtist(songs),
      mixes: (data.mixes || []).map((m) => ({
        ...m,
        genres: m.genres || [],
        ...(mixStreamUrls[m.youtubeId] ?? { streamUrl: null, streamUrlExpiresAt: null }),
      })),
      videos: data.videos || [],
      artists,
      playlists: data.playlists || [],
    };
  }

  private deduplicateByTitleArtist(songs: any[]): any[] {
    const seen = new Set<string>();
    return songs.filter(s => {
      const title = (s.title || '').trim();
      const artist = (s.artistName || '').trim();
      // New songs have empty title/artist — dedupe by originalName or youtubeId instead.
      const key = title && artist
        ? `${title.toLowerCase()}::${artist.toLowerCase()}`
        : `orig::${(s.originalName || s.youtubeId || '').toLowerCase()}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /**
   * Returns the spawn args needed to run fetch_stream.py for the given video.
   * The controller handles spawning and streaming the response.
   */
  getAudioStreamArgs(videoId: string, range: string): string[] {
    const scriptPath = require('path').join(process.cwd(), 'scripts', 'fetch_stream.py');
    return [scriptPath, videoId, range || ''];
  }
}
