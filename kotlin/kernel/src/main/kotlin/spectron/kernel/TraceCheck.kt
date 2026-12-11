package spectron.kernel

import com.fasterxml.jackson.databind.DeserializationFeature
import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import java.math.BigInteger
import java.nio.file.Files
import java.nio.file.Path

// Check 3: a trace of what the code did (rows seen in a log or a table) against the specification.
//
// The checker keeps the set of specification worlds consistent with the trace so far. A step is a
// row, or several rows that share a `tx` (one transaction: a commit of the specification moves
// several rows at once, a log shows them one by one). For each step, from every world it advances
// to `at` and tries every outside and env command that touches the step's keys (or creates them),
// keeping the results whose covered rows changed exactly as the step says.

class TraceError(message: String) : RuntimeException(message)

data class TraceRow(
    val line: Int, val machine: String, val key: Int, val from: String?, val to: String, val at: Long,
    val event: String?, val payload: Map<String, Any?>, val fields: Map<String, Any?>, val tx: String?,
) {
    val ref get() = Ref(machine, key)
    fun show() = "$ref ${from ?: "(new)"} -> $to"
}

class Trace(val spec: String?, val covers: Map<String, String>, val rows: List<TraceRow>, val path: String = "", val headerLine: Int = 0) {
    /** A snapshot trace: every machine of the header is `snapshot` (each instance once, no history). */
    val snapshot: Boolean get() = covers.isNotEmpty() && covers.values.all { it == "snapshot" }
}

/** The trace file's text: JSON lines, a header first, then one row per line (the format is in flows/README.md, the trace format). Every error names the file, the line and the field. */
object TraceParser {
    private val mapper = ObjectMapper().enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
    private val MAX = BigInteger.valueOf(9007199254740991L)
    private val KEY_LIMIT = BigInteger.valueOf(Int.MAX_VALUE.toLong())
    private val COVERS = setOf("all", "own", "creation", "snapshot")
    /** The keys a header and a row may have; any other key is an error (a misspelt key must not be a key that is ignored). */
    val HEADER_KEYS = listOf("spec", "covers")
    val ROW_KEYS = listOf("machine", "key", "from", "to", "at", "event", "payload", "fields", "tx")

    fun parse(path: Path): Trace {
        val lines = try { Files.readAllLines(path) } catch (e: java.nio.charset.CharacterCodingException) { throw TraceError("$path: is not UTF-8 text") }
        val shown = path.toString()
        var spec: String? = null
        var covers = emptyMap<String, String>()
        var headerLine = 0
        val rows = mutableListOf<TraceRow>()
        var headerSeen = false
        var snapshot = false
        for ((i, raw) in lines.withIndex()) {
            if (raw.isBlank()) continue
            val where = "$shown:${i + 1}"
            val n = try { mapper.readTree(raw) } catch (e: Exception) { throw TraceError("$where: not JSON: ${e.message}") }
            if (n == null || !n.isObject) throw TraceError("$where: not an object")
            if (!n.has("machine")) {
                if (headerSeen || rows.isNotEmpty()) throw TraceError("$where: a header is only the first line")
                // a first line that has the keys of a row but no machine is a row with the machine left out, not a header
                if (ROW_KEYS.any { n.has(it) }) throw TraceError("$where: machine is missing")
                for (k in n.fieldNames()) if (k !in HEADER_KEYS) throw TraceError("$where: $k is not a key of a header (${HEADER_KEYS.joinToString(", ")})")
                headerSeen = true
                headerLine = i + 1
                val sp = n["spec"]
                spec = if (sp == null || sp.isNull) null else if (sp.isTextual) sp.asText() else throw TraceError("$where: spec must be a string, and is ${kind(sp)}")
                val cv = n["covers"]
                if (cv != null && !cv.isNull) {
                    if (!cv.isObject) throw TraceError("$where: covers must be an object, and is ${kind(cv)}")
                    covers = cv.fields().asSequence().associate { (m, v) ->
                        if (!v.isTextual || v.asText() !in COVERS) throw TraceError("$where: covers $m must be \"all\", \"own\", \"creation\" or \"snapshot\"")
                        m to v.asText()
                    }
                }
                if ("snapshot" in covers.values && covers.values.any { it != "snapshot" }) throw TraceError("$where: covers \"snapshot\" must be the value of every machine of the header, not mixed with the others")
                snapshot = covers.isNotEmpty() && covers.values.all { it == "snapshot" }
                continue
            }
            rows += row(where, i + 1, n, snapshot)
        }
        return Trace(spec, covers, rows, shown, headerLine)
    }

    /** What a value is, for a message: no text of the file is echoed but an integer out of range. */
    private fun kind(n: JsonNode): String = when {
        n.isNull -> "null"
        n.isBoolean -> "the boolean ${n.asBoolean()}"
        n.isTextual -> "a string"
        n.isIntegralNumber -> "the integer ${n.bigIntegerValue()}"
        n.isNumber -> "a number that is not an integer"
        n.isArray -> "an array"
        else -> "an object"
    }

    private fun fail(where: String, field: String, what: String): Nothing = throw TraceError("$where: $field $what")

    private fun str(where: String, field: String, n: JsonNode?): String {
        if (n == null) fail(where, field, "is missing")
        if (!n.isTextual) fail(where, field, "must be a string, and is ${kind(n)}")
        return n.asText()
    }

