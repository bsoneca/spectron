package spectron

import spectron.kernel.Kernel
import spectron.kernel.Mutate
import spectron.kernel.Program
import spectron.kernel.Projection
import spectron.kernel.World
import spectron.kernel.describe
import java.nio.file.Path

// The self-check by mutation (`gaps`): is each rule of the specification held by some row?
//
// The program's flow-tier arrows are mutated (kernel/Mutate.kt: drop-guard, retarget, drop-action, flip-guard, flip-cmp). Each mutant is run through
// the flow's rows that name the program, cheapest first (every `spec` and `trace` row, which need no code, then `seq`, `fault`, `inter`), with the gap
// bounds; the first row whose result differs from the same row's result on the program itself KILLS it. A mutant no row kills SURVIVES: either it
// means the same (equivalent), or it is a rule nobody checks (a gap). The survivors are pinned in the check (`gaps.expect`), so a new one or a closed one
// fails the row.
//
// The code is mutated too: each flag of the base adapter is flipped (`base~flag`, see Cli.kt) and the adapter's rows run on it. And the adapter's
// fingerprint is probed: two concrete states with the same (specification world, fingerprint) must behave the same.
//
// "Survives" means within the gap bounds only. Env arrows and properties are not mutated.

/** What a row said: its exit status and its verdict lines (counts and prose do not count). */
internal data class Said(val exit: Int, val verdict: List<String>)

private val VERDICT_LINE = Regex("^Verdict|^Difference|: (HOLDS|VIOLATED)|^ +no reached world shows: ")

/** A count in parentheses ("(9175 worlds searched)", "(and 2 more)") says how much was looked at, not what was found. */
private val COUNT = Regex(" \\((?:and )?\\d+ (?:worlds searched|more)\\)")

/** The lines of a report that carry a verdict, with the counts taken out: what `gaps` compares. */
internal fun verdictLines(report: String): List<String> = report.lines().filter { VERDICT_LINE.containsMatchIn(it) }.map { COUNT.replace(it, "") }

internal enum class Judgement { SAME, KILLED, NOT_DECIDED }

/** A mutant's result against the program's: a row that cannot run on the mutant (exit 2) has not decided anything, so it never kills. */
internal fun judge(baseline: Said, mutant: Said): Judgement = when {
    mutant == baseline -> Judgement.SAME
    mutant.exit == 2 && baseline.exit != 2 -> Judgement.NOT_DECIDED
    else -> Judgement.KILLED
}

/** `undecided` is the first row that exited 2 on the mutant (not a kill; the mutant is still tried on the other rows). */
data class MutantVerdict(val id: String, val killedBy: String?, val withoutCode: Boolean, val undecided: String? = null)
data class CodeVerdict(val id: String, val killedBy: String?, val undecided: String? = null)

/** Two concrete states with the same (specification world, fingerprint), reached by `reach` and by `other`, that differ after `ahead`. */
data class Divergence(val reach: List<Act>, val other: List<Act>, val ahead: List<Act>, val what: String)

class ProbeResult(val states: Int, val pairs: Int, val divergences: List<Divergence>)

class GapsResult(
    val flow: String, val program: Program, val spec: GapsSpec, val rowsRun: List<String>, val rowsSkipped: List<String>, val instances: Int,
    val mutants: List<MutantVerdict>, val codeBase: String?, val code: List<CodeVerdict>, val probeAdapter: String?, val probe: ProbeResult?,
) {
    /** Surviving ids in the order generated: specification mutants, then `code <base>~<flag>`. */
    val survivors: List<String> = mutants.filter { it.killedBy == null }.map { it.id } + code.filter { it.killedBy == null }.map { "code ${it.id}" }
    /** Mutants some row could not run on (exit 2): "not decided <id>", pinned in `expect` like a survivor, or the row fails. */
    val undecided: List<String> = mutants.filter { it.undecided != null }.map { "not decided ${it.id}" } + code.filter { it.undecided != null }.map { "not decided code ${it.id}" }
    private val pinnable get() = survivors + undecided
    val newGaps get() = pinnable.filter { it !in spec.expect }
    val closedGaps get() = spec.expect.filter { it !in pinnable }
    val ok get() = newGaps.isEmpty() && closedGaps.isEmpty() && probe?.divergences.isNullOrEmpty()
}

