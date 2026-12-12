package spectron

import spectron.kernel.OutView
import spectron.kernel.Projection
import spectron.kernel.Ref
import spectron.kernel.RowView
import spectron.kernel.describe
import spectron.kernel.worldLine

/** Text reports of a replay, in the style of the kernel's (the kernel's report). No wall time: the same run gives the same text. */
object ReplayReport {
    fun text(r: Replay, mode: String, specPath: String, failure: Failure?): String = buildString {
        val p = r.programUsed
        val b = p.bounds
        val rb = r.boundsUsed
        appendLine("Replay of ${r.adapterName} against ${p.name}, rules ${p.rules} ($specPath), ${when (mode) { "seq" -> "sequential"; "fault" -> "fault injection"; else -> "interleaved (one preemption)" }}")
        appendLine("bounds: ${b.instances} instances, contacts ${b.contacts}, clock ${b.clock}" + (if (b.values.isEmpty()) "" else ", values ${b.values}") +
            ", replay depth ${when (mode) { "seq" -> rb.depth.toString(); "fault" -> "${rb.prefix} prefix"; else -> "${rb.prefix} prefix + ${rb.suffix} suffix" }}")
        if (r.excludes.isNotEmpty()) appendLine("not compared: ${r.excludes.entries.joinToString("; ") { (m, f) -> "$m.${f.joinToString(",")}" }}")
        appendLine(counts(r, mode))
        if (mode == "inter" && r.declaredAborts.isNotEmpty()) appendLine(giveUps(r))
        appendLine()
        when (failure) {
            null -> appendLine("Verdict: CONFORMS (no difference within the bounds)")
            is SeqFailure -> sequential(r, failure)
            is FaultFailure -> fault(r, failure)
            is InterFailure -> interleaved(r, failure)
        }
        if (r.distinct.isNotEmpty()) {
            appendLine()
            appendLine("All differing pair x point runs, by their first difference (${r.distinct.values.sum()} runs):")
            for ((d, n) in r.distinct) appendLine("  $n x $d")
        }
    }

    private fun counts(r: Replay, mode: String): String {
        val s = r.stats
        return when (mode) {
            "seq" -> "product states visited: ${s.states}; commands replayed: ${s.commands}"
            "fault" -> "product states visited: ${s.states}; commands replayed: ${s.commands}; faults injected: ${s.faults}; " +
                (if (r.losesDeclared) "lost responses injected: ${s.lost}; " else "") + (if (r.latesDeclared) "late effects injected: ${s.late}; " else "") + (if (s.stallPass) "stalls injected: ${s.stalls}; " else "") + "retries: ${s.retries}"
            else -> "product states visited: ${s.states} in the prefix search + ${s.suffixStates} in suffixes; commands replayed: ${s.commands}; " +
                "pairs run: ${s.pairs}, as ${s.runs} pair x point runs (none pruned); A steps with no outside call: ${s.noCall}" +
                (if (r.reactions.isEmpty()) "" else "; reaction pairs: ${s.reactionPairs}, as ${s.reactionRuns} runs")
        }
    }

    /** The give-ups check.cue declares (`aborts`), and which of them this run saw: a declaration nothing used is a claim nothing tested. */
    private fun giveUps(r: Replay): String {
        val seen = r.declaredAborts.sorted().filter { (r.stats.giveUps[it] ?: 0L) > 0L }
        val never = r.declaredAborts.sorted().filter { (r.stats.giveUps[it] ?: 0L) == 0L }
        val head = "declared give-ups (check.cue aborts): "
        return if (seen.isEmpty()) head + "none happened in this run (declared: ${never.joinToString(", ")})"
        else head + seen.joinToString("; ") { "$it x${r.stats.giveUps[it]}" } + if (never.isEmpty()) "" else "; declared and never seen: ${never.joinToString(", ")}"
    }