    private fun int(where: String, field: String, n: JsonNode?, lo: BigInteger, hi: BigInteger, what: String): Long {
        if (n == null) fail(where, field, "is missing")
        if (!n.isIntegralNumber) fail(where, field, "must be an integer $what, and is ${kind(n)}")
        val b = n.bigIntegerValue()
        if (b < lo || b > hi) fail(where, field, "must be an integer $what, and is $b")
        return b.toLong()
    }

    private fun values(where: String, field: String, n: JsonNode?): Map<String, Any?> {
        if (n == null || n.isNull) return emptyMap()
        if (!n.isObject) fail(where, field, "must be an object, and is ${kind(n)}")
        val out = LinkedHashMap<String, Any?>()
        for ((k, x) in n.fields()) out[k] = when {
            x.isNull -> null
            x.isBoolean -> x.asBoolean()
            x.isIntegralNumber -> int(where, "$field.$k", x, MAX.negate(), MAX, "within ±(2^53 - 1), a boolean or null")
            else -> fail(where, "$field.$k", "must be an integer, a boolean or null, and is ${kind(x)}")
        }
        return out
    }

    private fun row(where: String, line: Int, n: JsonNode, snapshot: Boolean): TraceRow {
        for (k in n.fieldNames()) if (k !in ROW_KEYS) fail(where, k, "is not a key of a row (${ROW_KEYS.joinToString(", ")})")
        val machine = str(where, "machine", n["machine"])
        val key = int(where, "key", n["key"], KEY_LIMIT.negate().subtract(BigInteger.ONE), KEY_LIMIT, "within ±2^31").toInt()
        val fromN = n["from"]
        val from = if (fromN == null || fromN.isNull) null else str(where, "from", fromN)
        val to = str(where, "to", n["to"])
        val atN = n["at"]
        val at = if (snapshot && (atN == null || atN.isNull)) 0L else int(where, "at", atN, MAX.negate(), MAX, "within ±(2^53 - 1)")
        val evN = n["event"]
        val event = if (evN == null || evN.isNull) null else str(where, "event", evN)
        val payload = values(where, "payload", n["payload"])
        val fields = values(where, "fields", n["fields"])
        val txN = n["tx"]
        val tx = when {
            txN == null || txN.isNull -> null
            txN.isTextual -> txN.asText()
            txN.isIntegralNumber -> txN.bigIntegerValue().toString()
            else -> fail(where, "tx", "must be a string or an integer, and is ${kind(txN)}")
        }
        return TraceRow(line, machine, key, from, to, at, event, payload, fields, tx)
    }
}

enum class Verdict(val label: String) { ALLOWED("allowed"), OUTSIDE("outside flow"), NOT_COVERED("not covered"), VIOLATION("VIOLATION") }

class StepResult(
    val n: Int, val rows: List<TraceRow>, val verdict: Verdict, val explainedBy: List<String>,
    val reason: String? = null, val property: String? = null, val worldsBefore: Int, val worldsAfter: Int, val note: String? = null,
    /** Properties broken in EVERY world consistent with the trace up to and including this (accepted) step. */
    val broken: List<Violation> = emptyList(),
    /** Unrecorded moves of others (declared env commands) assumed to bridge a gap in a `covers: own` machine. */
    val assumed: List<String> = emptyList(),
    /** Values the trace left out that the step is allowed only for (`machine/key.field=value`): the worlds with another value are refused by it. */
    val assumedValues: List<String> = emptyList(),
)

/** What a run is asked: the cap of the world set, and what makes a run that found no violation fail all the same. */
data class TraceOptions(
    val cap: Int = 1000,
    /** Every step that is not covered, or allowed only by a value the trace left out, fails the run. */
    val strict: Boolean = false,
    /** The run fails when more steps than this are not covered. */
    val maxNotCovered: Int? = null,
    /** A trace of no rows is an error unless this says it is meant. */
    val allowEmpty: Boolean = false,
    /** The report lists every step, not only those that are not plainly allowed. */
    val verbose: Boolean = false,
)

/** The transactions remembered, to say that one came back after another: the most recent this many. */
const val TX_WINDOW = 100000
/** The most steps a report lists when it lists the ones that are not plainly allowed. */
const val LISTED_MAX = 1000

