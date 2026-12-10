package spectron.kernel

import java.security.MessageDigest

data class Ref(val machine: String, val key: Int) : Comparable<Ref> {
    override fun toString() = "$machine/$key"
    override fun compareTo(other: Ref) = compareValuesBy(this, other, { it.machine }, { it.key })
}

/** A row: its state and its fields (Long, Boolean, or null for an absent `int?`). */
data class Row(val state: String, val fields: Map<String, Any?>)

data class Out(val ref: Ref, val effect: String, val payload: Map<String, Any?>)

/** Ghost: where a proof came from. `source` is the property source tag (machine.event.guard). */
data class Evid(val source: String, val from: Ref, val same: Any?, val at: Long)

/** Ghost: what the specification tracks and the code cannot show. Kept apart so a World can be compared without it. */
data class Ghost(val entered: Map<Ref, Long> = emptyMap(), val evidence: Map<Ref, Set<Evid>> = emptyMap())

data class RowView(val state: String, val fields: Map<String, Any?>)
data class OutView(val ref: Ref, val effect: String, val payload: Map<String, Any?>)

/** Comparable rows plus the outbox as a multiset. Absent (null) fields are dropped. */
data class Projection(val rows: Map<Ref, RowView>, val outbox: Map<OutView, Int>) {
    /** Human lines for what differs, `this` being the expected side. */
    fun diff(observed: Projection): List<String> {
        val out = mutableListOf<String>()
        for (ref in (rows.keys + observed.rows.keys).sorted()) {
            val a = rows[ref]; val b = observed.rows[ref]
            if (a != b) out += "$ref: expected ${a?.let(::show) ?: "absent"}, observed ${b?.let(::show) ?: "absent"}"
        }
        for (o in (outbox.keys + observed.outbox.keys).sortedBy { it.toString() }) {
            val a = outbox[o] ?: 0; val b = observed.outbox[o] ?: 0
            if (a != b) out += "outbox ${o.ref} ${o.effect}${if (o.payload.isEmpty()) "" else " " + o.payload}: expected $a, observed $b"
        }
        return out
    }
    private fun show(r: RowView) = "${r.state} ${r.fields}"
}

/**
 * The world: `now` (hours), the rows of every machine (insertion order kept), the outbox, and the ghost.
 * Everything but the ghost is what an implementation can show; `key()` covers exactly that.
 */
data class World(
    val now: Long,
    val rows: Map<Ref, Row> = emptyMap(),
    val outbox: List<Out> = emptyList(),
    val ghost: Ghost = Ghost(),
) {
    /** Canonical text of now, rows and the outbox as a multiset: equal keys, equal comparable worlds. */
    fun key(): String = buildString {
        append(now).append('|')
        for ((ref, r) in rows.entries.sortedBy { it.key }) {
            append(ref).append(':').append(r.state).append(':')
            append(r.fields.entries.sortedBy { it.key }.joinToString(",") { "${it.key}=${it.value ?: "_"}" }).append('|')
        }
        outbox.groupingBy { "${it.ref}.${it.effect}:${it.payload.entries.sortedBy { e -> e.key }.joinToString(",") { e -> "${e.key}=${e.value ?: "_"}" }}" }
            .eachCount().toSortedMap().forEach { (k, n) -> append(k).append('x').append(n).append('|') }
    }

    /** `key()` plus the ghost (entered, evidence): what exploration deduplicates on. */
    fun fullKey(): String = buildString {
        append(key()).append('#')
        for ((ref, at) in ghost.entered.entries.sortedBy { it.key }) append(ref).append('@').append(at).append(';')
        append('#')
        for ((ref, ev) in ghost.evidence.entries.sortedBy { it.key }) {
            if (ev.isEmpty()) continue
            append(ref).append('=').append(ev.map { "${it.source}@${it.from}/${it.same}/${it.at}" }.sorted().joinToString(";")).append('|')
        }
    }

    /** 128 bits of `fullKey()`, so exploration keeps no strings. */
    fun digest(): Pair<Long, Long> {
        val d = MessageDigest.getInstance("MD5").digest(fullKey().toByteArray())
        var a = 0L; var b = 0L
        for (i in 0 until 8) { a = (a shl 8) or (d[i].toLong() and 0xff); b = (b shl 8) or (d[8 + i].toLong() and 0xff) }
        return a to b
    }

    /** What can be compared with an implementation: rows (minus `exclude[machine]` fields) and the outbox multiset. */
    fun project(exclude: Map<String, Set<String>> = emptyMap()): Projection {
        val r = rows.entries.associate { (ref, row) ->
            val ex = exclude[ref.machine] ?: emptySet()
            ref to RowView(row.state, row.fields.filter { (k, v) -> v != null && k !in ex })
        }
        val o = outbox.groupingBy { OutView(it.ref, it.effect, it.payload.filterValues { v -> v != null }) }.eachCount()
        return Projection(r, o)
    }

    fun instancesOf(machine: String): Int = rows.keys.count { it.machine == machine }
}
