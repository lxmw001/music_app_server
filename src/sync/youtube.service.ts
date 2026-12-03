import { Injectable, Logger } from '@nestjs/common';
import axios from 'axios';
import { YouTubeSearchResult } from './interfaces/sync.interfaces';

const YOUTUBE_SEARCH_URL = 'https://www.googleapis.com/youtube/v3/search';
const YOUTUBE_VIDEOS_URL = 'https://www.googleapis.com/youtube/v3/videos';

@Injectable()
export class YouTubeService {
  private readonly logger = new Logger(YouTubeService.name);
  private readonly apiKeys: string[];
  private currentKeyIndex = 0;

  constructor() {
    const keys = [
      process.env.YOUTUBE_API_KEY,
      process.env.YOUTUBE_API_KEY_2,
      process.env.YOUTUBE_API_KEY_3,
    ].filter(key => key && key.length > 0);

    if (keys.length === 0) {
      this.logger.warn('No YouTube API keys configured');
      this.apiKeys = [];
    } else {
      this.apiKeys = keys;
      this.logger.log(`Initialized with ${keys.length} YouTube API key(s)`);
    }
  }

  private getCurrentApiKey(): string {
    if (this.apiKeys.length === 0) {
      throw new Error('No YouTube API keys available');
    }
    return this.apiKeys[this.currentKeyIndex];
  }

  private rotateApiKey(): boolean {
    if (this.apiKeys.length <= 1) return false;
    this.currentKeyIndex = (this.currentKeyIndex + 1) % this.apiKeys.length;
    this.logger.log(`Rotated to API key ${this.currentKeyIndex + 1}/${this.apiKeys.length}`);
    return true;
  }

  async searchVideos(query: string, maxResults: number = 10): Promise<YouTubeSearchResult[]> {
    let lastError: any;
    
    // Try all available API keys
    for (let attempt = 0; attempt < this.apiKeys.length; attempt++) {
      try {
        return await this.searchWithCurrentKey(query, maxResults);
      } catch (error) {
        lastError = error;
        
        if (this.isQuotaError(error)) {
          this.logger.warn(`API key ${this.currentKeyIndex + 1} quota exceeded`);
          if (!this.rotateApiKey()) {
            // No more keys to try
            throw error;
          }
          // Try next key
          continue;
        }
        
        // Non-quota error, don't retry
        throw error;
      }
    }
    
    // All keys exhausted
    throw lastError;
  }

  private async searchWithCurrentKey(query: string, maxResults: number): Promise<YouTubeSearchResult[]> {
    const apiKey = this.getCurrentApiKey();

    const searchResponse = await axios.get(YOUTUBE_SEARCH_URL, {
      params: {
        key: apiKey,
        q: query,
        part: 'snippet',
        type: 'video',
        videoCategoryId: '10',
        maxResults,
      },
    });

    const items: any[] = searchResponse.data.items ?? [];
    if (items.length === 0) return [];

    const videoIds = items.map((item: any) => item.id.videoId).join(',');

    let videoDetails: Record<string, any> = {};
    try {
      const videosResponse = await axios.get(YOUTUBE_VIDEOS_URL, {
        params: {
          key: apiKey,
          id: videoIds,
          part: 'contentDetails,status',
        },
      });
      for (const v of videosResponse.data.items ?? []) {
        videoDetails[v.id] = v;
      }
    } catch {
      // Details fetch is best-effort
    }

    return items
      .map((item: any) => {
        const details = videoDetails[item.id.videoId];
        // const status = details?.status;
        // const playable = status ? (status.embeddable !== false && status.privacyStatus === 'public') : true;
        const playable = true;
        return {
          videoId: item.id.videoId as string,
          title: item.snippet.title as string,
          channelTitle: item.snippet.channelTitle as string,
          thumbnailUrl: item.snippet.thumbnails?.high?.url || item.snippet.thumbnails?.medium?.url || item.snippet.thumbnails?.default?.url,
          durationSeconds: details ? this.parseDuration(details.contentDetails?.duration ?? '') : undefined,
          playable,
        };
      });
  }

  private isQuotaError(error: any): boolean {
    return error?.response?.data?.error?.errors?.[0]?.reason === 'quotaExceeded';
  }

  private parseDuration(iso8601: string): number {
    const match = iso8601.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
    if (!match) return 0;
    const hours = parseInt(match[1] ?? '0', 10);
    const minutes = parseInt(match[2] ?? '0', 10);
    const seconds = parseInt(match[3] ?? '0', 10);
    return hours * 3600 + minutes * 60 + seconds;
  }

  async getTrendingVideos(regionCode: string = 'US', maxResults: number = 50): Promise<YouTubeSearchResult[]> {
    let lastError: any;
    
    // Try all available API keys
    for (let attempt = 0; attempt < this.apiKeys.length; attempt++) {
      try {
        return await this.getTrendingWithCurrentKey(regionCode, maxResults);
      } catch (error) {
        lastError = error;
        
        if (this.isQuotaError(error)) {
          this.logger.warn(`API key ${this.currentKeyIndex + 1} quota exceeded`);
          if (!this.rotateApiKey()) {
            throw error;
          }
          continue;
        }
        
        throw error;
      }
    }
    
    throw lastError;
  }

