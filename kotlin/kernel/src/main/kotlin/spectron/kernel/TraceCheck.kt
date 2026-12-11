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

/** The trace file's text: JSON lines, a header first, then one row per line (the format is in README.md, "The input formats"). Every error names the file, the line and the field. */
object TraceParser {
    private val mapper = ObjectMapper().enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
    private val MAX = BigInteger.valueOf(9007199254740991L)
    private val KEY_LIMIT = BigInteger.valueOf(Int.MAX_VALUE.toLong())
    private val COVERS = setOf("all", "own", "creation", "snapshot")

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
)

class TraceResult(
    val program: Program, val steps: List<StepResult>, val capped: Boolean,
    /** For a violation: what the specification allows from (the first of) the worlds before the step. */
    val allowedFrom: List<String>,
) {
    val violation get() = steps.firstOrNull { it.verdict == Verdict.VIOLATION }
    val propertyBroken get() = steps.firstOrNull { it.broken.isNotEmpty() }
    /** The first step that is a problem (forbidden, or allowed but breaking a property); the check stops there. */
    val problem get() = steps.firstOrNull { it.verdict == Verdict.VIOLATION || it.broken.isNotEmpty() }
    /** 0 no violation, 1 violation or property broken, 2 when a capped world set makes the finding unsure. */
    fun exitCode() = if (problem == null) 0 else if (capped) 2 else 1
}

class TraceCheck(private val program: Program, private val trace: Trace, private val cap: Int = 1000) {
    private val kernel = Kernel(program)
    init { if (trace.snapshot) throw TraceError("a snapshot trace has no steps: use SnapshotCheck (Checks.trace dispatches)") }
    private fun covered(machine: String) = trace.covers[machine] ?: "all"

