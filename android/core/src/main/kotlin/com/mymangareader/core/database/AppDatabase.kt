package com.mymangareader.core.database

import androidx.room.Database
import androidx.room.RoomDatabase
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase

@Database(
    entities = [
        ServerConfigEntity::class,
        AuthConfigEntity::class,
        ChapterCacheEntity::class,
        ReadingProgressEntity::class,
        BffMatchEntity::class,
        BffServerConfigEntity::class,
        FollowedSeriesEntity::class,
        PageCacheEntity::class,
        SeriesDetailCacheEntity::class,
        ServerGroupEntity::class,
        ServerUrlEntity::class,
        ExternalMetadataGroupEntity::class,
        ExternalMetadataUrlEntity::class,
        CacheEntity::class,
        PreferenceEntity::class,
        NotificationGroupEntity::class,
        NotificationUrlEntity::class,
        NotificationHistoryEntity::class,
    ],
    version = 19,
    exportSchema = true,
)
abstract class AppDatabase : RoomDatabase() {
    abstract fun serverConfigDao(): ServerConfigDao

    abstract fun authConfigDao(): AuthConfigDao

    abstract fun chapterCacheDao(): ChapterCacheDao

    abstract fun readingProgressDao(): ReadingProgressDao

    abstract fun bffMatchDao(): BffMatchDao

    abstract fun bffServerConfigDao(): BffServerConfigDao

    abstract fun followedSeriesDao(): FollowedSeriesDao

    abstract fun pageCacheDao(): PageCacheDao

    abstract fun seriesDetailCacheDao(): SeriesDetailCacheDao

    abstract fun serverGroupDao(): ServerGroupDao

    abstract fun serverUrlDao(): ServerUrlDao

    abstract fun externalMetadataGroupDao(): ExternalMetadataGroupDao

    abstract fun externalMetadataUrlDao(): ExternalMetadataUrlDao

    abstract fun cacheDao(): CacheDao

    abstract fun cacheRetentionDao(): CacheRetentionDao

    abstract fun preferenceDao(): PreferenceDao

    abstract fun notificationGroupDao(): NotificationGroupDao

    abstract fun notificationUrlDao(): NotificationUrlDao

    abstract fun notificationHistoryDao(): NotificationHistoryDao