class TraceResult(
    val program: Program, val steps: List<StepResult>, val capped: Boolean,
    /** For a violation: what the specification allows from (the first of) the worlds before the step. */
    val allowedFrom: List<String>,
    val options: TraceOptions = TraceOptions(),
    /** States a row names that the program's machine does not have, as `machine.state`, with the number of rows that name each (in the order they first appear). */
    val unknownStates: Map<String, Int> = emptyMap(),
) {
    val assumedMoves get() = steps.count { it.assumed.isNotEmpty() }
    val assumedValues get() = steps.count { it.assumedValues.isNotEmpty() }
    private fun count(v: Verdict) = steps.count { it.verdict == v }
    private fun plural(n: Int, one: String) = "$n $one${if (n == 1) "" else "s"}"
    /** The reasons a run that found no violation is not accepted (--strict, --max-not-covered); empty when it is. */
    fun notAccepted(): List<String> {
        val out = mutableListOf<String>()
        val c = count(Verdict.NOT_COVERED)
        if (options.strict && c > 0) out += "${plural(c, "step")} not covered (--strict)"
        if (options.strict && assumedValues > 0) out += "${plural(assumedValues, "step")} allowed only for a value the trace left out (--strict)"
        val m = options.maxNotCovered
        if (m != null && c > m) out += "${plural(c, "step")} not covered, more than --max-not-covered $m"
        return out
    }
    val violation get() = steps.firstOrNull { it.verdict == Verdict.VIOLATION }
    val propertyBroken get() = steps.firstOrNull { it.broken.isNotEmpty() }
    /** The first step that is a problem (forbidden, or allowed but breaking a property); the check stops there. */
    val problem get() = steps.firstOrNull { it.verdict == Verdict.VIOLATION || it.broken.isNotEmpty() }
    /** 0 no violation, 1 a violation, a property broken, or a run that is not accepted, 2 a capped world set (the finding is unsure either way). */
    fun exitCode() = if (capped) 2 else if (problem != null || notAccepted().isNotEmpty()) 1 else 0
}

class TraceCheck(private val program: Program, private val trace: Trace, cap: Int = 1000, private val options: TraceOptions = TraceOptions(cap = cap)) {
    private val cap = options.cap
    private val kernel = Kernel(program)
    init { if (trace.snapshot) throw TraceError("a snapshot trace has no steps: use SnapshotCheck (Checks.trace dispatches)") }
    private fun covered(machine: String) = trace.covers[machine] ?: "all"

    fun run(): TraceResult {
        for (c in trace.covers.keys) if (c !in program.machines) throw TraceError("${trace.path}:${trace.headerLine}: covers names the machine $c, which is not in the specification")
        var worlds = listOf(kernel.initialWorld())
        var capped = false
        val results = mutableListOf<StepResult>()
        var lastAt = Long.MIN_VALUE
        val reappear = HashMap<Int, String>()
        val groups = groups(reappear)
        // states a row names that its machine does not have (every row of the file, those after a violation too)
        val unknown = LinkedHashMap<String, Int>()
        for (r in trace.rows) {
            val m = program.machines[r.machine] ?: continue
            for (st in listOf(r.from, r.to)) if (st != null && st !in m.states) unknown.merge("${r.machine}.$st", 1, Int::plus)
        }
        fun result(allowedFrom: List<String>) = TraceResult(program, results, capped, allowedFrom, options, unknown)
        if (trace.rows.isEmpty() && !options.allowEmpty) throw TraceError("${trace.path}: the trace has no rows: an export that found nothing is not a pass (--allow-empty says an empty trace is meant)")
        for ((idx, g) in groups.withIndex()) {
            val n = idx + 1
            reappear[idx]?.let { throw TraceError(it) }
            val at = g[0].at
            for (r in g) if (r.at != at) throw TraceError("${trace.path}:${r.line}: rows of one tx must share `at`")
            if (at < lastAt) throw TraceError("${trace.path}:${g[0].line}: `at` $at goes back in time (previous $lastAt)")
            lastAt = at
            for (r in g) if (r.machine !in program.machines) throw TraceError("${trace.path}:${r.line}: no machine ${r.machine} in the specification")
            for (r in g) names(r)

            var pre = worlds.flatMap { w0 ->
                val w = if (at > w0.now) kernel.commit(w0, Cmd.Advance(at)).world else w0
                seed(w, g)
            }
            var assumed = emptyList<String>()
            var gapNote: String? = null
            val ownRows = g.filter { covered(it.machine) == "own" && it.from != null }
            if (ownRows.isNotEmpty()) {
                val gap = ownGap(pre, ownRows)
                if (gap.reason != null) {
                    results += StepResult(n, g, Verdict.VIOLATION, emptyList(), gap.reason, gap.property, pre.size, 0)
                    return result(allowedFrom(pre.take(3), g))
                }
                // an unbridged gap that is no violation: the row's tracked state is taken to be its `from` (noted), and the row is judged as a normal step
                pre = gap.worlds; assumed = gap.assumed; gapNote = gap.note
            }
            val contra = contradiction(pre, g)
            if (contra != null) {
                results += StepResult(n, g, Verdict.VIOLATION, emptyList(), contra, null, pre.size, 0)
                return result(allowedFrom(pre.take(3), g))
            }
            val matched = LinkedHashMap<String, World>()
            val broken = LinkedHashMap<String, List<Violation>>()
            val flow = LinkedHashSet<String>(); val env = LinkedHashSet<String>()
            val sourceSet = java.util.Collections.newSetFromMap(java.util.IdentityHashMap<World, Boolean>())
            val sources = mutableListOf<World>()
            for (w in pre) for (cmd in candidates(g, pre)) {
                val o = commit(w, cmd)
                if (!o.applied || !matches(g, w, o.world)) continue
                if (sourceSet.add(w)) sources += w
                val k = o.world.fullKey()
                if (matched.putIfAbsent(k, o.world) == null) broken[k] = o.violations
                (if (cmd is Cmd.Env) env else flow) += cmd.describe()
            }
            if (matched.isNotEmpty()) {
                val all = matched.values.toList()
                if (all.size > cap) capped = true
                worlds = all.take(cap)
                val (v, by) = if (flow.isNotEmpty()) Verdict.ALLOWED to flow else Verdict.OUTSIDE to env
                // a property broken in every consistent world is reported on this step
                val names = broken.values.map { vs -> vs.map { it.property }.toSet() }.reduce { a, b -> a intersect b }
                val hit = names.map { n2 -> broken.values.first { vs -> vs.any { it.property == n2 } }.first { it.property == n2 } }
                val assumedValues = if (pre.size > sources.size) assumedValues(g, pre, sources) else emptyList()
                results += StepResult(n, g, v, by.toList(), worldsBefore = pre.size, worldsAfter = worlds.size, note = gapNote, broken = hit, assumed = assumed, assumedValues = assumedValues)
                if (hit.isNotEmpty()) return result(emptyList())
                continue
            }
            // nothing explains it
            val (property, reason) = violationReason(g, pre)
            if (reason != null) {
                results += StepResult(n, g, Verdict.VIOLATION, emptyList(), reason, property, pre.size, 0, note = gapNote)
                return result(allowedFrom(pre.take(3), g))
            }
            worlds = pre.map { observe(it, g) }
            results += StepResult(n, g, Verdict.NOT_COVERED, emptyList(), worldsBefore = pre.size, worldsAfter = worlds.size,
                note = (if (gapNote == null) "" else "$gapNote; ") + "no declared arrow explains it and ${g.map { it.machine }.distinct().joinToString()} is partial: the observed rows are taken as they are")
        }
        return result(emptyList())
    }