class Gaps(
    private val check: FlowCheck, private val root: Path, private val adapterFactory: (String) -> Adapter?,
    private val flags: (String) -> List<String> = ::flagsOf,
) {
    private val gs = check.gaps ?: throw ReplayError("${check.flow}: check.json has no gaps block")
    private val replayKinds = setOf("seq", "inter", "fault")
    private val rank = mapOf("spec" to 0, "trace" to 1, "seq" to 2, "fault" to 3, "inter" to 4)

    private val bounds: (ReplayBounds) -> ReplayBounds = { ReplayBounds(gs.depth ?: it.depth, gs.prefix ?: it.prefix, gs.suffix ?: it.suffix) }

    private fun said(row: Row, program: Program?, factory: (String) -> Adapter?): Said {
        val r = SpectronSuite.runRow(check, row, factory, root, program, bounds)
        return Said(r.exit, verdictLines(r.report))
    }

    fun run(): GapsResult {
        val program = Program.load(root.resolve(gs.program))
        val cap = gs.instances?.let { Mutate.withInstances(program, it) } ?: program
        fun programFor(row: Row, p: Program) = if (row.check in replayKinds || row.check == "spec") (gs.instances?.let { Mutate.withInstances(p, it) } ?: p) else p
        val used = check.rows.filter { it.check != "gaps" && it.program == gs.program && it.name !in gs.skip && it.check in rank }
            .sortedBy { rank.getValue(it.check) } // stable: rows keep the order of the overlay files within a kind
        val baseline = HashMap<String, Said>()
        fun baseline(row: Row) = baseline.getOrPut(row.name) {
            said(row, programFor(row, program), adapterFactory).also { if (it.exit == 2) throw ReplayError("gaps: the row ${row.name} does not run on the program itself (exit 2): run it alone to see why") }
        }

        val mutants = Mutate.all(program).map { m ->
            var killer: Row? = null; var undecided: String? = null
            for (row in used) {
                val s = said(row, programFor(row, m.program), adapterFactory)
                when (judge(baseline(row), s)) {
                    Judgement.SAME -> {}
                    Judgement.NOT_DECIDED -> if (undecided == null) undecided = row.name
                    Judgement.KILLED -> { killer = row; break }
                }
            }
            MutantVerdict(m.id, killer?.name, killer?.check.let { it == "spec" || it == "trace" }, undecided)
        }

        val code = ArrayList<CodeVerdict>()
        val base = gs.codeBase
        if (base != null) {
            val rows = check.rows.filter { it.adapter == base && it.name !in gs.skip && it.check in replayKinds }.sortedBy { rank.getValue(it.check) }
            for (flag in flags(base)) {
                val name = "$base~$flag"
                val factory = { n: String -> if (n == base) adapterFactory(name) else adapterFactory(n) }
                var killer: Row? = null; var undecided: String? = null
                for (row in rows) {
                    val s = said(row, programFor(row, program), factory)
                    when (judge(baseline(row), s)) {
                        Judgement.SAME -> {}
                        Judgement.NOT_DECIDED -> if (undecided == null) undecided = row.name
                        Judgement.KILLED -> { killer = row; break }
                    }
                }
                code += CodeVerdict(name, killer?.name, undecided)
            }
        }

        val probeName = gs.fingerprintAdapter
        val probe = probeName?.let { n ->
            val adapter = adapterFactory(n) ?: throw ReplayError("gaps.fingerprint.adapter: unknown adapter $n")
            fingerprintProbe(adapter, cap, check.exclude, gs.depth ?: check.replay.depth, gs.fingerprintDepth, gs.fingerprintPairs)
        }
        return GapsResult(
            check.flow, program, gs, used.map { it.name }, check.rows.filter { it.name in gs.skip }.map { it.name }, cap.bounds.instances,
            mutants, base, code, probeName, probe,
        )
    }
}

