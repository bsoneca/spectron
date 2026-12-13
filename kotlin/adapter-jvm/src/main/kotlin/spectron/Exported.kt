package spectron

import com.fasterxml.jackson.databind.JsonNode
import spectron.kernel.Cmd
import spectron.kernel.Out
import spectron.kernel.Ref
import spectron.kernel.Row
import spectron.kernel.World

/**
 * What a test exported by `spectron replay --test` runs: the code through its adapter, from a fresh state. A difference is an `AssertionError`.
 *
 * One command at a time, against the worlds the specification allows, as the replay drove the code through the protocol: [step] for a command of the path, [world] for
 * the world after it, [fault] for a command whose call was made to fail and [pair] for the two commands the replay interleaved. A build of the code other than the one
 * this process builds is chosen with `-Dspectron.test.adapters=<from>=<to>[,...]`: a test exported from `from` runs on the adapter `to` of the registry.
 */
class Exported(private val adapter: Adapter, private val exclude: Map<String, Set<String>> = emptyMap()) {
    /** One side of a pair: its command, its real inputs, and whether its command may abort (its event is declared to be given up on). */
    data class Side(val cmd: Cmd, val variant: String = "", val mayAbort: Boolean = false)

    /** What the specification allows for one case of which commands ran: the name of the case, the replies of A and B, and the world it leaves. */
    data class Outcome(val name: String, val a: String, val b: String, val world: String)

    companion object {
        private val mapper = com.fasterxml.jackson.databind.ObjectMapper()
        private val json = com.fasterxml.jackson.core.JsonFactory()

        /** The canonical JSON of a world (the rows sorted by ref, the fields sorted by name, the nulls and the excluded fields left out, the outbox sorted by entry text). */
        fun canon(w: World, exclude: Map<String, Set<String>> = emptyMap()): String {
            val b = java.io.ByteArrayOutputStream()
            val g = json.createGenerator(b)
            g.writeStartObject()
            g.writeFieldName("rows"); rows(g, w.rows, exclude)
            g.writeFieldName("outbox"); g.writeStartArray()
            // the outbox sorted by entry text, so that copies group and one entry per copy reads the same
            for (o in w.outbox.map { Pair(Canon.outText(it), it) }.sortedBy { it.first }) entry(g, o.second)
            g.writeEndArray()
            g.writeEndObject(); g.close()
            return b.toString(Charsets.UTF_8)
        }

        private fun rows(g: com.fasterxml.jackson.core.JsonGenerator, rows: Map<Ref, Row>, exclude: Map<String, Set<String>>) {
            g.writeStartObject()
            for ((ref, row) in rows.entries.sortedBy { it.key.toString() }) {
                g.writeFieldName(ref.toString())
                g.writeStartObject(); g.writeStringField("state", row.state)
                g.writeFieldName("fields"); fields(g, row.fields, exclude[ref.machine])
                g.writeEndObject()
            }
            g.writeEndObject()
        }

        private fun fields(g: com.fasterxml.jackson.core.JsonGenerator, m: Map<String, Any?>, excluded: Set<String>?) {
            g.writeStartObject()
            for (k in m.keys.sorted()) { val v = m[k] ?: continue; if (excluded != null && k in excluded) continue; g.writeFieldName(k); value(g, v) }
            g.writeEndObject()
        }

        private fun entry(g: com.fasterxml.jackson.core.JsonGenerator, o: Out) {
            g.writeStartObject(); g.writeStringField("ref", o.ref.toString()); g.writeStringField("effect", o.effect)
            g.writeFieldName("payload"); fields(g, o.payload, null)
            g.writeEndObject()
        }

        private fun value(g: com.fasterxml.jackson.core.JsonGenerator, v: Any?) = when (v) {
            is Boolean -> g.writeBoolean(v)
            is Number -> g.writeNumber(v.toLong())
            else -> throw IllegalStateException("a value is an integer or a boolean, not ${v?.javaClass?.simpleName}")
        }

        /**
         * The name of the adapter a test exported from `name` (with the mutant `mutant`, when it names one) runs on: `-Dspectron.test.adapters=<from>=<to>[,<from>=<to>]` substitutes
         * another build of the code for the bare adapter name `from` (a project fixes its code under the same name, and the acceptance uses this to show the fix), and the build
         * is whole: the mutant is dropped. Without a substitute it is the name the test was exported from, `name~mutant` for a mutant.
         */
        fun build(name: String, mutant: String? = null): String {
            for (entry in System.getProperty("spectron.test.adapters", "").split(",")) {
                val from = entry.substringBefore('=').trim()
                val to = entry.substringAfter('=', "").trim()
                if (from == name && to.isNotEmpty()) return to
            }
            return if (mutant != null) "$name~$mutant" else name
        }
    }

