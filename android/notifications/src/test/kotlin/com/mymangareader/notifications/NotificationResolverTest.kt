package com.mymangareader.notifications

import com.mymangareader.cache.Cache
import com.mymangareader.core.database.BffMatchEntity
import com.mymangareader.core.database.FollowedSeriesDao
import com.mymangareader.core.database.FollowedSeriesEntity
import com.mymangareader.core.database.ServerGroupEntity
import com.mymangareader.core.database.ServerUrlEntity
import com.mymangareader.notifications.plugins.RawNotificationEvent
import com.mymangareader.preferences.Preferences
import com.mymangareader.server.Server
import com.mymangareader.server.plugins.PluginSerial
import com.mymangareader.tools.network.ActiveUrlSelector
import com.mymangareader.tools.network.RequestTool
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.runTest
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

// ── Fakes specific to this test (ServerGroupDao/ServerUrlDao/CacheDao/ServerPlugin fakes and
// fakeSerial/fakeRegistration live in ServerTestFakes.kt, shared with NotificationGroupResolverTest) ──

private class FakeFollowedSeriesDao : FollowedSeriesDao {
    private val ids = mutableSetOf<String>()

    override suspend fun getAllIds(): List<String> = ids.toList()

    override fun observeAllIds(): Flow<List<String>> = MutableStateFlow(ids.toList())

    override suspend fun isFollowed(seriesId: String): Boolean = seriesId in ids

    override suspend fun follow(entity: FollowedSeriesEntity) {
        ids += entity.seriesId
    }

    override suspend fun unfollow(seriesId: String) {
        ids -= seriesId
    }

    override suspend fun getAll(): List<FollowedSeriesEntity> = emptyList()

    override suspend fun confirmSynced(
        seriesId: String,
        expectedFollowedAtMs: Long,
        followedAtMs: Long,
        syncedAtMs: Long,
    ): Int = 0

    override suspend fun unfollowIfUnchanged(
        seriesId: String,
        expectedFollowedAtMs: Long,
    ): Int = 0
}

// FakePreferenceDao lives in NotificationTestFakes.kt, shared across this module's tests.

// ── Tests ──────────────────────────────────────────────────────────────────

class NotificationResolverTest {
    private lateinit var mockServer: MockWebServer
    private lateinit var followedSeriesDao: FakeFollowedSeriesDao
    private lateinit var bffMatchDao: FakeBffMatchDao
    private lateinit var preferences: Preferences
    private var channelEnabled = true
    private lateinit var resolver: NotificationResolver

    private suspend fun activateGroup(
        server: Server,
        groupDao: FakeServerGroupDao,
        urlDao: FakeServerUrlDao,
    ) {
        val group = ServerGroupEntity(id = "g1", name = "Test", providerId = "fake", credentialsJson = "{}", healthCheckPath = "/health")
        groupDao.upsert(group)
        urlDao.upsert(ServerUrlEntity(id = "u1", groupId = "g1", url = mockServer.url("/").toString().trimEnd('/'), timeoutMs = 5_000, priority = 0))
        mockServer.enqueue(MockResponse().setResponseCode(200).setBody("OK"))
        server.setActiveGroup("g1")
    }

    private suspend fun buildResolver(
        serials: List<PluginSerial> = listOf(fakeSerial("1", "One Piece")),
        chapters: List<com.mymangareader.server.plugins.PluginChapter> = emptyList(),
        chaptersFailure: Exception? = null,
    ): NotificationResolver {
        val groupDao = FakeServerGroupDao()
        val urlDao = FakeServerUrlDao()
        val cache = Cache(FakeCacheDao())
        val server =
            Server(
                groupDao,
                urlDao,
                mapOf("fake" to fakeRegistration(serials, chapters, chaptersFailure)),
                ActiveUrlSelector(OkHttpClient(), cache),
                RequestTool(OkHttpClient()),
            )
        activateGroup(server, groupDao, urlDao)
        followedSeriesDao = FakeFollowedSeriesDao()
        bffMatchDao = FakeBffMatchDao()
        preferences = Preferences(FakePreferenceDao())
        channelEnabled = true
        return NotificationResolver(server, followedSeriesDao, bffMatchDao, preferences, NotificationChannelState { channelEnabled })
    }

    @Before
    fun setUp() {
        mockServer = MockWebServer()
        mockServer.start()
    }

    @After
    fun tearDown() {
        mockServer.shutdown()
    }

    // ── resolve ──

    @Test
    fun `resolve com seriesId presente pula a busca por nome`() =
        runTest {
            resolver = buildResolver(serials = emptyList())

            val resolved =
                resolver.resolve(
                    RawNotificationEvent(seriesId = "42", seriesName = "Anything", chapterIds = null, chapterNumbers = null, detectedAtMs = 1_000L),
                )

            assertEquals("42", resolved?.seriesId)
        }