    /** Worlds reached from `w` by the shortest chain of declared env commands on `ref` (at most as many steps as the machine has states) that leaves the row in `to`. */
    private fun bridge(w: World, ref: Ref, to: String): List<Pair<World, List<Cmd>>> {
        val m = program.machines.getValue(ref.machine)
        val envs = m.events.values.filter { it.tier == Tier.ENV }
        var frontier = listOf<Pair<World, List<Cmd>>>(w to emptyList())
        val seen = hashSetOf(w.fullKey())
        for (depth in 1..m.states.size) {
            val next = mutableListOf<Pair<World, List<Cmd>>>()
            for ((x, path) in frontier) for (e in envs) {
                val c = Cmd.Env(ref.machine, ref.key, e.name)
                val o = commit(x, c)
                if (!o.applied || !seen.add(o.world.fullKey())) continue
                next += o.world to (path + c)
            }
            val hit = next.filter { it.first.rows[ref]?.state == to }
            if (hit.isNotEmpty()) return hit
            frontier = next
        }
        return emptyList()
    }

    private class OwnGap(val worlds: List<World>, val assumed: List<String> = emptyList(), val property: String? = null, val reason: String? = null, val note: String? = null)

    /** `covers: own`: a row whose `from` is not the tracked state is a gap (others' unrecorded writes): bridged by declared env commands, or judged. */
    private fun ownGap(pre: List<World>, rows: List<TraceRow>): OwnGap {
        var ws = pre
        val assumed = LinkedHashSet<String>()
        val notes = mutableListOf<String>()
        for (r in rows.distinctBy { it.ref }) {
            val before = ws
            val kept = mutableListOf<World>()
            for (w in before) {
                val st = w.rows[r.ref]?.state
                if (st == null || st == r.from) { kept += w; continue }
                for ((bw, path) in bridge(w, r.ref, r.from!!)) { kept += bw; path.forEach { assumed += it.describe() } }
            }
            if (kept.isNotEmpty()) { ws = kept; continue }
            // no env path from any tracked state: judge the gap
            val m = program.machines.getValue(r.machine)
            val tracked = before.mapNotNull { it.rows[r.ref]?.state }.distinct()
            val s = tracked.joinToString(" or ")
            for (p in program.properties) if (p is PropDef.Stays && p.machine == r.machine && tracked.all { it in p.states })
                return OwnGap(emptyList(), property = p.name, reason = "${r.ref} left $s for ${r.from} by a write the trace did not record, and ${p.name} says a ${p.states.joinToString(" or ")} instance stays")
            if (tracked.all { it in owned(m) })
                return OwnGap(emptyList(), reason = "an unrecorded write moved ${r.ref} from $s, which the flow owns, to ${r.from}: no declared env arrow leads from $s to ${r.from}")
            if (program.isComplete(r.machine))
                return OwnGap(emptyList(), reason = "${r.ref} was $s and the trace says from ${r.from}: no declared env arrow leads there, and coverage of ${r.machine} is complete")
            // neither a violation nor bridged: the row is taken to have been in `from` (the gap is noted), and is judged as a step
            notes += "${r.ref} was $s and the trace says from ${r.from}: no declared env arrow leads there, so it is taken to have been in ${r.from}"
            ws = before.map { w -> w.rows[r.ref]?.let { row -> w.copy(rows = LinkedHashMap(w.rows).also { it[r.ref] = row.copy(state = r.from!!) }) } ?: w }
        }
        return OwnGap(ws, assumed.toList(), note = notes.joinToString("; ").ifEmpty { null })
    }