/**
 * The fingerprint probe. The sequential replay deduplicates on (specification world, fingerprint): a hidden bit that changes behaviour and is not
 * in the fingerprint hides a path, and the replay conforms. Here the same search (breadth first, up to `depth` commands) keeps the FIRST snapshot of
 * each product state; whenever another path reaches it, every enabled sequence of up to `ahead` commands is run from both, and any difference in a
 * reply or in observe() is reported. At most `maxPairs` pairs are compared; the search stops at the first divergence.
 */
fun fingerprintProbe(adapter: Adapter, program: Program, exclude: Map<String, Set<String>>, depth: Int, ahead: Int, maxPairs: Int): ProbeResult {
    val kernel = Kernel(program)
    class Node(val world: World, val snap: Any, val path: List<Act>)
    class Step(val path: List<Act>, val replies: List<String>, val seen: Projection)

    /** Every enabled sequence of up to `ahead` commands from this state, with the replies along it and what observe() shows after it. */
    fun future(node: Node): List<Step> {
        val out = ArrayList<Step>()
        fun go(world: World, snap: Any, path: List<Act>, replies: List<String>, left: Int) {
            for (cmd in kernel.enabledCommands(world)) for (variant in adapter.variants(cmd)) {
                adapter.restore(snap)
                val reply = adapter.apply(cmd, world.now.toInt(), variant, Points.NONE)
                val o = kernel.commit(world, cmd)
                val here = path + Act(cmd, variant)
                val now = replies + reply.kind()
                out += Step(here, now, adapter.observe().project(exclude))
                if (left > 1) go(if (o.applied) o.world else world, adapter.snapshot(), here, now, left - 1)
            }
        }
        go(node.world, node.snap, emptyList(), emptyList(), ahead)
        return out
    }

    fun differ(a: List<Step>, b: List<Step>): Pair<List<Act>, String>? {
        for (i in 0 until minOf(a.size, b.size)) {
            val x = a[i]; val y = b[i]
            if (x.replies != y.replies) return y.path to "reply to ${y.path.last().cmd.describe()}: ${x.replies.last()} from the first path's state, ${y.replies.last()} from the other's"
            if (x.seen != y.seen) return y.path to "observe() after ${y.path.joinToString("; ") { it.cmd.describe() }}: " + x.seen.diff(y.seen).first()
        }
        return if (a.size != b.size) emptyList<Act>() to "the two states enable ${a.size} and ${b.size} sequences" else null
    }

    adapter.reset()
    val seen = HashMap<String, Node>()
    val futures = HashMap<String, List<Step>>()
    val queue = ArrayDeque<Pair<Node, Int>>()
    val root = Node(kernel.initialWorld(), adapter.snapshot(), emptyList())
    seen[root.world.key() + "\u0001" + adapter.fingerprint()] = root
    queue += root to depth
    var pairs = 0
    val found = ArrayList<Divergence>()
    search@ while (queue.isNotEmpty()) {
        val (e, remaining) = queue.removeFirst()
        if (remaining == 0) continue
        for (cmd in kernel.enabledCommands(e.world)) for (variant in adapter.variants(cmd)) {
            adapter.restore(e.snap)
            adapter.apply(cmd, e.world.now.toInt(), variant, Points.NONE)
            val o = kernel.commit(e.world, cmd)
            val world = if (o.applied) o.world else e.world
            val key = world.key() + "\u0001" + adapter.fingerprint()
            val node = Node(world, adapter.snapshot(), e.path + Act(cmd, variant))
            val first = seen[key]
            if (first == null) { seen[key] = node; queue += node to remaining - 1; continue }
            if (pairs >= maxPairs) break@search
            pairs++
            val a = futures.getOrPut(key) { future(first) }
            val d = differ(a, future(node))
            if (d != null) { found += Divergence(first.path, node.path, d.first, d.second); break@search }
        }
    }
    return ProbeResult(seen.size, pairs, found)
}