    private fun StringBuilder.fault(r: Replay, f: FaultFailure) {
        appendLine("Verdict: DIFFERS (fault)")
        appendLine()
        val pre = r.trace(f.prefix)
        if (f.prefix.isEmpty()) appendLine("prefix: none (the empty world)") else { appendLine("prefix: ${f.prefix.size} commands, each conforming"); steps(r, pre, 0) }
        appendLine("world after the prefix: ${worldLine(r.programUsed, pre.world)}")
        appendLine()
        appendLine("command: ${f.act.cmd.describe()}" + variant(f.act))
        if (f.stall == "hung") {
            appendLine("its ${ordinal(f.k)} outside call (${f.label}) never answered (injected: the call stalled)")
            appendLine("STALL: the code did not give up on the call within ${f.bound} ms (--hang-ms): it sets no deadline on it, or one longer than that (or it gave the call up and kept the command running past that time), so a caller waits for as long as the outside does not answer")
            appendLine("must hold (check.cue faults): stall (the code gives up on a call that never answers by a deadline of its own)")
            return
        }
        appendLine("its ${ordinal(f.k)} outside call (${f.label}) " + if (f.stall != null) "never answered (injected: the call stalled), and the code gave up on it by its own deadline: " + (if (f.stall == "cancelled") "it cancelled the call" else "it left the call waiting, and the outside ended it after the command") else if (f.late) "timed out before it took effect, and took effect after the command (injected)" else if (f.lost) "took effect, and its answer was lost (injected)" else "failed before it reached the outside (injected)")
        appendLine("code reply: ${f.reply.show()}")
        appendLine("must hold after (check.cue faults): " + (if (f.stall != null) "stall, then " else "") + if (f.late) "late: retryable (the call took effect after the code gave up on it; the same command, run again, gives the specification's reply and world after one application: its effect is not made twice)" else if (f.lost) "lost: retryable (the call took effect; the same command, run again, gives the specification's reply and world after one application: its effect is not made twice)" else when (f.rule.after) {
            FaultRule.After.UNCHANGED -> "unchanged (the world is the one before the command, unless the code replied applied; then it is the specification's)"
            FaultRule.After.RETRYABLE -> "retryable (the same command, run again without the failure, gives the specification's reply and world)"
        })
        if (f.retry != null) appendLine("retry reply: ${f.retry.show()}")
        appendLine()
        if (f.afterReply) {
            val spec = r.kernel.commit(pre.world, f.act.cmd).applied.let { if (it) "applied" else "refused" }
            sideBySide("expected after the reply (specification)", f.expected, "observed after the reply (code)", f.observed)
            sentence(listOfNotNull(if (spec != "applied") "the code replied applied after the failure, the specification $spec the command" else "the code replied applied after the failure, and a caller told that does not retry, but the world is not the specification's after the command") + difference(f.expected, f.observed))
            return
        }
        sideBySide(if (f.rule.after == FaultRule.After.RETRYABLE) "expected after the retry (specification)" else "expected (specification)", f.expected,
            if (f.rule.after == FaultRule.After.RETRYABLE) "observed after the retry (code)" else "observed (code)", f.observed)
        val replyDiff = f.retry?.let { rr -> val spec = r.kernel.commit(pre.world, f.act.cmd).applied.let { if (it) "applied" else "refused" }; if (rr.kind() == spec) null else "the retry: specification $spec, code ${rr.show()}" }
        sentence(difference(f.expected, f.observed) + listOfNotNull(replyDiff))
    }

    private fun StringBuilder.sequential(r: Replay, f: SeqFailure) {
        appendLine("Verdict: DIFFERS")
        appendLine("shortest sequence: ${f.path.size} commands")
        appendLine()
        val t = r.trace(f.path)
        steps(r, t, 0)
        appendLine()
        val last = t.steps.size - 1
        val replyDiff = replyDifference(t, last)
        sideBySide("expected (specification)", t.expected, "observed (code)", t.observed)
        val diffs = difference(t.expected, t.observed)
        sentence(listOfNotNull(replyDiff) + diffs)
    }

    private fun StringBuilder.steps(r: Replay, t: Replay.Trace, offset: Int) {
        for ((i, s) in t.steps.withIndex()) {
            appendLine("  ${offset + i + 1}. ${s.cmd.describe()}" + if (s.variant.isEmpty()) "" else "  [input: ${s.variant}]")
            val spec = if (t.specOutcomes[i].applied) "applied" else "refused"
            appendLine("       code: ${t.codeReplies[i].show()}; specification: $spec" + if (replyDifference(t, i) != null) "   <- the replies differ" else "")
        }
    }