    /** Adjacent rows with the same tx are one step. A tx that comes back after another (within the most recent TX_WINDOW) is an error, found when its step is reached: `reappear` says which. */
    private fun groups(reappear: MutableMap<Int, String>): List<List<TraceRow>> {
        val out = mutableListOf<MutableList<TraceRow>>()
        var lastTx: String? = null
        val closed = LinkedHashSet<String>()
        for (r in trace.rows) {
            if (r.tx != null && r.tx == lastTx) out.last() += r
            else {
                lastTx?.let { closed += it; if (closed.size > TX_WINDOW) closed.remove(closed.first()) }
                if (r.tx != null && r.tx in closed) reappear[out.size] = "${trace.path}:${r.line}: tx ${r.tx} comes back after another transaction: the rows of one tx must be next to each other"
                out += mutableListOf(r)
            }
            lastTx = r.tx
        }
        return out
    }

    /**
     * One command in one world. A world can hold an instance in a state its machine does not have (a row of a partially covered machine that named one is taken as it is):
     * the kernel cannot move it, so a command that needs it is refused.
     */
    private fun commit(w: World, cmd: Cmd): Outcome = try {
        kernel.commit(w, cmd)
    } catch (e: NoSuchElementException) {
        Outcome(w, false, "an instance is in a state its machine does not have")
    }

    /** An event the machine does not have, and a payload field the event does not have, are errors: a misspelt name must not make a row that is judged by nothing. */
    private fun names(r: TraceRow) {
        val ev = r.event ?: return
        val m = program.machines.getValue(r.machine)
        val e = m.events[ev] ?: throw TraceError("${trace.path}:${r.line}: event $ev is not an event of ${r.machine}")
        for (k in r.payload.keys) if (k !in e.payload) throw TraceError("${trace.path}:${r.line}: payload.$k is not a payload field of ${r.machine}.$ev")
    }

    /**
     * The values the trace left out that this step is allowed only for: a field of a row the step touches that the step does not give, which the worlds
     * the step is allowed from hold in fewer values than the worlds before it. (The worlds differ because an input was not given when the instance was created.)
     */
    private fun assumedValues(g: List<TraceRow>, pre: List<World>, sources: List<World>): List<String> {
        val out = mutableListOf<String>()
        for (r in g.distinctBy { it.ref }) {
            val given = g.filter { it.machine == r.machine && it.key == r.key }.flatMap { it.fields.keys }.toSet()
            val names = LinkedHashSet<String>()
            for (w in pre) w.rows[r.ref]?.fields?.keys?.let { names += it }
            for (f in names) {
                if (f in given) continue
                val all = HashSet<String>(); val kept = mutableListOf<String>()
                for (w in pre) w.rows[r.ref]?.let { all += "${it.fields[f]}" }
                for (w in sources) w.rows[r.ref]?.let { val v = "${it.fields[f]}"; if (v !in kept) kept += v }
                if (kept.isNotEmpty() && kept.size < all.size) for (v in kept) out += "${r.ref}.$f=$v"
            }
        }
        return out
    }

    private fun createInputs(m: MachineDef, given: Map<String, Any?>): List<Map<String, Any>> =
        Kernel(program).product(m.input.map { n -> n to (given[n]?.let { listOf(it) } ?: program.domain(n, m.context[n] ?: Ty.INT)) })

    /** A row first seen with a `from` state under `startIn`: the instance was already there, in that state. */
    private fun seed(w: World, g: List<TraceRow>): List<World> {
        var ws = listOf(w)
        for (r in g.distinctBy { it.ref }) {
            val m = program.machines.getValue(r.machine)
            if (r.from == null || m.startIn == null || r.from !in m.startIn || m.spawnedBy != Tier.OUTSIDE) continue
            ws = ws.flatMap { x ->
                if (r.ref in x.rows) listOf(x)
                else createInputs(m, r.fields).map { kernel.commit(x, Cmd.Create(m.name, r.key, it, r.from)) }.filter { it.applied }.map { it.world }
            }
        }
        return ws
    }

    /**
     * The commands that may explain the step. With `tracked` (the worlds before it), an event no tracked state of the row's instance has an arrow for is left out:
     * the kernel refuses it in every one of those worlds. A row that has a payload and no event leaves out the events that lack one of its fields.
     */
    private fun candidates(g: List<TraceRow>, tracked: List<World>? = null): List<Cmd> {
        val out = mutableListOf<Cmd>()
        for (r in g.distinctBy { it.ref }) {
            val m = program.machines.getValue(r.machine)
            if (r.from == null) {
                if (m.spawnedBy != Tier.OUTSIDE) continue
                for (input in createInputs(m, r.fields)) for (s in listOf<String?>(null) + (m.startIn ?: emptyList())) out += Cmd.Create(m.name, r.key, input, s)
            } else {
              val states = tracked?.mapNotNull { it.rows[r.ref]?.state }?.toSet()
              for (e in m.events.values) {
                if (r.event != null && e.name != r.event) continue
                if (r.event == null && r.payload.keys.any { it !in e.payload }) continue
                if (states != null && states.none { st -> m.states[st]?.on?.get(e.name)?.isNotEmpty() == true }) continue
                when (e.tier) {
                    Tier.OUTSIDE -> for (p in kernel.product(e.payload.map { (n, t) -> n to (r.payload[n]?.let { v -> listOf(v) } ?: program.domain(n, t)) })) out += Cmd.Send(m.name, r.key, e.name, p)
                    Tier.ENV -> out += Cmd.Env(m.name, r.key, e.name)
                    Tier.INSIDE -> {}
                }
              }
            }
        }
        return out
    }

