import { Test } from '@nestjs/testing';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { NotFoundException } from '@nestjs/common';
import { SongsService } from './songs.service';
import { FirestoreService } from '../firestore/firestore.service';
import { GeminiService } from '../sync/gemini.service';
import { YouTubeService } from '../sync/youtube.service';
import { LastFmService } from '../sync/lastfm.service';
import { SongDeduplicationService } from './song-deduplication.service';
import { MusicMetadataService } from './music-metadata.service';
import {
  createMockFirestore,
  createMockCache,
  makeSongDoc,
} from '../../test/shared/mock-factories';

describe('SongsService', () => {
  let service: SongsService;
  let mockFirestore: ReturnType<typeof createMockFirestore>;
  let mockCache: ReturnType<typeof createMockCache>;

  beforeEach(async () => {
    mockFirestore = createMockFirestore();
    mockCache = createMockCache();

    const module = await Test.createTestingModule({
      providers: [
        SongsService,
        { provide: FirestoreService, useValue: mockFirestore },
        { provide: GeminiService, useValue: { cleanTitle: jest.fn() } },
        { provide: YouTubeService, useValue: { searchVideos: jest.fn(), getVideoTitles: jest.fn().mockResolvedValue({}) } },
        { provide: LastFmService, useValue: { searchTrack: jest.fn(), getSimilarTracks: jest.fn() } },
        { provide: SongDeduplicationService, useValue: {
          getCanonicalSongId: jest.fn().mockResolvedValue(null),
          deduplicateByCode: jest.fn().mockReturnValue({ unique: [], duplicateMap: new Map() }),
          recordDuplicate: jest.fn().mockResolvedValue(undefined),
          recordDistinct: jest.fn().mockResolvedValue(undefined),
        }},
        { provide: MusicMetadataService, useValue: { getSongMetadata: jest.fn().mockResolvedValue(null) }},
        { provide: CACHE_MANAGER, useValue: mockCache },
      ],
    }).compile();

    service = module.get(SongsService);
  });

  describe('findById', () => {
    it('cache hit: returns cached DTO without calling Firestore', async () => {
      const cached = { id: 'song-1', title: 'Cached Song' } as any;
      mockCache.get.mockResolvedValue(cached);

      const result = await service.findById('song-1');

      expect(result).toBe(cached);
      expect(mockFirestore._docRef.get).not.toHaveBeenCalled();
    });

    it('cache miss + doc exists: maps DTO correctly and sets cache with TTL 300_000', async () => {
      mockCache.get.mockResolvedValue(null);
      const doc = makeSongDoc();
      mockFirestore._docRef.get.mockResolvedValue(doc);

      const result = await service.findById('song-1');

      expect(result).toMatchObject({
        id: 'song-1',
        title: 'Test Song',
        artistId: 'artist-1',
        albumId: null,
        duration: 180,
        thumbnailUrl: null,
        youtubeId: 'yt-abc',
      });
      expect(mockCache.set).toHaveBeenCalledWith(
        expect.any(String),
        result,
        300_000,
      );
    });

    it('doc not found: throws NotFoundException with "Song not found"', async () => {
      mockCache.get.mockResolvedValue(null);
      mockFirestore._docRef.get.mockResolvedValue({ exists: false });

      await expect(service.findById('missing')).rejects.toThrow(
        new NotFoundException('Song not found'),
      );
    });
  });

  describe('findAll', () => {
    it('valid pagination: calls orderBy and limit, returns SongResponseDto[]', async () => {
      const docs = [makeSongDoc(), makeSongDoc({ title: 'Song 2' })];
      mockFirestore._collectionRef.get.mockResolvedValue({ docs, empty: false, size: 2 });

      const result = await service.findAll({ page: 1, pageSize: 2 });

      expect(mockFirestore._collectionRef.orderBy).toHaveBeenCalledWith('createdAt');
      expect(mockFirestore._collectionRef.limit).toHaveBeenCalledWith(2);
      expect(result).toHaveLength(2);
      expect(result[0]).toMatchObject({ id: 'song-1', title: 'Test Song' });
    });

    it('page=2, pageSize=2: returns docs at index 2 and 3', async () => {
      const docs = [
        makeSongDoc({ title: 'Song 1' }),
        makeSongDoc({ title: 'Song 2' }),
        makeSongDoc({ title: 'Song 3' }),
        makeSongDoc({ title: 'Song 4' }),
      ];
      mockFirestore._collectionRef.get.mockResolvedValue({ docs, empty: false, size: 4 });

      const result = await service.findAll({ page: 2, pageSize: 2 });

      expect(mockFirestore._collectionRef.limit).toHaveBeenCalledWith(4);
      expect(result).toHaveLength(2);
      expect(result[0].title).toBe('Song 3');
      expect(result[1].title).toBe('Song 4');
    });
  });
});

