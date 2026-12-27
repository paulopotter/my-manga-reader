package com.mymangareader

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.mymangareader.notifications.NewNotificationGroup
import com.mymangareader.notifications.NewNotificationUrl
import com.mymangareader.notifications.NotificationConnectionGate
import com.mymangareader.notifications.NotificationGroupResolver
import com.mymangareader.notifications.NotificationPreferenceKeys
import com.mymangareader.notifications.Notifications
import com.mymangareader.preferences.Preferences
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

private const val EVENT_NEW_NOTIFICATION_RECEIVED = "newNotificationReceived"
private const val EVENT_UNREAD_COUNT_CHANGED = "unreadCountChanged"
private const val EVENT_CONNECTION_STATUS_CHANGED = "connectionStatusChanged"

/**
 * RN bridge for `:notifications` — groups/URL CRUD, the channel-backed enabled state, scope/
 * grouping/retention preferences, and history CRUD. Every group/toggle write re-evaluates
 * [NotificationConnectionGate.shouldConnect] and starts/stops [NotificationConnectionService]
 * accordingly — the one place that decision is made from the RN-writable side (the service itself
 * never polls for this, per Task 006's own design).
 *
 * Never adds business logic of its own: every decision belongs in `Notifications`/
 * `NotificationChannelSync`/`Preferences`, this only translates their results to/from the RN
 * bridge shape — same discipline as every other `*BridgeModule` in this codebase. Constructed by
 * hand in `AppReactPackage` (same idiom as `ExternalMetadataBridgeModule`/`ServerBridgeModule`),
 * not `@Inject`ed directly — `AppReactPackage` itself is what Hilt injects into.
 */
