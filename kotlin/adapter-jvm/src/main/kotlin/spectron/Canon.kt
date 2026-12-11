package spectron

import spectron.kernel.World
import java.security.MessageDigest

/**
 * The canonical text of a world, and its SHA-256 (docs/adapter-protocol.md, "The digest of a world"): the rows by ref, each `R<ref>\t<state>` then its fields by name `\t<name>=<value>`,
 * then the outbox entries, each `O<ref>\t<effect>` then its payload the same way, sorted as text (a multiset); every line ends in `\n`; an absent field is left out; a value is a decimal
 * integer or `true` or `false`. The adapter computes it from the whole of the code's state each time.
 */
object Canon {
    private fun value(v: Any?): String = when (v) { is Boolean -> v.toString(); is Number -> v.toLong().toString(); else -> throw IllegalStateException("a value is an integer or a boolean") }

    private fun fields(sb: StringBuilder, m: Map<String, Any?>) {
        for (k in m.keys.sorted()) { val v = m[k] ?: continue; sb.append('\t').append(k).append('=').append(value(v)) }
    }

    fun encode(w: World): String {
        val sb = StringBuilder()
        for ((ref, row) in w.rows.entries.sortedBy { it.key.toString() }) {
            sb.append('R').append(ref.toString()).append('\t').append(row.state); fields(sb, row.fields); sb.append('\n')
        }
        val out = w.outbox.map { o -> StringBuilder().also { it.append('O').append(o.ref.toString()).append('\t').append(o.effect); fields(it, o.payload); it.append('\n') }.toString() }
        for (l in out.sorted()) sb.append(l)
        return sb.toString()
    }

    private val hex = java.util.HexFormat.of()
    fun digest(w: World): String = hex.formatHex(MessageDigest.getInstance("SHA-256").digest(encode(w).toByteArray(Charsets.UTF_8)))

    /** The line of one row, and of one outbox entry, as `encode` writes them (to tell what changed). */
    fun rowText(ref: Any, row: spectron.kernel.Row): String = StringBuilder().also { it.append('R').append(ref.toString()).append('\t').append(row.state); fields(it, row.fields) }.toString()
    fun outText(o: spectron.kernel.Out): String = StringBuilder().also { it.append('O').append(o.ref.toString()).append('\t').append(o.effect); fields(it, o.payload) }.toString()
}