describe('SongsService.getNextSongs', () => {
  let service: SongsService;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        SongsService,
        { provide: FirestoreService, useValue: createMockFirestore() },
        { provide: GeminiService, useValue: { cleanTitle: jest.fn(), generate: jest.fn() } },
        { provide: YouTubeService, useValue: { searchVideos: jest.fn(), getVideoTitles: jest.fn().mockResolvedValue({}) } },
        { provide: LastFmService, useValue: { searchTrack: jest.fn(), getSimilarTracks: jest.fn() } },
        { provide: SongDeduplicationService, useValue: {
          getCanonicalSongId: jest.fn().mockResolvedValue(null),
          deduplicateByCode: jest.fn().mockReturnValue({ unique: [], duplicateMap: new Map() }),
          recordDuplicate: jest.fn().mockResolvedValue(undefined),
          recordDistinct: jest.fn().mockResolvedValue(undefined),
        }},
        { provide: MusicMetadataService, useValue: { getSongMetadata: jest.fn().mockResolvedValue(null) } },
        { provide: CACHE_MANAGER, useValue: createMockCache() },
      ],
    }).compile();

    service = module.get(SongsService);
  });

  const candidate = (id: string, title: string, artistName: string, duration = 180) => ({
    id: `doc-${id}`,
    youtubeId: id,
    title,
    artistName,
    thumbnailUrl: '',
    duration,
    rank: 0,
    genres: [],
    tags: [],
  });

  it('excludes, deduplicates, filters duration, caps artists, and stops at limit', async () => {
    const related = [
      candidate('seed', 'Seed', 'Artist'),
      candidate('excluded', 'Excluded', 'Artist'),
      candidate('a1', 'One', 'A'),
      candidate('a2', 'One', 'A'),
      candidate('short', 'Short', 'C', 30),
      candidate('long', 'Long', 'D', 1000),
      candidate('b1', 'B1', 'B'),
      candidate('b2', 'B2', 'B'),
      candidate('b3', 'B3', 'B'),
      candidate('c1', 'C1', 'C'),
      candidate('e1', 'E1', 'E'),
    ];
    jest.spyOn(service, 'getRelatedSongs').mockResolvedValue(related as any);
    const generate = jest.spyOn(service, 'generatePlaylist').mockResolvedValue([] as any);

    const result = await service.getNextSongs('seed', {
      excludeIds: ['excluded'],
      limit: 4,
      minDurationSeconds: 60,
      maxDurationSeconds: 900,
      maxPerArtist: 2,
    });

    expect(result.source).toBe('related');
    expect(result.songs.map(s => s.youtubeId)).toEqual(['a1', 'b1', 'b2', 'c1']);
    expect(generate).not.toHaveBeenCalled();
  });

  it('fills the remainder from generatePlaylist and reports mixed', async () => {
    jest.spyOn(service, 'getRelatedSongs').mockResolvedValue([
      candidate('r1', 'Related One', 'A'),
    ] as any);
    const generate = jest.spyOn(service, 'generatePlaylist').mockResolvedValue([
      candidate('r1-dup', 'Related One', 'A'),
      candidate('g1', 'Generated One', 'B'),
      candidate('g2', 'Generated Two', 'C'),
    ] as any);

    const result = await service.getNextSongs('seed', { limit: 3 });

    expect(result.source).toBe('mixed');
    expect(result.songs.map(s => s.youtubeId)).toEqual(['r1', 'g1', 'g2']);
    expect(generate).toHaveBeenCalledWith('seed', 30, undefined, true);
  });

  it('filters and ranks the online mix using seed artist and genre metadata', async () => {
    const related = [
      { ...candidate('wrong-genre', 'Dance Track', 'Other Artist'), genres: ['rock'] },
      { ...candidate('same-artist', 'Another Track', 'Seed Artist') },
      { ...candidate('same-genre', 'Pop Song', 'Other Artist'), genres: ['pop'] },
      { ...candidate('blocked-live', 'Seed Song Live', 'Seed Artist'), genres: ['pop'] },
      { ...candidate('too-long', 'Long Pop', 'Other Artist', 700), genres: ['pop'] },
      {
        ...candidate('close-year', 'Different Title', 'Other Artist'),
        genres: ['pop'],
        releaseDate: '2021-01-01',
      },
    ];
    jest.spyOn(service, 'getRelatedSongs').mockResolvedValue(related as any);
    const generate = jest.spyOn(service, 'generatePlaylist').mockResolvedValue([] as any);

    const result = await service.getNextSongs('seed', {
      limit: 4,
      seedTitle: 'Seed Song',
      seedArtist: 'Seed Artist',
      seedGenres: ['pop'],
      seedReleaseYear: 2020,
    });

    expect(result.songs.map(s => s.youtubeId)).toEqual([
      'same-artist',
      'close-year',
      'same-genre',
    ]);
    expect(result.songs.some(s => s.youtubeId === 'wrong-genre')).toBe(false);
    expect(result.songs.some(s => s.youtubeId === 'blocked-live')).toBe(false);
    expect(result.songs.some(s => s.youtubeId === 'too-long')).toBe(false);
    expect(generate).toHaveBeenCalled();
  });

  it('returns source none when both sources have no usable candidates', async () => {
    jest.spyOn(service, 'getRelatedSongs').mockResolvedValue([] as any);
    jest.spyOn(service, 'generatePlaylist').mockResolvedValue([] as any);

    await expect(service.getNextSongs('seed')).resolves.toEqual({ source: 'none', songs: [] });
  });

  it('throws when both sources fail', async () => {
    jest.spyOn(service, 'getRelatedSongs').mockRejectedValue(new Error('related down'));
    jest.spyOn(service, 'generatePlaylist').mockRejectedValue(new Error('playlist down'));

    await expect(service.getNextSongs('seed')).rejects.toThrow('playlist down');
  });
});