    private fun replyDifference(t: Replay.Trace, i: Int): String? {
        if (i < 0) return null
        val spec = if (t.specOutcomes[i].applied) "applied" else "refused"
        val code = t.codeReplies[i]
        return if (code.kind() == spec) null else "command ${i + 1}: specification $spec, code ${code.show()}"
    }

    private fun StringBuilder.sentence(diffs: List<String>) {
        if (diffs.isEmpty()) return
        appendLine("Difference: ${diffs.first()}" + if (diffs.size > 1) " (and ${diffs.size - 1} more)" else "")
    }

    private fun StringBuilder.interleaved(r: Replay, f: InterFailure) {
        appendLine("Verdict: DIFFERS (interleaved)")
        appendLine()
        interleavedBody(r, f)
        val weaker = r.repliesOnly
        if (weaker != null && weaker != f) {
            appendLine()
            appendLine("Also, found earlier in the search, a difference in replies alone (the world is some serial order's):")
            appendLine()
            interleavedBody(r, weaker)
        }
    }

    private fun StringBuilder.interleavedBody(r: Replay, f: InterFailure) {
        val pre = r.trace(f.prefix)
        if (f.prefix.isEmpty()) appendLine("prefix: none (the empty world)") else { appendLine("prefix: ${f.prefix.size} commands, each conforming"); steps(r, pre, 0) }
        appendLine("world after the prefix: ${worldLine(r.programUsed, pre.world)}")
        appendLine()
        appendLine("A: ${f.a.cmd.describe()}" + variant(f.a))
        appendLine("B: ${f.b.cmd.describe()}" + variant(f.b))
        appendLine("A was parked before its ${ordinal(f.k)} outside call (${f.parkedAt})" + when {
            f.kind == PairKind.HANG -> "."
            f.blocked -> "; B made no progress while A was held, so A resumed first and B ended after it (only the order A;B is serial)."
            else -> "; B ran to completion; then A resumed."
        })
        if (f.reaction != null) appendLine("B answers A's effect ${f.reaction}, so only the order A;B is serial.")
        if (f.kind == PairKind.HANG) { appendLine("HANG: ${f.detail}"); return }
        val snap = r.adapterSnapshot()
        val ran = r.runPairOnce(snap, pre.world.now.toInt(), f.a, f.b, f.k)
        appendLine("code replies: A ${ran.ra.show()}; B ${ran.rb.show()}")
        appendLine()
        val serials = r.serials(pre.world, f.a, f.b, ran.ra, ran.rb, ran.observed, causal = f.reaction != null || f.blocked)
        if (f.kind == PairKind.STAYS) {
            appendLine("While A was parked, after B: " + r.programUsed.let { worldLineOf(it, ran.mid!!) })
            appendLine("When A resumed and finished: " + worldLineOf(r.programUsed, ran.observed))
            appendLine()
            for (s in serials) appendLine("serial order ${s.name} predicts: " + (s.replies.joinToString(", ") { (who, k) -> "$who $k" }.ifEmpty { "nothing" }) +
                (if (s.conforms) " (the pair conforms to it)" else if (s.world.project(r.excludes) == ran.observed) " (the same world, other replies)" else ""))
            appendLine()
            appendLine("The end world is a serial order's, but a row left a state it must stay in while A was parked.")
            sentence(listOf(f.detail))
            return
        }
        if (f.kind == PairKind.SUFFIX) {
            val s = serials.first { it.conforms }
            appendLine("The pair conforms to the serial order ${s.name}: " + s.replies.joinToString(", ") { (who, k) -> "$who $k" })
            appendLine("Continuing sequentially from there, the code differs; shortest sequence after the pair: ${f.suffix.size} commands")
            appendLine()
            val t = r.trace(f.suffix, s.world, r.adapterSnapshot())
            steps(r, t, f.prefix.size + 2)
            appendLine()
            sideBySide("expected (specification)", t.expected, "observed (code)", t.observed)
            sentence(listOfNotNull(replyDifference(t, t.steps.size - 1)) + difference(t.expected, t.observed))
            return
        }
        val diffsBy = serials.map { s -> s to (s.replies.mapNotNull { (who, k) -> val c = if (who == "A") ran.ra else ran.rb; if (c.kind() == k) null else "$who: specification $k, code ${c.show()}" } + difference(s.world.project(r.excludes), ran.observed)) }
        for ((s, d) in diffsBy) {
            appendLine("serial order ${s.name} predicts: " + (s.replies.joinToString(", ") { (who, k) -> "$who $k" }.ifEmpty { "nothing" }))
            sideBySide("predicted", s.world.project(r.excludes), "observed", ran.observed)
            appendLine()
        }
        val crashes = listOfNotNull(ran.ra.takeIf { it is Reply.Crashed }?.let { "A crashed: ${it.show()}" }, ran.rb.takeIf { it is Reply.Crashed }?.let { "B crashed: ${it.show()}" })
        val closest = diffsBy.minByOrNull { it.second.size }!!.let { it.first to crashes + it.second }
        appendLine(if (f.kind == PairKind.REPLIES_ONLY) "The observed world is a serial order's, but its replies are not." else "The observed outcome matches no serial order.")
        sentence(closest.second)
    }

