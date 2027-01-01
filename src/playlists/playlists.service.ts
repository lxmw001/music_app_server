import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as admin from 'firebase-admin';
import * as crypto from 'crypto';
import { FirestoreService } from '../firestore/firestore.service';
import { YouTubeService } from '../sync/youtube.service';
import { CreatePlaylistDto } from './dto/create-playlist.dto';
import { PlaylistResponseDto } from './dto/playlist-response.dto';
import {
  SharedPlaylistResponseDto,
  SharedPlaylistTrackDto,
} from './dto/shared-playlist.dto';
import { YouTubeVideoDetail } from '../sync/interfaces/sync.interfaces';

interface PlaylistDocument {
  name: string;
  description: string | null;
  ownerUid: string | null;
  type: 'user' | 'genre' | 'album';
  shareToken?: string;
  createdAt: FirebaseFirestore.Timestamp;
  updatedAt: FirebaseFirestore.Timestamp;
}

interface PlaylistSongDocument {
  position: number;
  addedAt: FirebaseFirestore.Timestamp;
}

@Injectable()
export class PlaylistsService {
  constructor(
    private readonly firestore: FirestoreService,
    private readonly youtubeService: YouTubeService,
  ) {}

  private toIso(ts: FirebaseFirestore.Timestamp | undefined): string {
    return ts?.toDate?.()?.toISOString() ?? new Date().toISOString();
  }

  async findById(playlistId: string, ownerUid: string): Promise<PlaylistResponseDto & { songs: string[] }> {
    const doc = await this.firestore.doc(`playlists/${playlistId}`).get();
    if (!doc.exists) throw new NotFoundException('Playlist not found');

    const data = doc.data() as PlaylistDocument;
    if (data.ownerUid !== ownerUid && data.ownerUid !== null) {
      throw new ForbiddenException('You do not have permission to view this playlist');
    }

    const songsSnapshot = await this.firestore
      .collection(`playlists/${playlistId}/songs`)
      .orderBy('position', 'asc')
      .get();

    const songIds = songsSnapshot.docs.map(d => d.id);

    return {
      id: doc.id,
      name: data.name,
      description: data.description,
      ownerUid: data.ownerUid,
      type: data.type,
      createdAt: this.toIso(data.createdAt),
      songs: songIds,
    };
  }

  async getSongs(playlistId: string, ownerUid: string): Promise<string[]> {
    const doc = await this.firestore.doc(`playlists/${playlistId}`).get();
    if (!doc.exists) throw new NotFoundException('Playlist not found');

    const data = doc.data() as PlaylistDocument;
    if (data.ownerUid !== ownerUid && data.ownerUid !== null) {
      throw new ForbiddenException('You do not have permission to view this playlist');
    }

    const songsSnapshot = await this.firestore
      .collection(`playlists/${playlistId}/songs`)
      .orderBy('position', 'asc')
      .get();

    return songsSnapshot.docs.map(d => d.id);
  }

  async create(
    ownerUid: string,
    dto: CreatePlaylistDto,
  ): Promise<PlaylistResponseDto> {
    const now = admin.firestore.Timestamp.now();
    const data: PlaylistDocument = {
      name: dto.name,
      description: dto.description ?? null,
      ownerUid,
      type: 'user',
      createdAt: now,
      updatedAt: now,
    };

    const ref = await this.firestore.collection('playlists').add(data);
    return {
      id: ref.id,
      name: data.name,
      description: data.description,
      ownerUid: data.ownerUid,
      type: data.type,
      createdAt: this.toIso(data.createdAt),
    };
  }

  async findAllForUser(ownerUid: string): Promise<PlaylistResponseDto[]> {
    const snapshot = await this.firestore
      .collection('playlists')
      .where('ownerUid', '==', ownerUid)
      .get();

    return snapshot.docs.map((doc) => {
      const data = doc.data() as PlaylistDocument;
      return {
        id: doc.id,
        name: data.name,
        description: data.description,
        ownerUid: data.ownerUid,
        type: data.type,
        createdAt: this.toIso(data.createdAt),
      };
    });
  }

  async addSong(
    playlistId: string,
    songId: string,
    ownerUid: string,
  ): Promise<void> {
    await this.verifyOwnership(playlistId, ownerUid);

    const songDoc = await this.firestore.doc(`songs/${songId}`).get();
    if (!songDoc.exists) {
      throw new NotFoundException('Song not found');
    }

    const songsRef = this.firestore.collection(
      `playlists/${playlistId}/songs`,
    );
    const existingSnapshot = await songsRef.get();
    const position = existingSnapshot.size + 1;

    const songData: PlaylistSongDocument = {
      position,
      addedAt: admin.firestore.Timestamp.now(),
    };

    await songsRef.doc(songId).set(songData);
  }

