package com.mymangareader.core.database.migrations

import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase

// Favorites start syncing with the enrichment server: followed_series gains the moment that server
// confirmed each one. Every existing favorite keeps its row and starts as null (not sent yet), which
// is what makes the first sync send it instead of reading the server's silence as "not a favorite".
val Migration_18_19 =
    object : Migration(18, 19) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL("ALTER TABLE followed_series ADD COLUMN syncedAtMs INTEGER")
        }
    }

// Same portable copy-drop-rename as Migration_17_16 — no DROP COLUMN across the SQLite versions this
// app targets. The favorites themselves survive; only the sync mark is lost.
val Migration_19_18 =
    object : Migration(19, 18) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL(
                """
                CREATE TABLE followed_series_old (
                    `seriesId` TEXT NOT NULL,
                    `followedAtMs` INTEGER NOT NULL,
                    PRIMARY KEY(`seriesId`)
                )
                """.trimIndent(),
            )
            db.execSQL(
                "INSERT INTO followed_series_old (seriesId, followedAtMs) SELECT seriesId, followedAtMs FROM followed_series",
            )
            db.execSQL("DROP TABLE followed_series")
            db.execSQL("ALTER TABLE followed_series_old RENAME TO followed_series")
        }
    }
