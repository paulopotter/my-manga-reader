package com.mymangareader

import com.facebook.react.bridge.ReactApplicationContext
import com.mymangareader.core.database.FollowedSeriesDao
import com.mymangareader.core.database.FollowedSeriesEntity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.mockito.kotlin.any
import org.mockito.kotlin.argumentCaptor
import org.mockito.kotlin.eq
import org.mockito.kotlin.mock
import org.mockito.kotlin.verifyBlocking
import org.mockito.kotlin.wheneverBlocking

// getAll/getAllIds build a WritableArray, which needs the native reactnativejni lib — only the
// methods that resolve plain values are covered here (see CacheBridgeModuleTest for the limitation).
class FollowedSeriesBridgeModuleTest {
    private val dao = mock<FollowedSeriesDao>()
    private val module = FollowedSeriesBridgeModule(dao, mock<ReactApplicationContext>())

    @Test
    fun `confirmSynced resolve true quando a linha comparada ainda e a mesma`() {
        wheneverBlocking { dao.confirmSynced(eq("1"), eq(5L), eq(7L), any()) }.thenReturn(1)
        val promise = FakePromise()

        module.confirmSynced("1", 5.0, 7.0, promise)

        promise.awaitResolved()
        assertEquals(true, promise.resolvedValue)
    }

    @Test
    fun `unfollowFromRemote resolve false quando a linha mudou`() {
        wheneverBlocking { dao.unfollowIfUnchanged("1", 5L) }.thenReturn(0)
        val promise = FakePromise()

        module.unfollowFromRemote("1", 5.0, promise)

        promise.awaitResolved()
        assertEquals(false, promise.resolvedValue)
    }

    @Test
    fun `followFromRemote grava o favorito ja confirmado e resolve null`() {
        val promise = FakePromise()

        module.followFromRemote("1", 5.0, promise)

        promise.awaitResolved()
        assertNull(promise.resolvedValue)
        val saved = argumentCaptor<FollowedSeriesEntity>()
        verifyBlocking(dao) { follow(saved.capture()) }
        assertEquals("1", saved.firstValue.seriesId)
        assertEquals(5L, saved.firstValue.followedAtMs)
        assertTrue(saved.firstValue.syncedAtMs != null)
    }
}