  async removeSong(
    playlistId: string,
    songId: string,
    ownerUid: string,
  ): Promise<void> {
    await this.verifyOwnership(playlistId, ownerUid);

    await this.firestore
      .doc(`playlists/${playlistId}/songs/${songId}`)
      .delete();
  }

  async delete(playlistId: string, ownerUid: string): Promise<void> {
    await this.verifyOwnership(playlistId, ownerUid);
    await this.firestore.doc(`playlists/${playlistId}`).delete();
  }

  /**
   * Get (or lazily create) the share token for a playlist.
   * Tokens are stable: sharing the same playlist twice returns the same link.
   */
  async getOrCreateShareToken(
    playlistId: string,
    ownerUid: string,
  ): Promise<string> {
    await this.verifyOwnership(playlistId, ownerUid);

    const doc = await this.firestore.doc(`playlists/${playlistId}`).get();
    const data = doc.data() as PlaylistDocument;
    if (data.shareToken) return data.shareToken;

    const token = crypto.randomBytes(16).toString('hex');
    await doc.ref.update({ shareToken: token });
    return token;
  }

  /**
   * Public (no-auth) lookup of a shared playlist by token.
   * Returns the playlist metadata plus its songs resolved to full track
   * objects (Firestore songs docs; unknown ids fall back to YouTube
   * metadata so shared playlists always show real names).
   */
  async findByShareToken(
    token: string,
  ): Promise<SharedPlaylistResponseDto> {
    const snapshot = await this.firestore
      .collection('playlists')
      .where('shareToken', '==', token)
      .limit(1)
      .get();
    if (snapshot.empty) throw new NotFoundException('Shared playlist not found');

    const doc = snapshot.docs[0];
    const data = doc.data() as PlaylistDocument;

    const songsSnapshot = await this.firestore
      .collection(`playlists/${doc.id}/songs`)
      .orderBy('position', 'asc')
      .get();
    const songIds = songsSnapshot.docs.map(d => d.id);

    const songs = await this.resolveSongs(songIds);

    return {
      id: doc.id,
      name: data.name,
      description: data.description,
      songs,
    };
  }

  /** Resolve song ids to track DTOs, enriching unknown ids via YouTube. */
  private async resolveSongs(
    songIds: string[],
  ): Promise<SharedPlaylistTrackDto[]> {
    if (songIds.length === 0) return [];

    // Playlist songs are stored as Firestore songs doc ids — fetch those
    // docs directly (parallel gets, chunked to keep the fan-out bounded).
    const docChunks: string[][] = [];
    for (let i = 0; i < songIds.length; i += 10) {
      docChunks.push(songIds.slice(i, i + 10));
    }
    const docSnapshots = await Promise.all(
      docChunks.flat().map(id => this.firestore.doc(`songs/${id}`).get()),
    );
    const knownById = new Map<string, any>();
    for (const snapshot of docSnapshots) {
      if (snapshot.exists) knownById.set(snapshot.id, snapshot.data());
    }

    // Ids with no songs doc: treat them as YouTube video ids and fetch
    // metadata (also filters deleted/private and non-music videos).
    const unknownIds = songIds.filter(id => !knownById.has(id));
    const details = unknownIds.length > 0
      ? await this.youtubeService.getVideoDetails(unknownIds)
      : [];
    const detailByVideoId = new Map<string, YouTubeVideoDetail>(
      details.map(d => [d.videoId, d]),
    );

    const tracks: SharedPlaylistTrackDto[] = [];
    for (const songId of songIds) {
      const known = knownById.get(songId);
      if (known) {
        tracks.push({
          title: known.title || known.originalName || known.videoTitle || '',
          artistName: known.artistName || known.channelTitle || '',
          duration: known.durationSeconds ?? 0,
          thumbnailUrl: known.coverImageUrl || '',
          youtubeId: known.youtubeId || songId,
        });
        continue;
      }
      const detail = detailByVideoId.get(songId);
      if (!detail || !detail.isMusic) continue; // deleted or non-music
      tracks.push({
        title: detail.title,
        artistName: detail.channelTitle,
        duration: detail.durationSeconds,
        thumbnailUrl: detail.thumbnailUrl,
        youtubeId: songId,
      });
    }
    return tracks;
  }

  private async verifyOwnership(
    playlistId: string,
    ownerUid: string,
  ): Promise<void> {
    const doc = await this.firestore.doc(`playlists/${playlistId}`).get();
    if (!doc.exists) {
      throw new NotFoundException('Playlist not found');
    }

    const data = doc.data() as PlaylistDocument;
    if (data.ownerUid !== ownerUid) {
      throw new ForbiddenException(
        'You do not have permission to modify this playlist',
      );
    }
  }
}