object GapsReport {
    fun text(r: GapsResult): String = buildString {
        val s = r.spec
        appendLine("Gaps of ${r.flow}: the mutants of ${r.program.name} (${s.program}), run through the flow's rows")
        appendLine("bounds: ${r.instances} instances" + (if (r.instances != r.program.bounds.instances) " (the program's ${r.program.bounds.instances})" else "") +
            "; replay depth ${s.depth ?: "as the rows"}, interleaved prefix ${s.prefix ?: "as the rows"} + suffix ${s.suffix ?: "as the rows"}")
        appendLine("rows, cheapest first: ${r.rowsRun.joinToString(", ")}" + if (r.rowsSkipped.isEmpty()) "" else "; not used: ${r.rowsSkipped.joinToString(", ")}")
        appendLine()
        val killed = r.mutants.count { it.killedBy != null }
        appendLine("specification mutants: ${r.mutants.size}; killed without the code (checks 1 and 3): ${r.mutants.count { it.killedBy != null && it.withoutCode }}; killed: $killed; surviving: ${r.mutants.size - killed}")
        // a mutation that has no mutant to make is not a survivor and not a kill
        val none = Mutate.notApplicable(r.program)
        if (none.isNotEmpty()) appendLine("mutations that do not apply (no mutant, so neither a kill nor a survivor): ${none.joinToString("; ")}")
        appendLine()
        val width = (r.mutants.maxOfOrNull { it.id.length } ?: 0).coerceAtLeast("mutant".length)
        appendLine("  ${"mutant".padEnd(width)} | first row that kills it")
        for (m in r.mutants.filter { it.killedBy != null }) appendLine("  ${m.id.padEnd(width)} | ${m.killedBy}")
        val surviving = r.mutants.filter { it.killedBy == null }
        appendLine()
        if (surviving.isEmpty()) appendLine("surviving mutants (no row kills them): none")
        else { appendLine("surviving mutants (no row kills them):"); for (m in surviving) appendLine("  ${m.id}") }
        if (r.codeBase != null) {
            appendLine()
            val live = r.code.filter { it.killedBy == null }
            appendLine("code mutants of ${r.codeBase}: ${r.code.size}; surviving: ${live.size}")
            for (c in r.code) appendLine("  ${c.id} | " + (c.killedBy ?: "SURVIVES"))
        }
        if (r.probe != null) {
            appendLine()
            val p = r.probe
            if (p.divergences.isEmpty()) appendLine("fingerprint of ${r.probeAdapter}: no divergence (${p.pairs} pairs of states compared, d=${s.fingerprintDepth})")
            else for (d in p.divergences) {
                appendLine("fingerprint of ${r.probeAdapter}: DIVERGENCE after ${p.pairs} pairs of states compared (d=${s.fingerprintDepth})")
                appendLine("  one state, reached by: ${path(d.reach)}")
                appendLine("  the same (specification world, fingerprint), reached by: ${path(d.other)}")
                appendLine("  they differ after: ${path(d.ahead)}")
                appendLine("  ${d.what}")
            }
        }
        if (r.undecided.isNotEmpty()) {
            appendLine()
            appendLine("not decided (a row exited 2 on the mutant: an error, never a kill):")
            for (m in r.mutants.filter { it.undecided != null }) appendLine("  ${m.id} | ${m.undecided}")
            for (c in r.code.filter { it.undecided != null }) appendLine("  code ${c.id} | ${c.undecided}")
        }
        appendLine()
        for (id in r.newGaps) appendLine("new gap: $id")
        for (id in r.closedGaps) appendLine("gap closed: $id")
        appendLine(
            if (r.ok) "Verdict: survivors as pinned (${r.survivors.size} surviving${if (r.undecided.isEmpty()) "" else ", ${r.undecided.size} not decided"}, none new, none closed)"
            else "Verdict: DIFFERS from the pinned survivors (${r.newGaps.size} new, ${r.closedGaps.size} closed" + (if (r.probe?.divergences.isNullOrEmpty()) "" else ", fingerprint divergence") + ")"
        )
    }

    private fun path(p: List<Act>) = if (p.isEmpty()) "(the empty world)" else p.joinToString("; ") { it.cmd.describe() + (if (it.variant.isEmpty()) "" else " [${it.variant}]") }
}
