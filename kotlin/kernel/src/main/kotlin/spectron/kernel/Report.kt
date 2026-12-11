package spectron.kernel

import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.databind.SerializationFeature

// Text and JSON reports, in the style of flows/signup/golden/v1.json.

object Json {
    val mapper: ObjectMapper = ObjectMapper().enable(SerializationFeature.INDENT_OUTPUT)
    fun write(v: Any?): String = mapper.writeValueAsString(v)
}

fun Cmd.toJson(): Map<String, Any?> = when (this) {
    is Cmd.Create -> mapOf("create" to linkedMapOf<String, Any?>("machine" to machine, "key" to key, "input" to input).apply { state?.let { put("state", it) } })
    is Cmd.Send -> mapOf("send" to mapOf("machine" to machine, "key" to key, "event" to event, "payload" to payload))
    is Cmd.Env -> mapOf("env" to mapOf("machine" to machine, "key" to key, "event" to event))
    is Cmd.Advance -> mapOf("advance" to to)
}

fun worldLine(program: Program, w: World): String =
    "t=${w.now}  " + w.rows.entries.sortedBy { it.key }.joinToString("  ") { (ref, row) ->
        val shown = row.fields.filter { (k, v) -> k != program.machines[ref.machine]?.key && v != null }
        "$ref ${row.state}" + if (shown.isEmpty()) "" else shown.entries.joinToString(prefix = " {", postfix = "}") { (k, v) -> "$k=$v" }
    } + w.outbox.joinToString("") { "  [outbox ${it.ref} ${it.effect}]" }

object SpecReport {
    fun text(r: SpecResult): String = buildString {
        val p = r.program
        val b = p.bounds
        appendLine("Whole-app evaluation of ${p.name}, rules ${p.rules}")
        appendLine("bounds: ${b.instances} instances, contacts ${b.contacts}, clock ${b.clock}" +
            (if (b.values.isEmpty()) "" else ", values ${b.values}") + (b.depth?.let { ", depth $it" } ?: ", to a fixpoint"))
        if (r.explored) appendLine("explored ${r.worlds} worlds, ${r.commits} commits" + if (r.depthLimited) " (stopped by depth ${b.depth}, not a fixpoint)" else "")
        else appendLine("exploration skipped: the chart checks failed")
        appendLine()
        appendLine("Chart checks")
        for (c in r.chart) appendLine("  ${if (c.ok) "ok  " else "FAIL"} ${c.check}${if (c.ok) "" else ": " + c.detail}")
        appendLine()
        if (!r.explored) return@buildString
        val stats = p.answers.stats
        if (stats == null) appendLine("Guards: ${r.guardEvaluations} evaluations (each guard is its spec: one source)")
        else appendLine("Guards: ${r.guardEvaluations} evaluations (a guard that is a rule is pronto's runtime's answer: ${stats.asked} asked of it, ${stats.questions} of them put to its sidecar, ${stats.asked - stats.questions} answered from the cache)")
        if (p.machines.values.any { m -> m.actions.values.any { steps -> steps.any { it is Step.Reduce } } }) {
            val red = stats ?: RulesStats(0, 0)
            appendLine("Actions: the writes of an action that is a rule are pronto's runtime's answer: ${red.reducedAsked} asked of it, ${red.reducedQuestions} of them put to its sidecar, ${red.reducedAsked - red.reducedQuestions} answered from the cache")
        }
        appendLine("Unreached states: ${if (r.unreached.isEmpty()) "none" else r.unreached.joinToString()}")
        appendLine()
        appendLine("Properties")
        val notes = p.properties.associate { it.name to it.note } + (NO_DROPPED_TRIGGERS to "No inside delivery is ignored.")
        val kernel = Kernel(p)
        for ((name, res) in r.properties) {
            appendLine("  $name: ${if (res.ok) "HOLDS" else "VIOLATED"}")
            appendLine("    ${notes[name]}")
            val ledger = res.ledger ?: continue
            appendLine("    shortest ledger: ${ledger.size} commands, ${ledger.count { it is Cmd.Create }} creates")
            appendLine("    violation: ${res.detail}")
            kernel.replay(ledger).forEachIndexed { i, (o, w) ->
                appendLine("    ${i + 1}. ${ledger[i].describe()}")
                if (!o.applied) appendLine("         refused: ${o.reason}")
                for (d in o.dropped) appendLine("         $d")
                appendLine("         ${worldLine(p, w)}")
            }
            appendLine()
        }
    }

    fun json(r: SpecResult): Map<String, Any?> {
        val p = r.program
        return linkedMapOf(
            "program" to p.name,
            "rules" to p.rules,
            "explored" to r.explored,
            "depthLimited" to r.depthLimited,
            "worlds" to r.worlds,
            "commits" to r.commits,
            "guardEvaluations" to r.guardEvaluations,
            "chart" to r.chart.map { mapOf("check" to it.check, "ok" to it.ok, "detail" to it.detail) },
            "unreached" to r.unreached,
            "properties" to r.properties.mapValues { (_, res) ->
                if (!r.explored) return@mapValues linkedMapOf<String, Any?>("holds" to null, "ran" to false)
                linkedMapOf<String, Any?>("ran" to true, "holds" to res.ok, "violated" to !res.ok, "shortest" to res.ledger?.size).apply {
                    res.ledger?.let { put("ledger", it.map(Cmd::toJson)) }
                    res.detail?.let { put("detail", it) }
                }
            },
        )
    }
}
