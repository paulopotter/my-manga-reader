package com.mymangareader.core.database

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Transaction
import kotlinx.coroutines.flow.Flow

@Dao
interface FollowedSeriesDao {
    @Query("SELECT seriesId FROM followed_series")
    suspend fun getAllIds(): List<String>

    @Query("SELECT seriesId FROM followed_series")
    fun observeAllIds(): Flow<List<String>>

    @Query("SELECT EXISTS(SELECT 1 FROM followed_series WHERE seriesId = :seriesId)")
    suspend fun isFollowed(seriesId: String): Boolean

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun follow(entity: FollowedSeriesEntity)

    @Query("DELETE FROM followed_series WHERE seriesId = :seriesId")
    suspend fun unfollow(seriesId: String)

    @Query("SELECT * FROM followed_series")
    suspend fun getAll(): List<FollowedSeriesEntity>

    // The two writes below carry an answer from the enrichment server, which was asked about the row
    // as it stood at [expectedFollowedAtMs]. The row is only touched if it is still that one: a tap
    // made while the request was in flight must not be overwritten. Returns the rows changed (0/1).
    @Query(
        """
        UPDATE followed_series SET followedAtMs = :followedAtMs, syncedAtMs = :syncedAtMs
        WHERE seriesId = :seriesId AND followedAtMs = :expectedFollowedAtMs
        """,
    )
    suspend fun confirmSynced(
        seriesId: String,
        expectedFollowedAtMs: Long,
        followedAtMs: Long,
        syncedAtMs: Long,
    ): Int

    @Query("DELETE FROM followed_series WHERE seriesId = :seriesId AND followedAtMs = :expectedFollowedAtMs")
    suspend fun unfollowIfUnchanged(
        seriesId: String,
        expectedFollowedAtMs: Long,
    ): Int

    @Transaction
    suspend fun toggle(seriesId: String) {
        if (isFollowed(seriesId)) {
            unfollow(seriesId)
        } else {
            follow(FollowedSeriesEntity(seriesId = seriesId, followedAtMs = System.currentTimeMillis()))
        }
    }
}
