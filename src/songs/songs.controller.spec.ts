import { SongsController } from './songs.controller';

describe('SongsController next-song endpoints', () => {
  let getRelatedSongs: jest.Mock;
  let getNextSongs: jest.Mock;
  let controller: SongsController;

  beforeEach(() => {
    getRelatedSongs = jest.fn().mockResolvedValue([]);
    getNextSongs = jest.fn().mockResolvedValue({ source: 'none', songs: [] });
    controller = new SongsController({
      getRelatedSongs,
      getNextSongs,
    } as any);
  });

  it('forwards the related limit', async () => {
    await controller.getRelated('video-1', 12);
    expect(getRelatedSongs).toHaveBeenCalledWith('video-1', 12);
  });

  it('clamps related limit and keeps the default when omitted', async () => {
    await controller.getRelated('video-1', 500);
    expect(getRelatedSongs).toHaveBeenCalledWith('video-1', 50);

    await controller.getRelated('video-1');
    expect(getRelatedSongs).toHaveBeenLastCalledWith('video-1', 25);
  });

  it('forwards the next-songs body', async () => {
    const body = { excludeIds: ['old-1'], limit: 7, maxPerArtist: 2 };
    await controller.getNextSongs('video-1', body);
    expect(getNextSongs).toHaveBeenCalledWith('video-1', body);
  });
});