// ─── generatePlaylist — bug condition (Property 1) ───────────────────────────
// Validates: Requirements 1.1, 1.2, 1.3
// These tests MUST FAIL on unfixed code — failure confirms the bug exists.

describe("generatePlaylist — bug condition (Property 1)", () => {
  let service: SongsService;
  let mockFirestore: ReturnType<typeof createMockFirestore>;
  let mockGemini: { generate: jest.Mock; parseSearchIntent: jest.Mock };
  let mockYoutube: { searchVideos: jest.Mock; getVideoTitles: jest.Mock };

  beforeEach(async () => {
    mockFirestore = createMockFirestore();
    mockGemini = {
      generate: jest
        .fn()
        .mockResolvedValue('{"songs":[],"mixes":[],"videos":[],"artists":[]}'),
      parseSearchIntent: jest.fn().mockResolvedValue(null),
    };
    mockYoutube = { searchVideos: jest.fn().mockResolvedValue([]), getVideoTitles: jest.fn().mockResolvedValue({}) };

    // First call: seed song doc (exists)
    // Second call: playlist cache doc (does not exist)
    mockFirestore._docRef.get
      .mockResolvedValueOnce({
        exists: true,
        data: () => ({ title: "Test Song", artistName: "Test Artist" }),
      })
      .mockResolvedValueOnce({ exists: false });

    const module = await Test.createTestingModule({
      providers: [
        SongsService,
        { provide: FirestoreService, useValue: mockFirestore },
        { provide: GeminiService, useValue: mockGemini },
        { provide: YouTubeService, useValue: mockYoutube },
        {
          provide: LastFmService,
          useValue: {
            searchTrack: jest.fn(),
            getSimilarTracks: jest.fn(),
          },
        },
        {
          provide: SongDeduplicationService,
          useValue: {
            getCanonicalSongId: jest.fn().mockResolvedValue(null),
            deduplicateByCode: jest
              .fn()
              .mockReturnValue({ unique: [], duplicateMap: new Map() }),
            recordDuplicate: jest.fn().mockResolvedValue(undefined),
            recordDistinct: jest.fn().mockResolvedValue(undefined),
          },
        },
        { provide: MusicMetadataService, useValue: { getSongMetadata: jest.fn().mockResolvedValue(null) }},
        { provide: CACHE_MANAGER, useValue: createMockCache() },
      ],
    }).compile();

    service = module.get(SongsService);
  });

  it("cache key includes normalized search string", async () => {
    await (service as any).generatePlaylist("song1", 30, "sad reggaeton songs");

    expect(mockFirestore.doc).toHaveBeenCalledWith(
      "playlists_generated/v3_song1_sad_reggaeton_songs"
    );
  });

  it("Gemini prompt contains search string", async () => {
    // Reset and re-configure mocks for this test
    mockFirestore._docRef.get
      .mockReset()
      .mockResolvedValueOnce({
        exists: true,
        data: () => ({ title: "Test Song", artistName: "Test Artist" }),
      })
      .mockResolvedValueOnce({ exists: false });

    await (service as any).generatePlaylist("song1", 30, "party hits");

    expect(mockGemini.generate).toHaveBeenCalledWith(
      expect.stringContaining("party hits")
    );
  });
});

// ─── generatePlaylist — preservation (Property 2) ────────────────────────────
// Validates: Requirements 3.1, 3.2, 3.3, 3.4, 3.5
// These tests MUST PASS on unfixed code — they confirm baseline behavior.

