package spectron.kernel

import com.fasterxml.jackson.databind.ObjectMapper
import java.nio.file.Files
import java.nio.file.Path

// The table: what one instance's arrow does, for every state, every field value, every event and every payload within the bounds, as the kernel answers it.
// It exists so another implementation of the chart semantics can be asked the same questions (the oracle rows of run.sh).
//
// A line is one commit on a world of one instance of one machine (key 1), no other instance. An event the state does not take, a final
// state, an `ignore` and a guard that holds for none of the alternatives are all `refused`. A (state, event) pair some alternative of which
// spawns, sends or reads another instance is not a single-instance arrow: it is listed as skipped, with why, and has no line.
// Effects (`effect` steps) are not part of a line: a line is the state and the fields after the commit.

/** One line: the instance before (`state`, `fields`, the clock `now`), the event and its payload, and the answer. */
data class TableLine(
    val machine: String, val state: String, val fields: Map<String, Any?>, val now: Long,
    val event: String, val tier: Tier, val payload: Map<String, Any?>,
    /** The instance after the commit, or null when the commit was refused. */
    val target: String?, val after: Map<String, Any?>?,
    /** The kernel's reason for a refusal ("" when applied): the oracle accepts only an arrow's refusal, never a bad command or a cycle. */
    val reason: String = "",
)

/** A (state, event) pair with no line, and why: some of "reads", "spawn", "send". */
data class TableSkip(val machine: String, val state: String, val event: String, val why: List<String>)

class TableRun(val program: Program, val lines: List<TableLine>, val skipped: List<TableSkip>) {
    fun toJsonLines(): String = buildString {
        val m = ObjectMapper()
        fun put(o: Map<String, Any?>) = appendLine(m.writeValueAsString(o))
        put(linkedMapOf("kind" to "table", "program" to program.name, "rules" to program.rules))
        for (s in skipped) put(linkedMapOf("kind" to "skip", "machine" to s.machine, "state" to s.state, "event" to s.event, "why" to s.why))
        for (l in lines) put(linkedMapOf(
            "kind" to "line", "machine" to l.machine, "state" to l.state, "fields" to l.fields, "now" to l.now,
            "event" to l.event, "tier" to l.tier.name.lowercase(), "payload" to l.payload,
            "result" to (l.target?.let { linkedMapOf("target" to it, "fields" to l.after) } ?: "refused"), "reason" to l.reason,
        ))
    }
}

object Table {
    /** The key of the one instance a line is about. */
    const val KEY = 1

    fun build(program: Program): TableRun {
        val kernel = Kernel(program)
        val lines = mutableListOf<TableLine>()
        val skipped = mutableListOf<TableSkip>()
        for (m in program.machines.values) {
            // the arrows the kernel takes on an event: none for a final state or an ignored event
            fun taken(s: StateDef, e: String): List<Trans> = if (s.final || e in s.ignore) emptyList() else s.on[e].orEmpty()
            fun why(t: Trans): List<String> {
                val steps = t.actions.flatMap { m.actions[it].orEmpty() }
                val g = t.guard?.let { m.guards[it] }
                return listOfNotNull(
                    "reads".takeIf { g != null && (g.reads.isNotEmpty() || usesRead(g.spec)) },
                    "spawn".takeIf { steps.any { it is Step.Spawn } },
                    "send".takeIf { steps.any { it is Step.Send } },
                )
            }
            val single = mutableListOf<Pair<StateDef, EventDef>>()
            var usesNow = false
            for (s in m.states.values) for (e in m.events.values) {
                val alts = taken(s, e.name)
                val whys = alts.flatMap(::why).distinct()
                if (whys.isNotEmpty()) { skipped += TableSkip(m.name, s.name, e.name, whys); continue }
                single += s to e
                for (t in alts) {
                    if (t.guard?.let { usesNow(m.guards.getValue(it).spec) } == true) usesNow = true
                    if (t.actions.any { a -> m.actions[a].orEmpty().any { it is Step.SetF && it.value == Expr.Now || it is Step.Reduce && it.clock || it is Step.Effect && it.payload.any { p -> p.second == Expr.Now } } }) usesNow = true
                }
            }
            val clocks = if (usesNow) program.bounds.clock.ifEmpty { listOf(0L) } else listOf(program.now0)
            val fieldDomains = m.context.map { (n, ty) -> n to (if (n == m.key) listOf<Any?>(KEY.toLong()) else program.domain(n, ty).ifEmpty { listOf<Any?>(0L) }) }
            val fieldSets = product(fieldDomains)
            for (s in m.states.values) {
                val mine = single.filter { it.first === s }.map { it.second }
                if (mine.isEmpty()) continue
                for (fields in fieldSets) for (now in clocks) for (e in mine) {
                    val payloads = product(e.payload.map { (n, t) -> n to program.domain(n, t) }).let { if (e.tier == Tier.ENV) listOf(emptyMap()) else it }
                    for (payload in payloads) {
                        val ref = Ref(m.name, KEY)
                        val world = World(now, mapOf(ref to Row(s.name, fields)))
                        val o = when (e.tier) {
                            Tier.OUTSIDE -> kernel.commit(world, Cmd.Send(m.name, KEY, e.name, payload.filterValues { it != null }.mapValues { it.value as Any }))
                            Tier.ENV -> kernel.commit(world, Cmd.Env(m.name, KEY, e.name))
                            Tier.INSIDE -> kernel.deliver(world, m.name, KEY, e.name, payload.filterValues { it != null }.mapValues { it.value as Any })
                        }
                        val row = o.world.rows[ref]
                        lines += TableLine(m.name, s.name, fields, now, e.name, e.tier, payload, if (o.applied) row?.state else null, if (o.applied) row?.fields else null, o.reason)
                    }
                }
            }
        }
        return TableRun(program, lines, skipped)
    }

    /** Every combination of the domains, the first domain varying slowest; an absent (null) field is kept as null. */
    private fun product(domains: List<Pair<String, List<Any?>>>): List<Map<String, Any?>> =
        domains.fold(listOf(linkedMapOf<String, Any?>())) { acc, (name, values) -> acc.flatMap { m -> values.map { v -> LinkedHashMap(m).also { it[name] = v } } } }
            .map { it as Map<String, Any?> }

    private fun usesRead(s: Spec): Boolean = when (s) {
        is Spec.ExistsS -> true
        is Spec.NotS -> usesRead(s.spec)
        is Spec.AllS -> s.specs.any(::usesRead)
        is Spec.AnyS -> s.specs.any(::usesRead)
        is Spec.CmpS -> s.a is Expr.ReadField || s.b is Expr.ReadField
        else -> false
    }

    private fun usesNow(s: Spec): Boolean = when (s) {
        is Spec.NotS -> usesNow(s.spec)
        is Spec.AllS -> s.specs.any(::usesNow)
        is Spec.AnyS -> s.specs.any(::usesNow)
        is Spec.CmpS -> s.a == Expr.Now || s.b == Expr.Now
        is Spec.RuleS -> s.clock
        else -> false
    }

    fun run(path: Path): TableRun = build(Program.load(path))

    fun write(run: TableRun, out: Path) {
        out.toAbsolutePath().parent?.let { Files.createDirectories(it) }
        Files.writeString(out, run.toJsonLines())
    }
}