    @Test
    fun `resolve por seriesName com exatamente 1 match resolve`() =
        runTest {
            resolver = buildResolver(serials = listOf(fakeSerial("1", "One Piece")))
            mockServer.enqueue(MockResponse().setResponseCode(200).setBody("[]"))

            val resolved =
                resolver.resolve(
                    RawNotificationEvent(seriesId = null, seriesName = "One Piece", chapterIds = null, chapterNumbers = null, detectedAtMs = 1_000L),
                )

            assertEquals("1", resolved?.seriesId)
        }

    @Test
    fun `resolve por seriesName com zero matches descarta o evento`() =
        runTest {
            resolver = buildResolver(serials = listOf(fakeSerial("1", "One Piece")))
            mockServer.enqueue(MockResponse().setResponseCode(200).setBody("[]"))

            val resolved =
                resolver.resolve(
                    RawNotificationEvent(seriesId = null, seriesName = "Missing", chapterIds = null, chapterNumbers = null, detectedAtMs = 1_000L),
                )

            assertNull(resolved)
        }

    @Test
    fun `resolve por seriesName com mais de 1 match descarta o evento`() =
        runTest {
            resolver = buildResolver(serials = listOf(fakeSerial("1", "Dup"), fakeSerial("2", "Dup")))
            mockServer.enqueue(MockResponse().setResponseCode(200).setBody("[]"))

            val resolved =
                resolver.resolve(
                    RawNotificationEvent(seriesId = null, seriesName = "Dup", chapterIds = null, chapterNumbers = null, detectedAtMs = 1_000L),
                )

            assertNull(resolved)
        }

    @Test
    fun `resolve com seriesId ausente mas slug com match usa o seriesId do BffMatchDao, sem consultar seriesName`() =
        runTest {
            resolver = buildResolver(serials = emptyList())
            bffMatchDao.insertAll(
                listOf(
                    BffMatchEntity(
                        seriesId = "7",
                        slug = "one-piece",
                        status = "matched",
                        downloadedChapters = null,
                        totalChapters = null,
                        latestChapterLabel = null,
                        hasErrors = false,
                        updatedAtLocalMs = 0L,
                    ),
                ),
            )

            val resolved =
                resolver.resolve(
                    RawNotificationEvent(seriesId = null, seriesName = "Anything", slug = "one-piece", chapterIds = null, chapterNumbers = null, detectedAtMs = 1_000L),
                )

            assertEquals("7", resolved?.seriesId)
        }

    @Test
    fun `resolve com slug sem match no BffMatchDao cai para a busca por seriesName`() =
        runTest {
            resolver = buildResolver(serials = listOf(fakeSerial("1", "One Piece")))
            mockServer.enqueue(MockResponse().setResponseCode(200).setBody("[]"))

            val resolved =
                resolver.resolve(
                    RawNotificationEvent(seriesId = null, seriesName = "One Piece", slug = "unknown-slug", chapterIds = null, chapterNumbers = null, detectedAtMs = 1_000L),
                )

            assertEquals("1", resolved?.seriesId)
        }

    @Test
    fun `resolve com seriesId presente ignora slug, mesmo que o slug tenha match diferente`() =
        runTest {
            resolver = buildResolver(serials = emptyList())
            bffMatchDao.insertAll(
                listOf(
                    BffMatchEntity(
                        seriesId = "7",
                        slug = "one-piece",
                        status = "matched",
                        downloadedChapters = null,
                        totalChapters = null,
                        latestChapterLabel = null,
                        hasErrors = false,
                        updatedAtLocalMs = 0L,
                    ),
                ),
            )

            val resolved =
                resolver.resolve(
                    RawNotificationEvent(seriesId = "42", seriesName = "Anything", slug = "one-piece", chapterIds = null, chapterNumbers = null, detectedAtMs = 1_000L),
                )

            assertEquals("42", resolved?.seriesId)
        }

    // ── shouldNotify ──

    private fun resolvedEvent(seriesId: String = "1") = ResolvedSeriesEvent(seriesId = seriesId, seriesName = "One Piece", chapterIds = null, chapterNumbers = null, detectedAtMs = 1_000L)

    @Test
    fun `shouldNotify e false quando o canal esta desabilitado, mesmo com scopeAll true`() =
        runTest {
            resolver = buildResolver()
            channelEnabled = false
            preferences.put("scopeAll", "true", domain = "notifications")

            assertFalse(resolver.shouldNotify(resolvedEvent()))
        }