    fun run(): TraceResult {
        for (c in trace.covers.keys) if (c !in program.machines) throw TraceError("${trace.path}:${trace.headerLine}: covers names the machine $c, which is not in the specification")
        var worlds = listOf(kernel.initialWorld())
        var capped = false
        val results = mutableListOf<StepResult>()
        var lastAt = Long.MIN_VALUE
        for ((idx, g) in groups().withIndex()) {
            val n = idx + 1
            val at = g[0].at
            for (r in g) if (r.at != at) throw TraceError("${trace.path}:${r.line}: rows of one tx must share `at`")
            if (at < lastAt) throw TraceError("${trace.path}:${g[0].line}: `at` $at goes back in time (previous $lastAt)")
            lastAt = at
            for (r in g) if (r.machine !in program.machines) throw TraceError("${trace.path}:${r.line}: no machine ${r.machine} in the specification")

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
                    return TraceResult(program, results, capped, allowedFrom(pre.take(3), g))
                }
                // an unbridged gap that is no violation: the row's tracked state is taken to be its `from` (noted), and the row is judged as a normal step
                pre = gap.worlds; assumed = gap.assumed; gapNote = gap.note
            }
            val contra = contradiction(pre, g)
            if (contra != null) {
                results += StepResult(n, g, Verdict.VIOLATION, emptyList(), contra, null, pre.size, 0)
                return TraceResult(program, results, capped, allowedFrom(pre.take(3), g))
            }
            val matched = LinkedHashMap<String, World>()
            val broken = LinkedHashMap<String, List<Violation>>()
            val flow = LinkedHashSet<String>(); val env = LinkedHashSet<String>()
            for (w in pre) for (cmd in candidates(g)) {
                val o = kernel.commit(w, cmd)
                if (!o.applied || !matches(g, w, o.world)) continue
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
                results += StepResult(n, g, v, by.toList(), worldsBefore = pre.size, worldsAfter = worlds.size, note = gapNote, broken = hit, assumed = assumed)
                if (hit.isNotEmpty()) return TraceResult(program, results, capped, emptyList())
                continue
            }
            // nothing explains it
            val (property, reason) = violationReason(g, pre)
            if (reason != null) {
                results += StepResult(n, g, Verdict.VIOLATION, emptyList(), reason, property, pre.size, 0, note = gapNote)
                return TraceResult(program, results, capped, allowedFrom(pre.take(3), g))
            }
            worlds = pre.map { observe(it, g) }
            results += StepResult(n, g, Verdict.NOT_COVERED, emptyList(), worldsBefore = pre.size, worldsAfter = worlds.size,
                note = (if (gapNote == null) "" else "$gapNote; ") + "no declared arrow explains it and ${g.map { it.machine }.distinct().joinToString()} is partial: the observed rows are taken as they are")
        }
        return TraceResult(program, results, capped, emptyList())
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
                val o = kernel.commit(x, c)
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

    private fun groups(): List<List<TraceRow>> {
        val out = mutableListOf<MutableList<TraceRow>>()
        var lastTx: String? = null
        for (r in trace.rows) {
            if (r.tx != null && r.tx == lastTx) out.last() += r else out += mutableListOf(r)
            lastTx = r.tx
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

    private fun candidates(g: List<TraceRow>): List<Cmd> {
        val out = mutableListOf<Cmd>()
        for (r in g.distinctBy { it.ref }) {
            val m = program.machines.getValue(r.machine)
            if (r.from == null) {
                if (m.spawnedBy != Tier.OUTSIDE) continue
                for (input in createInputs(m, r.fields)) for (s in listOf<String?>(null) + (m.startIn ?: emptyList())) out += Cmd.Create(m.name, r.key, input, s)
            } else for (e in m.events.values) {
                if (r.event != null && e.name != r.event) continue
                when (e.tier) {
                    Tier.OUTSIDE -> for (p in kernel.product(e.payload.map { (n, t) -> n to (r.payload[n]?.let { v -> listOf(v) } ?: program.domain(n, t)) })) out += Cmd.Send(m.name, r.key, e.name, p)
                    Tier.ENV -> out += Cmd.Env(m.name, r.key, e.name)
                    Tier.INSIDE -> {}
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
            if (r.from != null && covered(r.machine) != "own" && tracked.all { it != null && it != r.from })
                return "${r.ref}: the trace says from ${r.from}, but the instance was ${tracked.filterNotNull().distinct().joinToString(" or ")}: a write the trace did not record"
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
            val o = kernel.commit(w, c)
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
                    val o = kernel.commit(w, c)
                    out += "  ${c.describe()}: " + if (o.applied) "-> ${o.world.rows[r.ref]?.state}" else "refused (${o.reason})"
                }
            }
        }
        return out
    }
}

object TraceReport {
    fun text(file: String, specPath: String, r: TraceResult, trace: Trace): String = buildString {
        appendLine("Trace check of $file")
        appendLine("specification: $specPath (${r.program.name}, rules ${r.program.rules})")
        appendLine("covers: " + r.program.machines.keys.joinToString(", ") { "$it=${trace.covers[it] ?: "all"}" } +
            "; coverage: " + r.program.machines.keys.joinToString(", ") { "$it=${if (r.program.isComplete(it)) "complete" else "partial"}" })
        appendLine("${trace.rows.size} rows, ${r.steps.size} steps checked" + if (r.capped) " (a world set was capped)" else "")
        appendLine()
        for (s in r.steps) {
            appendLine("  ${s.n}. t=${s.rows[0].at}  ${s.rows.joinToString("; ") { it.show() }}")
            appendLine("       ${s.verdict.label}" + when {
                s.explainedBy.isNotEmpty() -> ": " + s.explainedBy.take(3).joinToString(" | ") + if (s.explainedBy.size > 3) " (+${s.explainedBy.size - 3} more)" else ""
                s.note != null -> ": ${s.note}"
                else -> ""
            } + (if (s.assumed.isEmpty()) "" else "; after ${s.assumed.size} unrecorded move${if (s.assumed.size == 1) "" else "s"} assumed: ${s.assumed.joinToString(", ")}") + s.broken.joinToString("") { "; the rules allow it, but it breaks property ${it.property}: ${it.detail}" })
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
        } else {
            val c = r.steps.groupingBy { it.verdict }.eachCount()
            appendLine("Verdict: no violation (${r.steps.size} steps: ${c[Verdict.ALLOWED] ?: 0} allowed, ${c[Verdict.OUTSIDE] ?: 0} outside flow, ${c[Verdict.NOT_COVERED] ?: 0} not covered)")
        }
    }

    fun json(file: String, r: TraceResult): Map<String, Any?> = linkedMapOf(
        "trace" to file,
        "program" to r.program.name,
        "verdict" to when { r.problem == null -> "no violation"; r.problem!!.verdict == Verdict.VIOLATION -> "violation"; else -> "property broken" },
        "exit" to r.exitCode(),
        "capped" to r.capped,
        "problemAtStep" to r.problem?.n,
        "property" to (r.problem?.property ?: r.problem?.broken?.firstOrNull()?.property),
        "reason" to (r.problem?.reason ?: r.problem?.broken?.firstOrNull()?.detail),
        "steps" to r.steps.map { s ->
            mapOf("step" to s.n, "line" to s.rows[0].line, "rows" to s.rows.map { it.show() }, "verdict" to s.verdict.label,
                "explainedBy" to s.explainedBy, "assumed" to s.assumed, "worldsBefore" to s.worldsBefore, "worldsAfter" to s.worldsAfter)
        },
    )
}