    /** What a covered row shows: all of it, or (creation) that it exists with its input fields. */
    private fun view(machine: String, row: Row?): Any? {
        row ?: return null
        val m = program.machines.getValue(machine)
        return if (covered(machine) == "creation") m.input.associateWith { row.fields[it] }.toList() to "exists" else RowView(row.state, row.fields.filterValues { it != null })
    }

    private fun matches(g: List<TraceRow>, pre: World, post: World): Boolean {
        val refs = g.map { it.ref }.toSet()
        for (r in g) {
            val a = pre.rows[r.ref]; val b = post.rows[r.ref] ?: return false
            val creation = covered(r.machine) == "creation"
            if (r.from == null) { if (a != null) return false } else { if (a == null || (!creation && a.state != r.from)) return false }
            if (!creation && b.state != r.to) return false
            for ((k, v) in r.fields) if (b.fields[k] != v) return false
        }
        for (ref in pre.rows.keys + post.rows.keys) {
            if (ref in refs || ref.machine !in program.machines) continue
            if (view(ref.machine, pre.rows[ref]) != view(ref.machine, post.rows[ref])) return false
        }
        return true
    }

    /** A row whose `from` is not the state tracked in ANY consistent world: the code (or someone) wrote what the trace did not record. */
    private fun contradiction(pre: List<World>, g: List<TraceRow>): String? {
        if (pre.isEmpty()) return null
        for (r in g) {
            if (covered(r.machine) == "creation") continue
            val tracked = pre.map { it.rows[r.ref]?.state }
            if (r.from != null && covered(r.machine) != "own" && tracked.all { it != r.from }) {
                if (tracked.all { it == null }) return "${r.ref}: the trace says from ${r.from}, but no row created the instance and startIn does not allow ${r.from}: a write the trace did not record"
                return "${r.ref}: the trace says from ${r.from}, but the instance was ${tracked.map { it ?: "absent" }.distinct().joinToString(" or ")}: a write the trace did not record"
            }
            if (r.from == null && tracked.all { it != null })
                return "${r.ref}: the trace creates it, but the instance already was ${tracked.filterNotNull().distinct().joinToString(" or ")}: a write the trace did not record"
        }
        return null
    }

    /** The states a flow (outside or inside) arrow leads into: the flow owns them, so it must be the one to move a row there. */
    private fun owned(m: MachineDef): Set<String> =
        m.states.values.flatMap { st -> st.on.flatMap { (ev, ts) -> if (m.events[ev]?.tier == Tier.ENV) emptyList() else ts.map { it.target } } }.toSet()

    /** What the rules do with the row's own event (and payload, when it names one) from the tracked state. */
    private fun rulesGive(pre: List<World>, r: TraceRow): String {
        val w = pre.firstOrNull() ?: throw TraceError("${trace.path}:${r.line}: ${r.ref}: no world of the specification has the instance in ${r.from}, so the rules cannot be asked")
        val outs = candidates(listOf(r)).filter { it !is Cmd.Create }.map { c ->
            val o = commit(w, c)
            if (o.applied) "${o.world.rows[r.ref]?.state}" else "a refusal (${o.reason})"
        }.distinct()
        return outs.joinToString(" or ")
    }

    /** (property, reason) when nothing explaining the step is a violation; (null, null) when it is only not covered. */
    private fun violationReason(g: List<TraceRow>, pre: List<World>): Pair<String?, String?> {
        // `stays` is judged against the tracked state, not the row's own `from`
        for (r in g) for (p in program.properties) if (p is PropDef.Stays && p.machine == r.machine) {
            val tracked = pre.mapNotNull { it.rows[r.ref]?.state }
            if (tracked.isNotEmpty() && tracked.all { it in p.states && it != r.to })
                return p.name to "${r.ref} left ${tracked.distinct().joinToString(" or ")} for ${r.to}, and ${p.name} says a ${p.states.joinToString(" or ")} instance stays"
        }
        // a row that names an event says the code did it by that event: the rules, with that payload, must give the row's `to`
        for (r in g) if (r.from != null && r.event != null) {
            val m = program.machines.getValue(r.machine)
            val e = m.events[r.event]
            if (e != null && e.tier != Tier.INSIDE)
                return null to "${r.ref}: ${r.event}${if (r.payload.isEmpty()) "" else " " + r.payload} from ${r.from}: the rules give ${rulesGive(pre, r)}, the trace says ${r.to}"
        }
        // a row that gives a payload and names no event: nothing explained it, and no event may be taken to have been the one with that payload
        for (r in g) if (r.from != null && r.event == null && r.payload.isNotEmpty())
            return null to "${r.machine}/${r.key}: no event of ${r.machine} explains ${r.from} -> ${r.to} with the payload ${r.payload}"
        // the flow owns the states its arrows lead into
        for (r in g) if (r.from != null) {
            val m = program.machines.getValue(r.machine)
            val anyArrow = m.states[r.from]?.on?.values?.flatten()?.any { it.target == r.to } == true
            if (r.to in owned(m) && !anyArrow)
                return null to "${r.ref}: ${r.to} is owned by the flow (its arrows lead into it), and no declared arrow of any tier moves ${r.from} to ${r.to}"
        }
        // 3b: leaving a state the flow owns by no declared arrow (another writer overwrote the flow's write)
        for (r in g) if (r.from != null) {
            val m = program.machines.getValue(r.machine)
            val tracked = pre.mapNotNull { it.rows[r.ref]?.state }.distinct()
            val s = tracked.singleOrNull() ?: r.from
            val anyArrow = m.states[s]?.on?.values?.flatten()?.any { it.target == r.to } == true
            if (s in owned(m) && !anyArrow)
                return null to "${r.ref} left $s, which the flow owns, for ${r.to}, and no declared arrow of any tier moves $s to ${r.to}"
        }
        val complete = g.map { it.machine }.distinct().filter { program.isComplete(it) }
        if (complete.isNotEmpty()) return null to "no outside or env command of the specification explains ${g.joinToString("; ") { it.show() }}, and coverage of ${complete.joinToString()} is complete"
        return null to null
    }