    @Test
    fun `shouldNotify e true quando o canal esta habilitado e scopeAll true, independente de Following`() =
        runTest {
            resolver = buildResolver()
            preferences.put("scopeAll", "true", domain = "notifications")

            assertTrue(resolver.shouldNotify(resolvedEvent()))
        }

    @Test
    fun `shouldNotify e true quando o canal esta habilitado e scopeFollowedOnly true e a serie esta seguida`() =
        runTest {
            resolver = buildResolver()
            followedSeriesDao.follow(FollowedSeriesEntity(seriesId = "1", followedAtMs = 0))
            preferences.put("scopeFollowedOnly", "true", domain = "notifications")

            assertTrue(resolver.shouldNotify(resolvedEvent(seriesId = "1")))
        }

    @Test
    fun `shouldNotify e false quando scopeFollowedOnly true mas a serie nao esta seguida`() =
        runTest {
            resolver = buildResolver()
            preferences.put("scopeFollowedOnly", "true", domain = "notifications")

            assertFalse(resolver.shouldNotify(resolvedEvent(seriesId = "1")))
        }

    @Test
    fun `shouldNotify e false quando o canal esta habilitado mas nenhum scope esta ligado`() =
        runTest {
            resolver = buildResolver()

            assertFalse(resolver.shouldNotify(resolvedEvent()))
        }

    @Test
    fun `shouldNotify e true quando os dois scopes estao true, tratado como notificar tudo`() =
        runTest {
            resolver = buildResolver()
            preferences.put("scopeAll", "true", domain = "notifications")
            preferences.put("scopeFollowedOnly", "true", domain = "notifications")

            assertTrue(resolver.shouldNotify(resolvedEvent()))
        }

    // ── relevantNews ──

    private fun event(
        numbers: List<String>?,
        ids: List<String>? = null,
    ) = ResolvedSeriesEvent(seriesId = "1", seriesName = "One Piece", chapterIds = ids, chapterNumbers = numbers, detectedAtMs = 1_000L)

    private suspend fun assertWhole(event: ResolvedSeriesEvent) = assertEquals(event, resolver.relevantNews(event))

    @Test
    fun `relevantNews aceita o capitulo logo depois do ultimo lido`() =
        runTest {
            resolver = buildResolver(chapters = fakeChapters(1, 41, readUpTo = 40))
            assertWhole(event(numbers = listOf("41"), ids = listOf("c41")))
        }

    @Test
    fun `relevantNews rejeita capitulo novo quando ainda ha capitulo anterior por ler`() =
        runTest {
            resolver = buildResolver(chapters = fakeChapters(1, 41, readUpTo = 39))
            assertNull(resolver.relevantNews(event(numbers = listOf("41"), ids = listOf("c41"))))
        }

    @Test
    fun `relevantNews rejeita quando o capitulo anterior esta so comecado`() =
        runTest {
            resolver = buildResolver(chapters = fakeChapters(1, 39, readUpTo = 39) + fakeChapter("c40", "40", pagesRead = 9) + fakeChapter("c41", "41"))
            assertNull(resolver.relevantNews(event(numbers = listOf("41"), ids = listOf("c41"))))
        }

    @Test
    fun `relevantNews mantem o lote inteiro quando o proximo esta nele, em qualquer ordem`() =
        runTest {
            resolver = buildResolver(chapters = fakeChapters(1, 103, readUpTo = 100))
            assertWhole(event(numbers = listOf("103", "101", "102"), ids = listOf("c103", "c101", "c102")))
            assertNull(resolver.relevantNews(event(numbers = listOf("102", "103"), ids = listOf("c102", "c103"))))
        }

    @Test
    fun `relevantNews so aceita capitulo que preenche buraco se a leitura parou nele`() =
        runTest {
            val gap = event(numbers = listOf("25"), ids = listOf("c25"))
            resolver = buildResolver(chapters = fakeChapters(1, 100, readUpTo = 24))
            assertWhole(gap)

            resolver = buildResolver(chapters = fakeChapters(1, 24, readUpTo = 24) + fakeChapter("c25", "25") + fakeChapters(26, 100, readUpTo = 100))
            assertNull(resolver.relevantNews(gap))
        }

    @Test
    fun `relevantNews rejeita capitulo que ja foi lido`() =
        runTest {
            resolver = buildResolver(chapters = fakeChapters(1, 41, readUpTo = 41))
            assertNull(resolver.relevantNews(event(numbers = listOf("41"), ids = listOf("c41"))))
        }

    @Test
    fun `relevantNews de obra nunca aberta aceita so o primeiro capitulo`() =
        runTest {
            resolver = buildResolver(chapters = fakeChapters(1, 5, readUpTo = 0))
            assertWhole(event(numbers = listOf("1"), ids = listOf("c1")))
            assertNull(resolver.relevantNews(event(numbers = listOf("5"), ids = listOf("c5"))))
        }