describe("generatePlaylist — preservation (Property 2)", () => {
  let service: SongsService;
  let mockFirestore: ReturnType<typeof createMockFirestore>;
  let mockGemini: { generate: jest.Mock; parseSearchIntent: jest.Mock };
  let mockYoutube: { searchVideos: jest.Mock; getVideoTitles: jest.Mock };

  beforeEach(async () => {
    mockFirestore = createMockFirestore();
    mockGemini = {
      generate: jest
        .fn()
        .mockResolvedValue('{"songs":[],"mixes":[],"videos":[],"artists":[]}'),
      parseSearchIntent: jest.fn().mockResolvedValue(null),
    };
    mockYoutube = { searchVideos: jest.fn().mockResolvedValue([]), getVideoTitles: jest.fn().mockResolvedValue({}) };

    // Default: valid seed song, then playlist cache miss
    mockFirestore._docRef.get
      .mockResolvedValueOnce({
        exists: true,
        data: () => ({ title: "Test Song", artistName: "Test Artist" }),
      })
      .mockResolvedValueOnce({ exists: false });

    const module = await Test.createTestingModule({
      providers: [
        SongsService,
        { provide: FirestoreService, useValue: mockFirestore },
        { provide: GeminiService, useValue: mockGemini },
        { provide: YouTubeService, useValue: mockYoutube },
        {
          provide: LastFmService,
          useValue: {
            searchTrack: jest.fn(),
            getSimilarTracks: jest.fn(),
          },
        },
        {
          provide: SongDeduplicationService,
          useValue: {
            getCanonicalSongId: jest.fn().mockResolvedValue(null),
            deduplicateByCode: jest
              .fn()
              .mockReturnValue({ unique: [], duplicateMap: new Map() }),
            recordDuplicate: jest.fn().mockResolvedValue(undefined),
            recordDistinct: jest.fn().mockResolvedValue(undefined),
          },
        },
        { provide: MusicMetadataService, useValue: { getSongMetadata: jest.fn().mockResolvedValue(null) }},
        { provide: CACHE_MANAGER, useValue: createMockCache() },
      ],
    }).compile();

    service = module.get(SongsService);
  });

  it("no search: cache key is playlists_generated/{songId}", async () => {
    await (service as any).generatePlaylist("song1", 30);

    expect(mockFirestore.doc).toHaveBeenCalledWith("playlists_generated/v3_song1");
  });

  it("empty search: cache key is playlists_generated/{songId}", async () => {
    mockFirestore._docRef.get
      .mockReset()
      .mockResolvedValueOnce({
        exists: true,
        data: () => ({ title: "Test Song", artistName: "Test Artist" }),
      })
      .mockResolvedValueOnce({ exists: false });

    await (service as any).generatePlaylist("song1", 30, "");

    expect(mockFirestore.doc).toHaveBeenCalledWith("playlists_generated/v3_song1");
  });

  it("whitespace-only search: cache key is playlists_generated/{songId}", async () => {
    mockFirestore._docRef.get
      .mockReset()
      .mockResolvedValueOnce({
        exists: true,
        data: () => ({ title: "Test Song", artistName: "Test Artist" }),
      })
      .mockResolvedValueOnce({ exists: false });

    await (service as any).generatePlaylist("song1", 30, "   ");

    expect(mockFirestore.doc).toHaveBeenCalledWith("playlists_generated/v3_song1");
  });

  it("no search: Gemini prompt has no search context prefix", async () => {
    mockFirestore._docRef.get
      .mockReset()
      .mockResolvedValueOnce({
        exists: true,
        data: () => ({ title: "Test Song", artistName: "Test Artist" }),
      })
      .mockResolvedValueOnce({ exists: false });

    await (service as any).generatePlaylist("song1", 30);

    expect(mockGemini.generate).not.toHaveBeenCalledWith(
      expect.stringContaining("The user searched for")
    );
  });

  it("missing songId falls back to search using video title from YouTube API", async () => {
    mockFirestore._docRef.get
      .mockReset()
      .mockResolvedValue({ exists: false });
    mockFirestore._collectionRef.get
      .mockReset()
      .mockResolvedValue({ empty: true, docs: [] });
    // YouTube API returns a title for the unknown video id
    mockYoutube.getVideoTitles = jest.fn().mockResolvedValue({ missing: "Some Song Title" });

    // Should NOT throw — falls back to title-based search
    const result = await (service as any).generatePlaylist("missing", 30, "some query");

    expect(mockYoutube.getVideoTitles).toHaveBeenCalledWith("missing");
    expect(Array.isArray(result)).toBe(true);
  });
});