    private fun observe(w: World, g: List<TraceRow>): World {
        val rows = LinkedHashMap(w.rows)
        for (r in g) {
            val m = program.machines.getValue(r.machine)
            val old = rows[r.ref]
            val fields = LinkedHashMap<String, Any?>(old?.fields ?: m.context.mapValues { (_, t) -> if (t == Ty.BOOL) false else null })
            fields[m.key] = r.key.toLong()
            fields.putAll(r.fields)
            rows[r.ref] = Row(r.to, fields)
        }
        return w.copy(rows = rows, ghost = w.ghost.copy(entered = w.ghost.entered + g.associate { it.ref to w.now }))
    }

    /** What the specification allows, before a violating step, for the keys the step touches. */
    private fun allowedFrom(worlds: List<World>, g: List<TraceRow>): List<String> {
        val out = mutableListOf<String>()
        out += "worlds before the step: ${worlds.size}${if (worlds.size == 3) " or more (the first is shown)" else ""}"
        val w = worlds.firstOrNull() ?: return out
        out += worldLine(program, w)
        for (r in g.distinctBy { it.ref }) {
            val m = program.machines.getValue(r.machine)
            val row = w.rows[r.ref]
            if (row == null) { out += "${r.ref} does not exist" + if (m.startIn != null) "; it can be created in ${m.startIn.joinToString(", ")}" else if (m.spawnedBy == Tier.OUTSIDE) "; it can be created" else ""; continue }
            out += "from ${r.ref} ${row.state}:"
            for (e in m.events.values) {
                val cmds: List<Cmd> = when (e.tier) {
                    Tier.OUTSIDE -> kernel.product(e.payload.map { (n, t) -> n to program.domain(n, t) }).map { Cmd.Send(m.name, r.key, e.name, it) }
                    Tier.ENV -> listOf(Cmd.Env(m.name, r.key, e.name))
                    Tier.INSIDE -> emptyList()
                }
                for (c in cmds) {
                    val o = commit(w, c)
                    out += "  ${c.describe()}: " + if (o.applied) "-> ${o.world.rows[r.ref]?.state}" else "refused (${o.reason})"
                }
            }
        }
        return out
    }
}

object TraceReport {
    /** Allowed by the rules, with no move of others and no value the trace left out assumed, and no property broken. */
    fun plain(s: StepResult) = s.verdict == Verdict.ALLOWED && s.assumed.isEmpty() && s.assumedValues.isEmpty() && s.broken.isEmpty()

    /** The steps a report lists: the ones that are not plainly allowed (every step with `verbose`), at most LISTED_MAX of them; the rest are counted. */
    class Listed(val all: Boolean, val steps: List<StepResult>, val omitted: Int)

    fun listed(r: TraceResult): Listed {
        if (r.options.verbose) return Listed(true, r.steps, 0)
        val not = r.steps.filter { !plain(it) }
        return Listed(false, not.take(LISTED_MAX), maxOf(0, not.size - LISTED_MAX))
    }

    private fun plural(n: Int, one: String, many: String = one + "s") = "$n ${if (n == 1) one else many}"

    private fun step(s: StepResult): String = buildString {
        appendLine("  ${s.n}. t=${s.rows[0].at}  ${s.rows.joinToString("; ") { it.show() }}")
        appendLine("       ${s.verdict.label}" + (if (s.assumedValues.isEmpty()) "" else ", assuming ${s.assumedValues.joinToString(", ")}") + when {
            s.explainedBy.isNotEmpty() -> ": " + s.explainedBy.take(3).joinToString(" | ") + if (s.explainedBy.size > 3) " (+${s.explainedBy.size - 3} more)" else ""
            s.note != null -> ": ${s.note}"
            else -> ""
        } + (if (s.assumed.isEmpty()) "" else "; after ${s.assumed.size} unrecorded move${if (s.assumed.size == 1) "" else "s"} assumed: ${s.assumed.joinToString(", ")}") + s.broken.joinToString("") { "; the rules allow it, but it breaks property ${it.property}: ${it.detail}" })
    }