  private async getTrendingWithCurrentKey(regionCode: string, maxResults: number): Promise<YouTubeSearchResult[]> {
    const apiKey = this.getCurrentApiKey();

    // Use videos.list with chart=mostPopular
    const response = await axios.get(YOUTUBE_VIDEOS_URL, {
      params: {
        key: apiKey,
        part: 'snippet,contentDetails,status',
        chart: 'mostPopular',
        regionCode,
        videoCategoryId: '10', // Music category
        maxResults,
      },
    });

    const items: any[] = response.data.items ?? [];

    return items
      .map((item: any) => {
        // const status = item.status;
        // const playable = status ? (status.embeddable !== false && status.privacyStatus === 'public') : true;
        const playable = true;
        return {
          videoId: item.id as string,
          title: item.snippet.title as string,
          channelTitle: item.snippet.channelTitle as string,
          thumbnailUrl: item.snippet.thumbnails?.high?.url || item.snippet.thumbnails?.medium?.url || item.snippet.thumbnails?.default?.url,
          durationSeconds: this.parseDuration(item.contentDetails?.duration ?? ''),
          playable,
        };
      });
  }

  async getRelatedVideos(artistName: string, maxResults: number = 30): Promise<YouTubeSearchResult[]> {
    let lastError: any;

    for (let attempt = 0; attempt < this.apiKeys.length; attempt++) {
      try {
        this.logger.log(`Getting best songs for artist: ${artistName}`);
        return await this.searchWithCurrentKey(`${artistName} best songs`, maxResults);
      } catch (error) {
        lastError = error;
        if (this.isQuotaError(error)) {
          this.logger.warn(`API key ${this.currentKeyIndex + 1} quota exceeded`);
          if (!this.rotateApiKey()) throw error;
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  }

  async getVideoTitles(videoIds: string): Promise<Record<string, string>> {
    if (!videoIds || this.apiKeys.length === 0) return {};
    try {
      const apiKey = this.getCurrentApiKey();
      const response = await axios.get(YOUTUBE_VIDEOS_URL, {
        params: { key: apiKey, id: videoIds, part: 'snippet' },
      });
      const result: Record<string, string> = {};
      for (const item of response.data.items ?? []) {
        result[item.id] = item.snippet.title;
      }      return result;
    } catch (error) {
      this.logger.warn(`getVideoTitles failed: ${(error as Error).message}`);
      return {};
    }
  }

  /**
   * YouTube "Up Next" suggestions for a video, via the InnerTube next
   * endpoint (the same API the watch page uses). No Data API quota.
   */
  async getRelatedForVideo(videoId: string, maxResults: number = 25): Promise<YouTubeSearchResult[]> {
    try {
      const response = await axios.post(
        'https://www.youtube.com/youtubei/v1/next',
        {
          context: {
            client: { clientName: 'WEB', clientVersion: '2.20240726.00.00' },
          },
          videoId,
        },
        { headers: { 'Content-Type': 'application/json' }, timeout: 15000 },
      );

      const results: any[] =
        response.data?.contents?.twoColumnWatchNextResults
          ?.secondaryResults?.secondaryResults?.results || [];

      const out: YouTubeSearchResult[] = [];
      for (const r of results) {
        const lv = r.lockupViewModel;
        if (!lv?.contentId) continue;

        const md = lv.metadata?.lockupMetadataViewModel || {};
        const title: string = md.title?.content || '';
        if (!title) continue;

        const rows: any[] =
          md.metadata?.contentMetadataViewModel?.metadataRows || [];
        const channel: string =
          rows[0]?.metadataParts?.[0]?.text?.content || '';

        // Duration from the thumbnail overlay badge ("3:21")
        let durationSeconds = 0;
        const overlays: any[] = lv.contentImage?.thumbnailViewModel?.overlays || [];
        for (const o of overlays) {
          for (const b of o.thumbnailBottomOverlayViewModel?.badges || []) {
            const t: string = b.thumbnailBadgeViewModel?.text || '';
            if (/^\d{1,2}(:\d{2}){1,2}$/.test(t)) {
              const p = t.split(':').map(Number);
              durationSeconds =
                p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2]
                : p.length === 2 ? p[0] * 60 + p[1]
                : p[0];
            }
          }
        }

        out.push({
          videoId: lv.contentId,
          title,
          channelTitle: channel,
          thumbnailUrl: `https://i.ytimg.com/vi/${lv.contentId}/hqdefault.jpg`,
          durationSeconds,
          playable: true,
        });
        if (out.length >= maxResults) break;
      }

      this.logger.log(`InnerTube related for ${videoId}: ${out.length} videos`);
      return out;
    } catch (error) {
      this.logger.warn(`getRelatedForVideo failed for ${videoId}: ${(error as Error).message}`);
      return [];
    }
  }
}