    private fun worldLineOf(p: spectron.kernel.Program, pr: Projection): String =
        if (pr.rows.isEmpty()) "(no rows)" else pr.rows.entries.joinToString("; ") { (ref, row) -> "$ref ${row.state}" }

    private fun variant(s: Act) = if (s.variant.isEmpty()) "" else "  [input: ${s.variant}]"
    private fun ordinal(k: Int) = when (k) { 1 -> "1st"; 2 -> "2nd"; 3 -> "3rd"; else -> "${k}th" }

    private fun fields(m: Map<String, Any?>) = if (m.isEmpty()) "" else m.entries.sortedBy { it.key }.joinToString(prefix = " {", postfix = "}") { "${it.key}=${it.value}" }
    private fun row(r: RowView?) = r?.let { "${it.state}${fields(it.fields)}" } ?: "(absent)"
    private fun out(o: OutView, n: Int) = "${o.ref} ${o.effect}${fields(o.payload)}" + if (n > 1) " x$n" else ""

    /** The two worlds side by side, one line per row and outbox entry; `!` marks a line that differs. */
    fun StringBuilder.sideBySide(lt: String, l: Projection, rt: String, r: Projection) {
        val lines = ArrayList<Triple<Boolean, String, String>>()
        for (ref in (l.rows.keys + r.rows.keys).sorted()) {
            val a = l.rows[ref]; val b = r.rows[ref]
            lines += Triple(a != b, "$ref ${row(a)}", "$ref ${row(b)}")
        }
        for (o in (l.outbox.keys + r.outbox.keys).sortedBy { it.toString() }) {
            val a = l.outbox[o] ?: 0; val b = r.outbox[o] ?: 0
            lines += Triple(a != b, if (a == 0) "(no outbox ${o.ref} ${o.effect})" else "outbox ${out(o, a)}", if (b == 0) "(no outbox ${o.ref} ${o.effect})" else "outbox ${out(o, b)}")
        }
        val width = maxOf(lt.length, lines.maxOfOrNull { it.second.length } ?: 0)
        appendLine("    ${lt.padEnd(width)}  | $rt")
        for ((diff, a, b) in lines) appendLine("  ${if (diff) "!" else " "} ${a.padEnd(width)}  | $b")
    }

    fun difference(e: Projection, o: Projection, left: String = "specification", right: String = "code"): List<String> {
        val out = ArrayList<String>()
        for (ref in (e.rows.keys + o.rows.keys).sorted()) {
            val a = e.rows[ref]; val b = o.rows[ref]
            if (a == b) continue
            when {
                a == null -> out += "$ref: $left has no row, $right has ${b!!.state}"
                b == null -> out += "$ref: $left has ${a.state}, $right has no row"
                a.state != b.state -> out += "$ref.state: $left ${a.state}, $right ${b.state}"
                else -> for (k in (a.fields.keys + b.fields.keys).sorted()) if (a.fields[k] != b.fields[k]) out += "$ref.$k: $left ${a.fields[k] ?: "absent"}, $right ${b.fields[k] ?: "absent"}"
            }
        }
        for (ov in (e.outbox.keys + o.outbox.keys).sortedBy { it.toString() }) {
            val a = e.outbox[ov] ?: 0; val b = o.outbox[ov] ?: 0
            if (a != b) out += "outbox ${ov.ref} ${ov.effect}: $left $a, $right $b"
        }
        return out
    }
}
