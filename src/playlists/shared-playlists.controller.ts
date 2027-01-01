import { Controller, Get, NotFoundException, Param } from '@nestjs/common';
import { PlaylistsService } from './playlists.service';
import { SharedPlaylistResponseDto } from './dto/shared-playlist.dto';

/**
 * Public (no-auth) endpoints for opening shared playlists.
 * The token in the URL is the secret — anyone with the link can view.
 */
@Controller('playlists/shared')
export class SharedPlaylistsController {
  constructor(private readonly playlistsService: PlaylistsService) {}

  @Get(':token')
  findByToken(
    @Param('token') token: string,
  ): Promise<SharedPlaylistResponseDto> {
    return this.playlistsService.findByShareToken(token);
  }
}