class NotificationsBridgeModule(
    private val notifications: Notifications,
    private val preferences: Preferences,
    private val notificationChannelSync: NotificationChannelSync,
    private val connectionGate: NotificationConnectionGate,
    private val groupResolver: NotificationGroupResolver,
    context: ReactApplicationContext,
) : ReactContextBaseJavaModule(context) {
    override fun getName(): String = "NotificationsBridgeModule"

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    // ── channel-backed enabled state ─────────────────────────────────────

    @ReactMethod
    fun isChannelEnabled(promise: Promise) {
        runCatching { notificationChannelSync.isEnabled() }.resolveOrReject(promise, "IS_CHANNEL_ENABLED_ERROR")
    }

    @ReactMethod
    fun openChannelSettings(promise: Promise) {
        runCatching { notificationChannelSync.openChannelSettings() }.resolveOrReject(promise, "OPEN_CHANNEL_SETTINGS_ERROR")
    }

    // ── groups ────────────────────────────────────────────────────────────

    @ReactMethod
    fun listGroups(promise: Promise) {
        scope.launch {
            runCatching { notifications.groups.list() }.resolveOrReject(promise, "LIST_GROUPS_ERROR") { it.toGroupsWritableArray() }
        }
    }

    @ReactMethod
    fun listGroupUrls(
        groupId: String,
        promise: Promise,
    ) {
        scope.launch {
            runCatching { notifications.group(groupId).getUrls() }.resolveOrReject(promise, "LIST_GROUP_URLS_ERROR") { it.toUrlsWritableArray() }
        }
    }

    @ReactMethod
    fun addGroup(
        name: String,
        providerId: String,
        topic: String,
        linkedServerGroupId: String?,
        promise: Promise,
    ) {
        scope.launch {
            runCatching { notifications.groups.add(NewNotificationGroup(name, providerId, topic, linkedServerGroupId)) }
                .onSuccess { reevaluateConnection() }
                .resolveOrReject(promise, "ADD_GROUP_ERROR") { it.toWritableMap() }
        }
    }

    @ReactMethod
    fun updateGroup(
        groupId: String,
        name: String?,
        topic: String?,
        linkedServerGroupId: String?,
        promise: Promise,
    ) {
        scope.launch {
            runCatching { notifications.groups.update(groupId, name, topic, linkedServerGroupId) }
                .onSuccess { reevaluateConnection() }
                .resolveOrReject(promise, "UPDATE_GROUP_ERROR") { it.toWritableMap() }
        }
    }

    @ReactMethod
    fun removeGroup(
        groupId: String,
        promise: Promise,
    ) {
        scope.launch {
            runCatching { notifications.groups.remove(groupId) }
                .onSuccess { reevaluateConnection() }
                .resolveOrReject(promise, "REMOVE_GROUP_ERROR")
        }
    }

    @ReactMethod
    fun addGroupUrl(
        groupId: String,
        url: String,
        timeoutMs: Int,
        priority: Int,
        linkedServerUrlId: String?,
        promise: Promise,
    ) {
        scope.launch {
            runCatching { notifications.group(groupId).addUrl(NewNotificationUrl(url, timeoutMs, priority, linkedServerUrlId)) }
                .onSuccess { reevaluateConnection() }
                .resolveOrReject(promise, "ADD_GROUP_URL_ERROR") { it.toWritableMap() }
        }
    }

    @ReactMethod
    fun updateGroupUrl(
        groupId: String,
        urlId: String,
        url: String?,
        timeoutMs: Double,
        priority: Double,
        linkedServerUrlId: String?,
        promise: Promise,
    ) {
        scope.launch {
            runCatching {
                notifications.group(groupId).updateUrl(
                    urlId = urlId,
                    url = url,
                    timeoutMs = timeoutMs.takeIf { it >= 0 }?.toInt(),
                    priority = priority.takeIf { it >= 0 }?.toInt(),
                    linkedServerUrlId = linkedServerUrlId,
                )
            }.onSuccess { reevaluateConnection() }
                .resolveOrReject(promise, "UPDATE_GROUP_URL_ERROR") { it.toWritableMap() }
        }
    }

    @ReactMethod
    fun removeGroupUrl(
        groupId: String,
        urlId: String,
        promise: Promise,
    ) {
        scope.launch {
            runCatching { notifications.group(groupId).removeUrl(urlId) }
                .onSuccess { reevaluateConnection() }
                .resolveOrReject(promise, "REMOVE_GROUP_URL_ERROR")
        }
    }

    @ReactMethod
    fun testGroupUrl(
        groupId: String,
        url: String,
        promise: Promise,
    ) {
        scope.launch {
            runCatching { notifications.group(groupId).testUrl(url) }
                .resolveOrReject(promise, "TEST_GROUP_URL_ERROR") { it.toWritableMap() }
        }
    }

    @ReactMethod
    fun getActiveGroupUrl(promise: Promise) {
        scope.launch {
            runCatching { groupResolver.resolveActiveGroupUrlId() }
                .resolveOrReject(promise, "GET_ACTIVE_GROUP_URL_ERROR") { it?.toActiveGroupUrlWritableMap() }
        }
    }

    // Point-in-time read of the foreground service's own connection status — the same value the
    // "connectionStatusChanged" event carries whenever it changes, for a caller that just wants
    // the current value on mount without waiting for the next change.
    @ReactMethod
    fun getConnectionStatus(promise: Promise) {
        runCatching { NotificationConnectionService.status.value }
            .resolveOrReject(promise, "GET_CONNECTION_STATUS_ERROR") { it.name.lowercase() }
    }

    @ReactMethod
    fun testGroupConnection(
        groupId: String,
        promise: Promise,
    ) {
        scope.launch {
            runCatching { notifications.group(groupId).validateUrls() }
                .resolveOrReject(promise, "TEST_GROUP_CONNECTION_ERROR") { it.toWritableMap() }
        }
    }

    // ── scope/grouping/retention preferences ─────────────────────────────

    @ReactMethod
    fun getScopeAll(promise: Promise) {
        scope.launch {
            runCatching { readBooleanFlag(NotificationPreferenceKeys.SCOPE_ALL) }.resolveOrReject(promise, "GET_SCOPE_ALL_ERROR")
        }
    }

    @ReactMethod
    fun setScopeAll(
        enabled: Boolean,
        promise: Promise,
    ) {
        scope.launch {
            runCatching { writeBooleanFlag(NotificationPreferenceKeys.SCOPE_ALL, enabled) }.resolveOrReject(promise, "SET_SCOPE_ALL_ERROR")
        }
    }

    @ReactMethod
    fun getScopeFollowedOnly(promise: Promise) {
        scope.launch {
            runCatching { readBooleanFlag(NotificationPreferenceKeys.SCOPE_FOLLOWED_ONLY) }
                .resolveOrReject(promise, "GET_SCOPE_FOLLOWED_ONLY_ERROR")
        }
    }

    @ReactMethod
    fun setScopeFollowedOnly(
        enabled: Boolean,
        promise: Promise,
    ) {
        scope.launch {
            runCatching { writeBooleanFlag(NotificationPreferenceKeys.SCOPE_FOLLOWED_ONLY, enabled) }
                .resolveOrReject(promise, "SET_SCOPE_FOLLOWED_ONLY_ERROR")
        }
    }

    // On unless explicitly turned off (see NotificationPreferenceKeys.ONLY_NEXT_CHAPTER).
    @ReactMethod
    fun getOnlyNextChapter(promise: Promise) {
        scope.launch {
            runCatching { preferences.get(NotificationPreferenceKeys.ONLY_NEXT_CHAPTER)?.value != "false" }
                .resolveOrReject(promise, "GET_ONLY_NEXT_CHAPTER_ERROR")
        }
    }

    @ReactMethod
    fun setOnlyNextChapter(
        enabled: Boolean,
        promise: Promise,
    ) {
        scope.launch {
            runCatching { writeBooleanFlag(NotificationPreferenceKeys.ONLY_NEXT_CHAPTER, enabled) }
                .resolveOrReject(promise, "SET_ONLY_NEXT_CHAPTER_ERROR")
        }
    }

    @ReactMethod
    fun getGroupAcrossSeries(promise: Promise) {
        scope.launch {
            runCatching { readBooleanFlag(NotificationPreferenceKeys.GROUP_ACROSS_SERIES) }
                .resolveOrReject(promise, "GET_GROUP_ACROSS_SERIES_ERROR")
        }
    }

    @ReactMethod
    fun setGroupAcrossSeries(
        enabled: Boolean,
        promise: Promise,
    ) {
        scope.launch {
            runCatching { writeBooleanFlag(NotificationPreferenceKeys.GROUP_ACROSS_SERIES, enabled) }
                .resolveOrReject(promise, "SET_GROUP_ACROSS_SERIES_ERROR")
        }
    }

    @ReactMethod
    fun getCollapseSerialChaptersNotification(promise: Promise) {
        scope.launch {
            runCatching { readBooleanFlag(NotificationPreferenceKeys.COLLAPSE_SERIAL_CHAPTERS_NOTIFICATION) }
                .resolveOrReject(promise, "GET_COLLAPSE_SERIAL_CHAPTERS_NOTIFICATION_ERROR")
        }
    }

    @ReactMethod
    fun setCollapseSerialChaptersNotification(
        enabled: Boolean,
        promise: Promise,
    ) {
        scope.launch {
            runCatching { writeBooleanFlag(NotificationPreferenceKeys.COLLAPSE_SERIAL_CHAPTERS_NOTIFICATION, enabled) }
                .resolveOrReject(promise, "SET_COLLAPSE_SERIAL_CHAPTERS_NOTIFICATION_ERROR")
        }
    }

    // Build-time only (COLLAPSE_WINDOW_MS, android/app/build.gradle.kts) — no setter, this is not
    // a user preference. Wrapped in a Promise (not a plain getter) for symmetry with every other
    // RN-facing read here, and so a future test double never needs to fake BuildConfig itself.
    @ReactMethod
    fun getCollapseWindowMs(promise: Promise) {
        promise.resolve(BuildConfig.COLLAPSE_WINDOW_MS.toDouble())
    }

    @ReactMethod
    fun getRetentionDays(promise: Promise) {
        scope.launch {
            runCatching { preferences.get(NotificationPreferenceKeys.RETENTION_DAYS)?.value?.toIntOrNull() }
                .resolveOrReject(promise, "GET_RETENTION_DAYS_ERROR")
        }
    }

    @ReactMethod
    fun setRetentionDays(
        days: Int,
        promise: Promise,
    ) {
        scope.launch {
            runCatching {
                preferences.put(NotificationPreferenceKeys.RETENTION_DAYS, days.toString(), domain = NotificationPreferenceKeys.DOMAIN)
                Unit
            }.resolveOrReject(promise, "SET_RETENTION_DAYS_ERROR")
        }
    }

    // ── history ───────────────────────────────────────────────────────────

    @ReactMethod
    fun listHistory(promise: Promise) {
        scope.launch {
            runCatching { notifications.history.listAll() }.resolveOrReject(promise, "LIST_HISTORY_ERROR") { it.toHistoryWritableArray() }
        }
    }

    @ReactMethod
    fun markHistoryRead(
        id: String,
        promise: Promise,
    ) {
        scope.launch {
            runCatching { notifications.history.markRead(id) }
                .onSuccess { emitUnreadCountChanged() }
                .resolveOrReject(promise, "MARK_HISTORY_READ_ERROR")
        }
    }

    @ReactMethod
    fun markHistoryUnread(
        id: String,
        promise: Promise,
    ) {
        scope.launch {
            runCatching { notifications.history.markUnread(id) }
                .onSuccess { emitUnreadCountChanged() }
                .resolveOrReject(promise, "MARK_HISTORY_UNREAD_ERROR")
        }
    }

    // Marking by correlation — RN reacts to a chapter/serial being opened and knows only that,
    // never which history row announced it (see Notifications.History's own doc).
    @ReactMethod
    fun markHistoryReadByChapter(
        seriesId: String,
        chapterId: String,
        promise: Promise,
    ) {
        scope.launch {
            runCatching { notifications.history.markReadByChapter(seriesId, chapterId) }
                .onSuccess { emitUnreadCountChanged() }
                .resolveOrReject(promise, "MARK_HISTORY_READ_BY_CHAPTER_ERROR")
        }
    }

    @ReactMethod
    fun markHistorySerialRead(
        seriesId: String,
        promise: Promise,
    ) {
        scope.launch {
            runCatching { notifications.history.markSerialRead(seriesId) }
                .onSuccess { emitUnreadCountChanged() }
                .resolveOrReject(promise, "MARK_HISTORY_SERIAL_READ_ERROR")
        }
    }

    @ReactMethod
    fun markAllHistoryRead(promise: Promise) {
        scope.launch {
            runCatching { notifications.history.markAllRead() }
                .onSuccess { emitUnreadCountChanged() }
                .resolveOrReject(promise, "MARK_ALL_HISTORY_READ_ERROR")
        }
    }

    @ReactMethod
    fun deleteHistoryItem(
        id: String,
        promise: Promise,
    ) {
        scope.launch {
            runCatching { notifications.history.delete(id) }
                .onSuccess { emitUnreadCountChanged() }
                .resolveOrReject(promise, "DELETE_HISTORY_ITEM_ERROR")
        }
    }

    @ReactMethod
    fun unreadCount(promise: Promise) {
        scope.launch {
            runCatching { notifications.history.countUnread() }.resolveOrReject(promise, "UNREAD_COUNT_ERROR")
        }
    }

    // ── RN event emitter contract ─────────────────────────────────────────

    @ReactMethod
    fun addListener(eventName: String) = Unit

    @ReactMethod
    fun removeListeners(count: Int) = Unit

    // ── helpers ───────────────────────────────────────────────────────────

    private suspend fun readBooleanFlag(key: String): Boolean = preferences.get(key)?.value == "true"

    private suspend fun writeBooleanFlag(
        key: String,
        enabled: Boolean,
    ) {
        preferences.put(key, enabled.toString(), domain = NotificationPreferenceKeys.DOMAIN)
    }

    private suspend fun reevaluateConnection() {
        if (connectionGate.shouldConnect()) {
            NotificationConnectionService.tryStart(reactApplicationContext)
        } else {
            NotificationConnectionService.stop(reactApplicationContext)
        }
    }

    private suspend fun emitUnreadCountChanged() {
        notifyUnreadCountChanged(notifications.history.countUnread())
    }

    companion object {
        private var instance: NotificationsBridgeModule? = null

        fun register(bridge: NotificationsBridgeModule) {
            instance = bridge
        }

        // Called by NotificationDisplay when the app is in foreground — no system-tray
        // notification is posted in that case, only history/badge is updated (README's "in-app
        // banner instead of the system tray while the app is open" rule) plus this event, which the
        // in-app notification toast reacts to. It carries the ids of the history rows just written
        // ({ historyIds: string[] }), so the toast reads exactly what arrived and never has to guess
        // from the whole history.
        fun notifyNewNotificationReceived(historyIds: List<String>) {
            val context = instance?.reactApplicationContext ?: return
            context.emitEvent(EVENT_NEW_NOTIFICATION_RECEIVED, newNotificationPayload(historyIds))
        }

        private fun newNotificationPayload(historyIds: List<String>) =
            Arguments.createMap().apply {
                putArray("historyIds", Arguments.fromList(historyIds))
            }

        fun notifyUnreadCountChanged(count: Int) {
            val context = instance?.reactApplicationContext ?: return
            context.emitEvent(EVENT_UNREAD_COUNT_CHANGED, count.toDouble())
        }

        // Called by NotificationConnectionService itself whenever its status changes, so the
        // config screen updates live (see README's "no polling" convention for native-origin
        // events) instead of needing a manual refresh to notice a dropped connection.
        fun notifyConnectionStatusChanged(status: NotificationServiceStatus) {
            val context = instance?.reactApplicationContext ?: return
            context.emitEvent(EVENT_CONNECTION_STATUS_CHANGED, status.name.lowercase())
        }
    }
}
