const mockList = jest.fn();
const mockGet = jest.fn();
const mockSet = jest.fn();
jest.mock('../../bridge', () => ({
  ExternalMetadataBridge: {
    listFavorites: (...a: unknown[]) => mockList(...a),
    getFavorite: (...a: unknown[]) => mockGet(...a),
    setFavorite: (...a: unknown[]) => mockSet(...a),
  },
}));

import { FavoriteService, FavoritesService } from './favorites.services';

const favorite = { seriesId: '1', isFavorite: true, changedAtEpochMs: 5 };

describe('FavoritesService / FavoriteService', () => {
  it('list returns the server list as is', async () => {
    mockList.mockResolvedValue([favorite]);
    await expect(FavoritesService.list()).resolves.toEqual([favorite]);
  });

  it('get and set forward the series and its name', async () => {
    mockGet.mockResolvedValue(null);
    mockSet.mockResolvedValue(favorite);
    await expect(FavoriteService.get({ seriesId: '1', seriesName: 'One' })).resolves.toBeNull();
    await expect(
      FavoriteService.set({ seriesId: '1', seriesName: 'One', isFavorite: true, changedAtEpochMs: 5 }),
    ).resolves.toEqual(favorite);
    expect(mockGet).toHaveBeenCalledWith('1', 'One');
    expect(mockSet).toHaveBeenCalledWith('1', 'One', true, 5);
  });
});