    init { adapter.reset() }

    private val RAN = setOf("applied", "refused") // the replies of a command that ran: an aborted or a crashed one did not run

    /** A world as a failure says it: the canonical JSON, indented under its own words. */
    private fun shown(w: World): String = canon(project(w)).replace("\n", "\n    ")

    /** A world of the specification's, as the comparison sees it. */
    private fun shownOf(text: String): String = canon(project(read(text))).replace("\n", "\n    ")

    /** A world as the comparison sees it: the excluded fields left out. */
    private fun project(w: World): World =
        World(w.now, w.rows.mapValues { (ref, row) -> Row(row.state, row.fields.filterKeys { it !in (exclude[ref.machine] ?: emptySet()) }) }, w.outbox.toList())

    private fun fail(message: String): Nothing = throw AssertionError(message)

    private fun differ(what: String, want: String, got: World): Nothing =
        fail("$what is not what the specification allows:\n${shown(got)}\nspecification allows:\n${shownOf(want)}")

    private fun read(text: String): World {
        val n: JsonNode = try { mapper.readTree(text) } catch (e: Exception) { fail("the specification's world is not JSON: ${e.message}") }
        if (n == null || !n.isObject) fail("the specification's world is a JSON object")
        val rows = LinkedHashMap<Ref, Row>()
        n["rows"]?.fields()?.forEach { (k, v) ->
            val machine = if ('/' in k) k.substringBeforeLast('/') else k
            val key = if ('/' in k) k.substringAfterLast('/').toInt() else 0
            val fields = LinkedHashMap<String, Any?>()
            v["fields"]?.fields()?.forEach { (f, x) -> fields[f] = if (x.isBoolean) x.asBoolean() else x.asLong() }
            rows[Ref(machine, key)] = Row(v["state"]?.asText() ?: "", fields)
        }
        val outbox = ArrayList<Out>()
        n["outbox"]?.forEach { o ->
            val ref = o["ref"]?.asText() ?: ""
            val payload = LinkedHashMap<String, Any?>()
            o["payload"]?.fields()?.forEach { (f, x) -> payload[f] = if (x.isBoolean) x.asBoolean() else x.asLong() }
            outbox += Out(Ref(if ('/' in ref) ref.substringBeforeLast('/') else ref, if ('/' in ref) ref.substringAfterLast('/').toInt() else 0), o["effect"]?.asText() ?: "", payload)
        }
        return World(0, rows, outbox)
    }

    /** A reply as `Host.stepItem` gives it: a throwable is `crashed`. */
    private fun apply(cmd: Cmd, now: Int, variant: String, points: Points): Reply =
        try { adapter.apply(cmd, now, variant, points) } catch (e: Throwable) { Reply.Crashed("threw ${e.javaClass.simpleName}: ${e.message}") }

    private fun kindOf(r: Reply): String = r.kind()

    // ---- what a test calls

    /** One command of the path: the code must answer it what the specification did. */
    fun step(cmd: Cmd, now: Int, variant: String, reply: String) {
        val kind = kindOf(apply(cmd, now, variant, Points.NONE))
        if (kind != reply) fail("the code answered $kind the command, and the specification answers $reply")
    }

    /** The world of the code now is the one the specification leaves. */
    fun world(expected: String) {
        if (shown(adapter.observe()) != shownOf(expected)) differ("the world of the code", expected, adapter.observe())
    }

    /**
     * The command whose call was made to fail, from the world the steps left: the dry run finds the call, the call is made to fail, and what the code does after it is
     * what the label's rule allows.
     */
    fun fault(cmd: Cmd, now: Int, variant: String, how: String, label: String, occurrence: Int, rule: String, specReply: String, specWorld: String, before: String) {
        val k = which(cmd, variant, now, label, occurrence)
        val points: Points = when (how) {
            "fail" -> { var n = 0; Points { l -> if (++n == k) throw InjectedFault(l) } }
            "lose" -> LoseAt(k)
            "late" -> LateAt(k)
            else -> fail("the fault is made by fail, lose or late, not by $how")
        }
        val kind = kindOf(apply(cmd, now, variant, points))
        (points as? LateAt)?.land()
        if (kind == "applied") {
            if (specReply != "applied") fail("the code applied the command and the specification refuses it")
            if (shown(adapter.observe()) != shownOf(specWorld)) differ("the world after the command the code applied", specWorld, adapter.observe())
        } else if (rule == "unchanged") {
            if (shown(adapter.observe()) != shownOf(before)) differ("the world after the call $how of the command", before, adapter.observe())
        } else {
            // retryable: the command is run again, and it must then leave the specification's world
            val again = kindOf(apply(cmd, now, variant, Points.NONE))
            if (again != specReply) fail("the command run again after the call $how answered $again, and the specification answers $specReply")
            if (shown(adapter.observe()) != shownOf(specWorld)) differ("the world after the command run again", specWorld, adapter.observe())
        }
    }

