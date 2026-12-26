package com.mymangareader.core.database

import androidx.room.Entity
import androidx.room.PrimaryKey

// The favorites. Only series that ARE followed have a row; a recent unfollow is remembered for a
// while on the RN side (recent-unfollows.store.ts), never here.
@Entity(tableName = "followed_series")
data class FollowedSeriesEntity(
    @PrimaryKey val seriesId: String,
    // When it was favorited — the date compared against the enrichment server's own.
    val followedAtMs: Long,
    // When the enrichment server confirmed this favorite. null = it has not heard of it yet, so its
    // silence about the series means "still to be sent", never "not a favorite".
    val syncedAtMs: Long? = null,
)
