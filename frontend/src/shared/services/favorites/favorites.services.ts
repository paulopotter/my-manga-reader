import { ExternalMetadataBridge } from '../../bridge';
import type { ExternalMetadataFavorite } from '../../bridge';

// Layer 4 — the favorites kept by the enrichment server, thin over ExternalMetadataBridge. The ones
// kept on this device are FollowedSeriesService; FollowedSyncTool is what reconciles the two.
export const FavoritesService = {
  list(): Promise<ExternalMetadataFavorite[]> {
    return ExternalMetadataBridge.listFavorites();
  },
};

export const FavoriteService = {
  get({ seriesId, seriesName }: { seriesId: string; seriesName: string }): Promise<ExternalMetadataFavorite | null> {
    return ExternalMetadataBridge.getFavorite(seriesId, seriesName);
  },
  set({
    seriesId,
    seriesName,
    isFavorite,
    changedAtEpochMs,
  }: {
    seriesId: string;
    seriesName: string;
    isFavorite: boolean;
    changedAtEpochMs: number;
  }): Promise<ExternalMetadataFavorite | null> {
    return ExternalMetadataBridge.setFavorite(seriesId, seriesName, isFavorite, changedAtEpochMs);
  },
};
