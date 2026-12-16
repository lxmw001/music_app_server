import { Injectable, Logger } from '@nestjs/common';
import axios from 'axios';

/**
 * Tamplay-style song metadata lookup using public music APIs.
 *
 * Queries Apple Music/iTunes, Deezer, and MusicBrainz in sequence to
 * identify songs from raw YouTube titles and return official names,
 * artists, albums, and cover art.
 */
@Injectable()
export class MusicMetadataService {
  private readonly logger = new Logger(MusicMetadataService.name);

  private readonly appleMusicEndpoint = 'https://itunes.apple.com/search';
  private readonly deezerEndpoint = 'https://api.deezer.com/search';
  private readonly musicBrainzEndpoint = 'https://musicbrainz.org/ws/2/recording';

  /**
   * Resolve song metadata from a raw YouTube video title.
   *
   * Queries Apple Music first, then Deezer, then MusicBrainz.
   * Returns null if no match is found.
   */
  async getSongMetadata(rawTitle: string): Promise<SongMetadata | null> {
    // Try Apple Music first
    try {
      const result = await this.searchAppleMusic(rawTitle);
      if (result) {
        this.logger.log(`Apple Music match: "${result.title}" - ${result.artist}`);
        return result;
      }
    } catch (e) {
      this.logger.warn(`Apple Music error: ${(e as Error).message}`);
    }

    // Try Deezer
    try {
      const result = await this.searchDeezer(rawTitle);
      if (result) {
        this.logger.log(`Deezer match: "${result.title}" - ${result.artist}`);
        return result;
      }
    } catch (e) {
      this.logger.warn(`Deezer error: ${(e as Error).message}`);
    }

    // Try MusicBrainz
    try {
      const result = await this.searchMusicBrainz(rawTitle);
      if (result) {
        this.logger.log(`MusicBrainz match: "${result.title}" - ${result.artist}`);
        return result;
      }
    } catch (e) {
      this.logger.warn(`MusicBrainz error: ${(e as Error).message}`);
    }

    return null;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Apple Music / iTunes Search API
  // ──────────────────────────────────────────────────────────────────────

  private async searchAppleMusic(query: string): Promise<SongMetadata | null> {
    try {
      const url = new URL(`${this.appleMusicEndpoint}?term=${encodeURIComponent(query)}&limit=10&entity=song`);
      const response = await axios.get(url.toString(), { timeout: 10000 });
      if (response.status !== 200) return null;

      const data = response.data;
      const results = data.results as Array<any> | undefined;
      if (!results || results.length === 0) return null;

      // Pick the best match: prefer exact-ish title match
      let best: SongMetadata | null = null;
      for (const item of results) {
        const trackName = (item.trackName ?? '').toString();
        const artistName = (item.artistName ?? '').toString();
        const collectionName = (item.collectionName ?? '').toString();
        const artwork = (item.artworkUrl100 ?? '').toString();

        if (!trackName && !artistName) continue;

        const candidate: SongMetadata = {
          artist: artistName,
          title: trackName,
          genre: item.primaryGenreName ?? '',
          isMix: false,
          suggestedQueries: [],
          album: collectionName,
          imageUrl: artwork.replace('100x100bb', '600x600bb'), // higher-res cover
        };

        if (this.isGoodMatch(query, trackName, artistName)) {
          return candidate;
        }
        best ??= candidate;
      }
      return best;
    } catch (e) {
      throw e;
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Deezer Search API
  // ──────────────────────────────────────────────────────────────────────

  private async searchDeezer(query: string): Promise<SongMetadata | null> {
    try {
      const url = new URL(`${this.deezerEndpoint}?q=${encodeURIComponent(query)}&limit=10`);
      const response = await axios.get(url.toString(), { timeout: 10000 });
      if (response.status !== 200) return null;

      const data = response.data;
      const results = data.data as Array<any> | undefined;
      if (!results || results.length === 0) return null;

      let best: SongMetadata | null = null;
      for (const item of results) {
        const title = (item.title ?? '').toString();
        const artist = (item.artist?.name ?? '').toString();
        const album = (item.album?.title ?? '').toString();
        const cover = (item.album?.cover_medium ?? '').toString();

        if (!title && !artist) continue;

        const candidate: SongMetadata = {
          artist,
          title,
          genre: '',
          isMix: false,
          suggestedQueries: [],
          album,
          imageUrl: cover,
        };

        if (this.isGoodMatch(query, title, artist)) {
          return candidate;
        }
        best ??= candidate;
      }
      return best;
    } catch (e) {
      throw e;
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // MusicBrainz Recording Search
  // ──────────────────────────────────────────────────────────────────────

  private async searchMusicBrainz(query: string): Promise<SongMetadata | null> {
    try {
      const url = new URL(`${this.musicBrainzEndpoint}?query=${encodeURIComponent(query)}&fmt=json&limit=10`);
      const response = await axios.get(url.toString(), {
        timeout: 10000,
        headers: {
          'User-Agent': 'Tamplay/1.0 ( https://tamplay.patriciotamez2.workers.dev )',
        },
      });
      if (response.status !== 200) return null;

      const data = response.data;
      const recordings = data.recordings as Array<any> | undefined;
      if (!recordings || recordings.length === 0) return null;

      let best: SongMetadata | null = null;
      for (const item of recordings) {
        const title = (item.title ?? '').toString();
        const artistCredit = item['artist-credit'] as Array<any>;
        const artistName = artistCredit && artistCredit.length > 0
          ? (artistCredit[0]['artist']?.name ?? '').toString()
          : '';
        const releases = item['release-list'] as Array<any>;
        const album = releases && releases.length > 0
          ? (releases[0]['title'] ?? '').toString()
          : '';

        if (!title && !artistName) continue;

        const candidate: SongMetadata = {
          artist: artistName,
          title,
          genre: '',
          isMix: false,
          suggestedQueries: [],
          album,
          imageUrl: '', // MusicBrainz doesn't directly provide cover art URLs
        };

        if (this.isGoodMatch(query, title, artistName)) {
          return candidate;
        }
        best ??= candidate;
      }
      return best;
    } catch (e) {
      throw e;
    }
  }

  /**
   * Heuristic: prefer results where the title contains a significant
   * portion of the query words.
   */
  private isGoodMatch(query: string, title: string, artist: string): boolean {
    const qWords = query.toLowerCase().split(/\s+/).filter((w) => w.length > 0);
    const tLower = title.toLowerCase();
    const aLower = artist.toLowerCase();

    if (qWords.length === 0) return true;

    let matches = 0;
    for (const word of qWords) {
      if (tLower.includes(word) || aLower.includes(word)) matches++;
    }
    return matches >= Math.floor(qWords.length / 2); // at least half the words match
  }
}

export interface SongMetadata {
  artist: string;
  title: string;
  album: string;
  genre: string;
  imageUrl: string;
  isMix: boolean;
  suggestedQueries: string[];
}