    @Test
    fun `relevantNews funciona quando o servidor ainda nao lista o capitulo anunciado`() =
        runTest {
            resolver = buildResolver(chapters = fakeChapters(1, 40, readUpTo = 40))
            assertWhole(event(numbers = listOf("41", "42"), ids = listOf("c41", "c42")))
            assertNull(resolver.relevantNews(event(numbers = listOf("39"), ids = listOf("c39x"))))
        }

    @Test
    fun `relevantNews acha o capitulo so pelo id ou so pelo numero`() =
        runTest {
            resolver = buildResolver(chapters = fakeChapters(1, 42, readUpTo = 40))
            assertWhole(event(numbers = listOf("41")))
            assertWhole(event(numbers = null, ids = listOf("c41")))
            assertNull(resolver.relevantNews(event(numbers = null, ids = listOf("c42"))))
        }

    @Test
    fun `relevantNews ignora especiais e capitulos sem numero proprio ao achar o anterior`() =
        runTest {
            resolver =
                buildResolver(
                    chapters =
                        listOf(
                            fakeChapter("v1", "-100000"),
                            fakeChapter("c10", "10", pagesRead = 10),
                            fakeChapter("s1", "10.5", isSpecial = true),
                            fakeChapter("c11", "11"),
                        ),
                )
            assertWhole(event(numbers = listOf("11"), ids = listOf("c11")))
        }

    @Test
    fun `relevantNews considera lido o anterior com progresso desconhecido`() =
        runTest {
            resolver = buildResolver(chapters = listOf(fakeChapter("c10", "10", pagesRead = null), fakeChapter("c11", "11")))
            assertWhole(event(numbers = listOf("11"), ids = listOf("c11")))
        }

    @Test
    fun `relevantNews aceita especial e capitulo sem numero, que nao tem posicao na obra`() =
        runTest {
            resolver = buildResolver(chapters = fakeChapters(1, 100, readUpTo = 10) + fakeChapter("s1", "Extra", isSpecial = true))
            assertWhole(event(numbers = listOf("Extra")))
            assertWhole(event(numbers = listOf("Extra"), ids = listOf("s1")))
        }

    @Test
    fun `relevantNews devolve o evento intacto quando o servidor nao consegue listar os capitulos`() =
        runTest {
            resolver = buildResolver(chaptersFailure = IllegalStateException("offline"))
            assertWhole(event(numbers = listOf("25", "26"), ids = listOf("c25", "c26")))
            assertWhole(event(numbers = null))
        }

    @Test
    fun `relevantNews com a opcao desligada aceita qualquer novidade`() =
        runTest {
            resolver = buildResolver(chapters = fakeChapters(1, 99, readUpTo = 10, createdUtc = OLD) + fakeChapter("c100", "100", createdUtc = RECENT))
            preferences.put("onlyNextChapter", "false", domain = "notifications")
            assertWhole(event(numbers = listOf("100"), ids = listOf("c100")))
            assertWhole(event(numbers = null))
        }

    @Test
    fun `relevantNews sem capitulos no evento anuncia o proximo se ele estiver entre os que acabaram de chegar`() =
        runTest {
            val chapters = fakeChapters(1, 100, readUpTo = 100, createdUtc = OLD) + fakeChapters(101, 103, readUpTo = 100, createdUtc = RECENT)
            val expected = event(numbers = listOf("101"), ids = listOf("c101"))
            resolver = buildResolver(chapters = chapters)
            assertEquals(expected, resolver.relevantNews(event(numbers = null)))

            preferences.put("onlyNextChapter", "false", domain = "notifications")
            assertEquals(expected, resolver.relevantNews(event(numbers = null)))
        }

    @Test
    fun `relevantNews sem capitulos no evento nao anuncia um proximo que ja estava la`() =
        runTest {
            resolver = buildResolver(chapters = fakeChapters(1, 100, readUpTo = 60, createdUtc = OLD) + fakeChapter("c101", "101", createdUtc = RECENT))
            assertNull(resolver.relevantNews(event(numbers = null)))
            assertNull(resolver.relevantNews(event(numbers = emptyList(), ids = emptyList())))
        }

    @Test
    fun `relevantNews sem capitulos no evento e com tudo lido devolve o evento, o servidor ainda nao listou o novo`() =
        runTest {
            resolver = buildResolver(chapters = fakeChapters(1, 100, readUpTo = 100, createdUtc = OLD))
            assertWhole(event(numbers = null))
        }

    private companion object {
        const val OLD = "2026-12-01T10:00:00"
        const val RECENT = "2026-12-27T10:00:00"
    }
}