    companion object {
        val MIGRATION_1_2 =
            object : Migration(1, 2) {
                override fun migrate(db: SupportSQLiteDatabase) {
                    db.execSQL(
                        """
                        CREATE TABLE IF NOT EXISTS chapter_cache (
                            id TEXT NOT NULL PRIMARY KEY,
                            seriesId TEXT NOT NULL,
                            title TEXT NOT NULL,
                            number TEXT NOT NULL,
                            pageCount INTEGER NOT NULL,
                            sortOrder REAL NOT NULL,
                            readStatus TEXT NOT NULL,
                            pagesRead INTEGER NOT NULL,
                            updatedAtLocalMs INTEGER
                        )
                        """.trimIndent(),
                    )
                    db.execSQL(
                        """
                        CREATE TABLE IF NOT EXISTS reading_progress (
                            chapterId TEXT NOT NULL PRIMARY KEY,
                            seriesId TEXT NOT NULL,
                            page INTEGER NOT NULL,
                            updatedAtLocalMs INTEGER NOT NULL
                        )
                        """.trimIndent(),
                    )
                    db.execSQL(
                        """
                        CREATE TABLE IF NOT EXISTS bff_match (
                            seriesId TEXT NOT NULL PRIMARY KEY,
                            slug TEXT,
                            status TEXT NOT NULL,
                            downloadedChapters INTEGER,
                            totalChapters INTEGER,
                            latestChapterLabel TEXT,
                            hasErrors INTEGER NOT NULL,
                            updatedAtLocalMs INTEGER NOT NULL
                        )
                        """.trimIndent(),
                    )
                    db.execSQL(
                        """
                        CREATE TABLE IF NOT EXISTS bff_server_config (
                            id TEXT NOT NULL PRIMARY KEY,
                            url TEXT NOT NULL,
                            priority INTEGER NOT NULL,
                            linkedKavitaServerConfigId TEXT
                        )
                        """.trimIndent(),
                    )
                    db.execSQL("ALTER TABLE ui_preferences ADD COLUMN language TEXT NOT NULL DEFAULT 'pt-BR'")
                    db.execSQL("ALTER TABLE ui_preferences ADD COLUMN lastSuccessfulSyncAtMs INTEGER")
                }
            }

        val MIGRATION_2_3 =
            object : Migration(2, 3) {
                override fun migrate(db: SupportSQLiteDatabase) {
                    db.execSQL("ALTER TABLE bff_server_config ADD COLUMN healthCheckPath TEXT NOT NULL DEFAULT '/manga'")
                }
            }

        val MIGRATION_3_4 =
            object : Migration(3, 4) {
                override fun migrate(db: SupportSQLiteDatabase) {
                    db.execSQL(
                        """
                        CREATE TABLE IF NOT EXISTS followed_series (
                            seriesId TEXT NOT NULL PRIMARY KEY,
                            followedAtMs INTEGER NOT NULL
                        )
                        """.trimIndent(),
                    )
                    db.execSQL("ALTER TABLE ui_preferences ADD COLUMN libraryViewMode TEXT NOT NULL DEFAULT 'GRID'")
                    db.execSQL("ALTER TABLE ui_preferences ADD COLUMN librarySortMode TEXT NOT NULL DEFAULT 'RECENTLY_UPDATED'")
                }
            }

        val MIGRATION_4_5 = com.mymangareader.core.database.migrations.Migration_4_5
        val MIGRATION_5_6 = com.mymangareader.core.database.migrations.Migration_5_6
        val MIGRATION_6_7 = com.mymangareader.core.database.migrations.Migration_6_7
        val MIGRATION_7_8 = com.mymangareader.core.database.migrations.Migration_7_8
        val MIGRATION_8_9 = com.mymangareader.core.database.migrations.Migration_8_9
        val MIGRATION_9_8 = com.mymangareader.core.database.migrations.Migration_9_8
        val MIGRATION_9_10 = com.mymangareader.core.database.migrations.Migration_9_10
        val MIGRATION_10_9 = com.mymangareader.core.database.migrations.Migration_10_9
        val MIGRATION_10_11 = com.mymangareader.core.database.migrations.Migration_10_11
        val MIGRATION_11_10 = com.mymangareader.core.database.migrations.Migration_11_10
        val MIGRATION_11_12 = com.mymangareader.core.database.migrations.Migration_11_12
        val MIGRATION_12_11 = com.mymangareader.core.database.migrations.Migration_12_11
        val MIGRATION_12_13 = com.mymangareader.core.database.migrations.Migration_12_13
        val MIGRATION_13_12 = com.mymangareader.core.database.migrations.Migration_13_12
        val MIGRATION_13_14 = com.mymangareader.core.database.migrations.Migration_13_14
        val MIGRATION_14_13 = com.mymangareader.core.database.migrations.Migration_14_13
        val MIGRATION_14_15 = com.mymangareader.core.database.migrations.Migration_14_15
        val MIGRATION_15_14 = com.mymangareader.core.database.migrations.Migration_15_14
        val MIGRATION_15_16 = com.mymangareader.core.database.migrations.Migration_15_16
        val MIGRATION_16_15 = com.mymangareader.core.database.migrations.Migration_16_15
        val MIGRATION_16_17 = com.mymangareader.core.database.migrations.Migration_16_17
        val MIGRATION_17_16 = com.mymangareader.core.database.migrations.Migration_17_16
        val MIGRATION_17_18 = com.mymangareader.core.database.migrations.Migration_17_18
        val MIGRATION_18_17 = com.mymangareader.core.database.migrations.Migration_18_17
        val MIGRATION_18_19 = com.mymangareader.core.database.migrations.Migration_18_19
        val MIGRATION_19_18 = com.mymangareader.core.database.migrations.Migration_19_18
    }
}