    fun text(file: String, specPath: String, r: TraceResult, trace: Trace): String = buildString {
        val c = r.steps.groupingBy { it.verdict }.eachCount()
        val listed = listed(r)
        appendLine("Trace check of $file")
        appendLine("specification: $specPath (${r.program.name}, rules ${r.program.rules})")
        appendLine("covers: " + r.program.machines.keys.joinToString(", ") { "$it=${trace.covers[it] ?: "all"}" } +
            "; coverage: " + r.program.machines.keys.joinToString(", ") { "$it=${if (r.program.isComplete(it)) "complete" else "partial"}" })
        appendLine("${trace.rows.size} rows, ${r.steps.size} steps checked" + if (r.capped) " (a world set was capped)" else "")
        appendLine("steps: ${c[Verdict.ALLOWED] ?: 0} allowed, ${c[Verdict.OUTSIDE] ?: 0} outside flow, ${c[Verdict.NOT_COVERED] ?: 0} not covered, ${plural(c[Verdict.VIOLATION] ?: 0, "violation")}; " +
            "${r.assumedMoves} with unrecorded moves assumed, ${r.assumedValues} allowed assuming a value the trace left out")
        appendLine()
        appendLine(if (listed.all) "Every step:" else "Steps that are not plainly allowed (--verbose lists every step):")
        if (listed.steps.isEmpty()) appendLine("  none")
        for (s in listed.steps) append(step(s))
        if (listed.omitted > 0) appendLine("  ... ${plural(listed.omitted, "more step")} not listed (the counts above are of every step)")
        if (r.unknownStates.isNotEmpty()) {
            appendLine()
            appendLine("States a row names that the specification does not have (a step that names one is not covered when the machine's coverage is partial; --strict fails it):")
            for ((k, n) in r.unknownStates) appendLine("  $k: ${plural(n, "row")}")
        }
        appendLine()
        val v = r.violation
        val b = r.propertyBroken
        val capNote = if (r.capped) " (the world set was capped: this may be a false ${if (v != null) "violation" else "finding"}; exit 2)" else ""
        if (v != null && (b == null || v.n <= b.n)) {
            appendLine("Verdict: VIOLATION at step ${v.n} (line ${v.rows[0].line}): ${v.rows.joinToString("; ") { it.show() }}$capNote")
            v.property?.let { appendLine("  property $it") }
            appendLine("  ${v.reason}")
            appendLine("  What the specification allows from the worlds before this step:")
            for (l in r.allowedFrom) appendLine("    $l")
        } else if (b != null) {
            appendLine("Verdict: PROPERTY BROKEN at step ${b.n} (${b.broken.joinToString(", ") { it.property }})$capNote")
            for (x in b.broken) appendLine("  ${x.property}: ${x.detail}")
            appendLine("  The step is allowed by the rules, and the property is broken in every world the trace so far leaves.")
        } else if (r.capped) {
            appendLine("Verdict: not decided: a world set was capped at ${r.options.cap} worlds, so the trace is neither accepted nor refused (exit 2)")
        } else {
            val counts = "${r.steps.size} steps: ${c[Verdict.ALLOWED] ?: 0} allowed, ${c[Verdict.OUTSIDE] ?: 0} outside flow, ${c[Verdict.NOT_COVERED] ?: 0} not covered"
            val no = r.notAccepted()
            if (no.isNotEmpty()) appendLine("Verdict: not accepted: ${no.joinToString("; ")} ($counts)")
            else appendLine("Verdict: no violation ($counts)")
        }
    }

    fun json(file: String, r: TraceResult, rows: Int): Map<String, Any?> {
        val p = r.problem
        val c = r.steps.groupingBy { it.verdict }.eachCount()
        val listed = listed(r)
        return linkedMapOf(
            "trace" to file,
            "program" to r.program.name,
            "verdict" to when { p != null -> if (p.verdict == Verdict.VIOLATION) "violation" else "property broken"; r.capped -> "not decided"; r.notAccepted().isNotEmpty() -> "not accepted"; else -> "no violation" },
            "exit" to r.exitCode(),
            "capped" to r.capped,
            "counts" to linkedMapOf(
                "rows" to rows, "steps" to r.steps.size, "allowed" to (c[Verdict.ALLOWED] ?: 0), "outsideFlow" to (c[Verdict.OUTSIDE] ?: 0), "notCovered" to (c[Verdict.NOT_COVERED] ?: 0),
                "violations" to (c[Verdict.VIOLATION] ?: 0), "propertiesBroken" to (if (p != null && p.verdict != Verdict.VIOLATION) 1 else 0),
                "assumedMoves" to r.assumedMoves, "assumedValues" to r.assumedValues,
            ),
            "unknownStates" to LinkedHashMap(r.unknownStates),
            "notAccepted" to (if (p == null && !r.capped) r.notAccepted() else emptyList()),
            "problemAtStep" to p?.n,
            "property" to (p?.property ?: p?.broken?.firstOrNull()?.property),
            "reason" to (p?.reason ?: p?.broken?.firstOrNull()?.detail),
            "listed" to linkedMapOf("all" to listed.all, "steps" to listed.steps.size, "omitted" to listed.omitted),
            "steps" to listed.steps.map { s ->
                linkedMapOf("step" to s.n, "line" to s.rows[0].line, "rows" to s.rows.map { it.show() }, "verdict" to s.verdict.label,
                    "explainedBy" to s.explainedBy, "assumed" to s.assumed, "assumedValues" to s.assumedValues, "worldsBefore" to s.worldsBefore, "worldsAfter" to s.worldsAfter)
            },
        )
    }
}
