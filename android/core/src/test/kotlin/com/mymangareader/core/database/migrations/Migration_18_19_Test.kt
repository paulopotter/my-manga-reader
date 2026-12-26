package com.mymangareader.core.database.migrations

import androidx.room.testing.MigrationTestHelper
import androidx.sqlite.db.framework.FrameworkSQLiteOpenHelperFactory
import androidx.test.platform.app.InstrumentationRegistry
import com.mymangareader.core.database.AppDatabase
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

private const val TEST_DB = "migration-test-18-19"

@RunWith(RobolectricTestRunner::class)
class Migration_18_19_Test {
    @get:Rule
    val helper: MigrationTestHelper =
        MigrationTestHelper(
            InstrumentationRegistry.getInstrumentation(),
            AppDatabase::class.java,
            emptyList(),
            FrameworkSQLiteOpenHelperFactory(),
        )

    private fun createV18WithFavorites() {
        helper.createDatabase(TEST_DB, 18).use { db ->
            db.execSQL("INSERT INTO followed_series (seriesId, followedAtMs) VALUES ('10', 1000), ('20', 2000)")
        }
    }

    @Test
    fun `migra de v18 para v19 mantendo os favoritos, todos ainda nao enviados`() {
        createV18WithFavorites()

        val db = helper.runMigrationsAndValidate(TEST_DB, 19, true, AppDatabase.MIGRATION_18_19)

        db.query("SELECT seriesId, followedAtMs, syncedAtMs FROM followed_series ORDER BY seriesId").use { cursor ->
            assertEquals(2, cursor.count)
            cursor.moveToFirst()
            assertEquals("10", cursor.getString(0))
            assertEquals(1000L, cursor.getLong(1))
            assertTrue(cursor.isNull(2))
        }
    }

    @Test
    fun `downgrade de v19 para v18 mantem os favoritos`() {
        createV18WithFavorites()
        helper.runMigrationsAndValidate(TEST_DB, 19, true, AppDatabase.MIGRATION_18_19).close()

        val db = helper.runMigrationsAndValidate(TEST_DB, 18, true, AppDatabase.MIGRATION_19_18)

        db.query("SELECT seriesId, followedAtMs FROM followed_series ORDER BY seriesId").use { cursor ->
            assertEquals(2, cursor.count)
            cursor.moveToLast()
            assertEquals("20", cursor.getString(0))
            assertEquals(2000L, cursor.getLong(1))
        }
    }
}
