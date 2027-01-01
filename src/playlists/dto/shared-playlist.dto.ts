export class SharedPlaylistTrackDto {
  title: string;
  artistName: string;
  duration: number;
  thumbnailUrl: string;
  youtubeId: string;
}

export class SharedPlaylistResponseDto {
  id: string;
  name: string;
  description: string | null;
  songs: SharedPlaylistTrackDto[];
}