    /** Which call of the command it is: the occurrence-th of the label, as the command's dry run makes them. The dry run leaves the code where it found it. */
    private fun which(cmd: Cmd, variant: String, now: Int, label: String, occurrence: Int): Int {
        val labels = ArrayList<String>()
        val snap = adapter.snapshot()
        try { apply(cmd, now, variant, Points { labels += it }) } finally { adapter.restore(snap) }
        var seen = 0
        for ((i, l) in labels.withIndex()) if (l == label) { seen++; if (seen == occurrence) return i + 1 }
        fail("the code no longer makes call $occurrence to $label: this test no longer applies; delete it")
    }

    /**
     * A is held before its `park`-th outside call, B runs beside it, then A resumes: what the code answers, and the world it leaves, must be one of the outcomes the
     * specification allows (each is one case of which commands ran).
     */
    fun pair(a: Side, b: Side, now: Int, park: Int, causal: Boolean, hangMs: Long, outcomes: List<Outcome>) {
        val run = HeldRun(hangMs, { adapter.observe() })
        val ra: String
        val rb: String
        var blocked = false
        when (val s = run.start(park) { p -> adapter.apply(a.cmd, now, a.variant, p) }) {
            is HeldRun.Started.Parked -> {
                var bReply: String? = null
                when (val side = run.side { adapter.apply(b.cmd, now, b.variant, Points.NONE) }) {
                    is HeldRun.Side.Blocked -> blocked = true
                    is HeldRun.Side.Done -> bReply = kindOf(replyOf(side.result))
                }
                when (val e = run.resume()) {
                    is HeldRun.Ended.Hung -> fail("${e.who} made no progress for $hangMs ms")
                    is HeldRun.Ended.Finished -> { ra = kindOf(replyOf(e.result)); rb = bReply ?: kindOf(replyOf(e.b ?: fail("B did not end after A"))) }
                }
            }
            // A never reached the call it was to be held before: it ran to the end, and B runs after it
            is HeldRun.Started.Finished -> {
                ra = kindOf(replyOf(s.result))
                rb = when (val side = run.side { adapter.apply(b.cmd, now, b.variant, Points.NONE) }) {
                    is HeldRun.Side.Done -> kindOf(replyOf(side.result))
                    is HeldRun.Side.Blocked -> { run.abort(); fail("B made no progress for $hangMs ms") }
                }
            }
            is HeldRun.Started.Hung -> fail("A made no progress for $hangMs ms")
        }
        val w = adapter.observe()
        // B waited for what A held: it ended after A, so B;A was not what ran
        val allowed = if (blocked) outcomes.filter { it.name != "B;A" } else outcomes
        for (o in allowed) if (ra == o.a && rb == o.b && shown(w) == shownOf(o.world)) return
        pairFailed(allowed, a, b, causal, ra, rb, w)
    }

    private fun pairFailed(outcomes: List<Outcome>, a: Side, b: Side, causal: Boolean, ra: String, rb: String, w: World): Nothing {
        val why = mutableListOf<String>()
        if (ra !in RAN && !a.mayAbort) why += "the command $a answered $ra, which is not declared to be given up on"
        if (rb !in RAN && !b.mayAbort) why += "the command $b answered $rb, which is not declared to be given up on"
        if (why.isEmpty()) why += "what the two commands left is not one the specification allows" + (if (causal) " (its pair is causal, so only the order A;B is)" else "")
        fail("${why.joinToString("; ")} (the code answered A $ra and B $rb):\n${shown(w)}\nspecification allows:\n${outcomes.joinToString("\n") { "${it.name}: ${it.a}, ${it.b},\n${shownOf(it.world)}" }}")
    }

    private fun replyOf(r: Ran<Reply>): Reply = when (r) {
        is Ran.Ok -> r.value
        is Ran.Failed -> Reply.Crashed("threw ${r.error.javaClass.simpleName}: ${r.error.message}")
    }
}