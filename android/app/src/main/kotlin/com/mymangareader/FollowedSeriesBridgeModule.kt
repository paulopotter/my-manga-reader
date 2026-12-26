package com.mymangareader

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.mymangareader.core.database.FollowedSeriesDao
import com.mymangareader.core.database.FollowedSeriesEntity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import javax.inject.Inject
import javax.inject.Singleton

// RN→Kotlin bridge for FollowedSeriesDao (:core, Room) — the favorites as this device knows them. A
// separate module from SeriesModule on purpose: SeriesModule mixes several unrelated concerns, this
// one only exposes the follow DAO. Syncing with the enrichment server is decided in RN
// (followed-sync.tool.ts); the methods below only read and write rows.
@Singleton
class FollowedSeriesBridgeModule
    @Inject
    constructor(
        private val followedSeriesDao: FollowedSeriesDao,
        context: ReactApplicationContext,
    ) : ReactContextBaseJavaModule(context) {
        override fun getName(): String = "FollowedSeriesBridgeModule"

        private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

        @ReactMethod
        fun toggle(
            seriesId: String,
            promise: Promise,
        ) {
            scope.launch {
                runCatching { followedSeriesDao.toggle(seriesId) }.resolveOrReject(promise, "FOLLOWED_SERIES_TOGGLE_ERROR")
            }
        }

        @ReactMethod
        fun isFollowed(
            seriesId: String,
            promise: Promise,
        ) {
            scope.launch {
                runCatching { followedSeriesDao.isFollowed(seriesId) }.resolveOrReject(promise, "FOLLOWED_SERIES_IS_FOLLOWED_ERROR")
            }
        }

        @ReactMethod
        fun getAll(promise: Promise) {
            scope.launch {
                runCatching { followedSeriesDao.getAll() }
                    .resolveOrReject(promise, "FOLLOWED_SERIES_GET_ALL_ERROR") { rows ->
                        Arguments.createArray().also { arr ->
                            rows.forEach { row ->
                                arr.pushMap(
                                    Arguments.createMap().apply {
                                        putString("seriesId", row.seriesId)
                                        putDouble("followedAtMs", row.followedAtMs.toDouble())
                                        row.syncedAtMs?.let { putDouble("syncedAtMs", it.toDouble()) }
                                    },
                                )
                            }
                        }
                    }
            }
        }

        // Resolves false when the row is no longer the one that was compared (the user tapped the
        // star meanwhile) — nothing is written then. Same for unfollowFromRemote.
        @ReactMethod
        fun confirmSynced(
            seriesId: String,
            expectedFollowedAtMs: Double,
            followedAtMs: Double,
            promise: Promise,
        ) {
            scope.launch {
                runCatching {
                    followedSeriesDao.confirmSynced(
                        seriesId = seriesId,
                        expectedFollowedAtMs = expectedFollowedAtMs.toLong(),
                        followedAtMs = followedAtMs.toLong(),
                        syncedAtMs = System.currentTimeMillis(),
                    ) > 0
                }.resolveOrReject(promise, "FOLLOWED_SERIES_CONFIRM_ERROR")
            }
        }

        // Keeps an existing row as it is: a favorite made here meanwhile already says the same.
        @ReactMethod
        fun followFromRemote(
            seriesId: String,
            followedAtMs: Double,
            promise: Promise,
        ) {
            scope.launch {
                runCatching {
                    followedSeriesDao.follow(
                        FollowedSeriesEntity(
                            seriesId = seriesId,
                            followedAtMs = followedAtMs.toLong(),
                            syncedAtMs = System.currentTimeMillis(),
                        ),
                    )
                }.resolveOrReject(promise, "FOLLOWED_SERIES_FOLLOW_ERROR")
            }
        }

        @ReactMethod
        fun unfollowFromRemote(
            seriesId: String,
            expectedFollowedAtMs: Double,
            promise: Promise,
        ) {
            scope.launch {
                runCatching { followedSeriesDao.unfollowIfUnchanged(seriesId, expectedFollowedAtMs.toLong()) > 0 }
                    .resolveOrReject(promise, "FOLLOWED_SERIES_UNFOLLOW_ERROR")
            }
        }

        @ReactMethod
        fun getAllIds(promise: Promise) {
            scope.launch {
                runCatching { followedSeriesDao.getAllIds() }
                    .resolveOrReject(promise, "FOLLOWED_SERIES_GET_ALL_IDS_ERROR") { ids ->
                        // promise.resolve() only converts WritableArray, not a raw Array<String>
                        // (Arguments.fromJavaArgs: "Cannot convert argument of type class
                        // [Ljava.lang.String;") — build a WritableArray explicitly.
                        Arguments.createArray().also { arr -> ids.forEach { arr.pushString(it) } }
                    }
            }
        }
    }
