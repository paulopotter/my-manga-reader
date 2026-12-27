package com.mymangareader.notifications

import com.mymangareader.server.plugins.PluginChapter
import com.mymangareader.tools.datetime.parseIsoUtcToEpochMs

// How far apart two chapters can have been added and still count as the same arrival. Wide enough for a
// server scan of a long batch, short enough to tell today's release from yesterday's.
private const val SAME_ARRIVAL_WINDOW_MS = 60 * 60 * 1000L

// Where the reader is in one series, from the chapters its server lists. Specials and chapters with no
// number of their own have no position and are ignored.
internal class ReadingPosition(
    listed: List<PluginChapter>,
) {
    // More than one chapter under the same position = the same chapter in more than one file.
    private val byPosition: Map<Double, List<PluginChapter>> =
        listed
            .mapNotNull { chapter -> chapter.position()?.let { it to chapter } }
            .groupBy({ it.first }, { it.second })

    private val lastOpened: Double? = byPosition.filterValues { chapters -> chapters.any { it.isOpened() } }.keys.maxOrNull()

    fun isCaughtUp(): Boolean = byPosition.values.all { chapters -> chapters.any { it.isRead() } }

    // The one of [candidates] the reader is ready to open next, or null. It has not been opened, nothing
    // after it has been opened either (the reader is not already past it), and the chapter right before
    // it is read (or there is none). [candidates] may hold chapters the server does not list yet.
    fun nextAmong(candidates: Collection<Double>): Double? {
        val positions = (byPosition.keys + candidates).sorted()
        return candidates.sorted().firstOrNull { candidate ->
            val previous = positions.lastOrNull { it < candidate }
            val isPastLastOpened = lastOpened == null || candidate > lastOpened
            isPastLastOpened && (previous == null || byPosition[previous].orEmpty().any { it.isRead() })
        }
    }

    // Same question over the chapters the server added last, for an event that does not name them. A
    // chapter with no date is taken as recent.
    fun nextAmongLatestArrivals(): PluginChapter? {
        val newest =
            byPosition.values
                .flatten()
                .mapNotNull { it.createdAtMs() }
                .maxOrNull()
        val arrivals =
            byPosition.filterValues { chapters ->
                chapters.any { chapter -> newest == null || (chapter.createdAtMs() ?: newest) >= newest - SAME_ARRIVAL_WINDOW_MS }
            }
        return nextAmong(arrivals.keys)?.let { arrivals[it]?.firstOrNull() }
    }
}

// Where the chapter sits in the series. Null for a special and for a chapter with no number of its own (a
// provider marks those with a negative one).
internal fun PluginChapter.position(): Double? = if (isSpecial == true) null else (decimalNumber ?: number?.toDoubleOrNull())?.takeIf { it >= 0 }

// A provider's "never" is year 1, a negative epoch.
private fun PluginChapter.createdAtMs(): Long? = parseIsoUtcToEpochMs(createdUtc)?.takeIf { it > 0 }

private fun PluginChapter.isOpened(): Boolean = (pagesRead ?: 0) > 0

// Unknown progress counts as read: a notification is never lost to missing information.
private fun PluginChapter.isRead(): Boolean {
    val total = pageCount ?: return true
    val read = pagesRead ?: return true
    return read > 0 && read >= total
}
