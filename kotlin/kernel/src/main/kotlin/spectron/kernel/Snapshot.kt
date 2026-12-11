package spectron.kernel

// Check 3, `covers: snapshot`: a table read once (each instance with its fields and its current state, no history).
// The question is only: does some world the specification reaches within its bounds show these rows? A breadth-first
// search from the empty world, so the witness is a shortest command sequence. Order, path, the outbox and the
// properties are not judged (check 1 judges properties).

class SnapshotResult(
    val program: Program,
    val trace: Trace,
    /** The commands that lead to a world showing every row (empty when the snapshot is the empty world); null when none was found. */
    val witness: List<Cmd>?,
    val worlds: Int,
    /** Rows that no world searched shows, even on its own. */
    val unmatched: List<TraceRow>,
    /** Why the snapshot cannot be searched with these bounds (exit 2). */
    val outOfBounds: String?,
) {
    fun exitCode() = if (outOfBounds != null) 2 else if (witness != null) 0 else 1
}

class SnapshotCheck(private val program: Program, private val trace: Trace) {
    private val kernel = Kernel(program)

    private fun shows(row: Row?, r: TraceRow): Boolean =
        row != null && row.state == r.to && r.fields.all { (k, v) -> row.fields[k] == v }

    fun run(): SnapshotResult {
        val rows = trace.rows
        for (r in rows) if (r.machine !in program.machines) throw TraceError("${trace.path}:${r.line}: no machine ${r.machine} in the specification")
        for (c in trace.covers.keys) if (c !in program.machines) throw TraceError("${trace.path}:${trace.headerLine}: covers names the machine $c, which is not in the specification")
        // every machine of the program must be named: an unlisted one would be an empty table, and every world with one of its rows would be pruned
        for (mn in program.machines.keys) if (mn !in trace.covers) throw TraceError("${trace.path}:${trace.headerLine}: the header's covers does not list the machine $mn: a snapshot names every machine of the specification (one left out would be taken as an empty table)")
        val seenRefs = HashSet<Ref>()
        for (r in rows) if (!seenRefs.add(r.ref)) throw TraceError("${trace.path}:${r.line}: ${r.ref} appears twice: a snapshot holds each instance once")
        // outside-spawned instances are created with the next unused key, up to the bound
        for ((mn, m) in program.machines) {
            val mine = rows.filter { it.machine == mn }
            if (m.spawnedBy == Tier.OUTSIDE && mine.size > program.bounds.instances)
                return SnapshotResult(program, trace, null, 0, emptyList(), "the snapshot has ${mine.size} $mn rows and the bounds allow ${program.bounds.instances}")
            if (m.spawnedBy == Tier.OUTSIDE && mine.map { it.key }.sorted() != (1..mine.size).toList())
                return SnapshotResult(program, trace, null, 0, emptyList(), "the keys of $mn are ${mine.map { it.key }.sorted()}, and the specification creates keys 1..n in order")
        }
        // a value no world within the bounds can hold is not a violation of the specification: the search cannot decide it
        for (r in rows) outsideBounds(r)?.let { return SnapshotResult(program, trace, null, 0, emptyList(), it) }
        val byRef = rows.associateBy { it.ref }
        val finals = program.machines.mapValues { (_, m) -> m.states.values.filter { it.final }.map { it.name }.toSet() }
        val everShown = HashSet<TraceRow>()
        val limit = program.bounds.depth

        val parent = ArrayList<Int>()
        val cmds = ArrayList<Cmd?>()
        val depths = ArrayList<Int>()
        val seen = HashSet<Pair<Long, Long>>()
        val queue = ArrayDeque<Pair<Int, World>>()
        var found = -1
        var cut: Int? = null // the first state the depth bound left unexpanded although a command could still move it

        fun witnessOf(i: Int): List<Cmd> {
            val out = ArrayList<Cmd>()
            var k = i
            while (parent[k] >= 0) { cmds[k]?.let { out += it }; k = parent[k] }
            return out.reversed()
        }
        // returns true when the world shows every row (the search ends)
        fun add(w: World, par: Int, cmd: Cmd?): Boolean {
            if (!seen.add(w.digest())) return false
            parent += par; cmds += cmd; depths += if (par < 0) 0 else depths[par] + 1
            val idx = parent.size - 1
            for (r in rows) if (r !in everShown && shows(w.rows[r.ref], r)) everShown += r
            if (rows.all { shows(w.rows[it.ref], it) } && w.rows.size == rows.size) { found = idx; return true }
            // prune: an instance the snapshot does not have, or a finished one that differs from the snapshot's
            if (w.rows.keys.any { it !in byRef }) return false
            for ((ref, row) in w.rows) if (row.state in finals.getValue(ref.machine) && row.state != byRef.getValue(ref).to) return false
            queue += idx to w
            return false
        }

        if (!add(kernel.initialWorld(), -1, null)) {
            search@ while (queue.isNotEmpty()) {
                val (index, world) = queue.removeFirst()
                if (limit != null && depths[index] >= limit) {
                    if (cut == null && kernel.enabledCommands(world).any { c -> kernel.commit(world, c).let { it.applied && it.world.digest() !in seen } }) cut = limit
                    continue
                }
                for (cmd in kernel.enabledCommands(world)) {
                    val o = kernel.commit(world, cmd)
                    if (!o.applied) continue
                    if (add(o.world, index, cmd)) break@search
                }
            }
        }
        val unmatched = if (found >= 0) emptyList() else rows.filter { it !in everShown }
        if (found < 0 && cut != null) return SnapshotResult(program, trace, null, parent.size, unmatched, "the search was cut by bounds.depth $cut before it ended: no world within $cut commands shows these rows, and a longer one might")
        return SnapshotResult(program, trace, if (found >= 0) witnessOf(found) else null, parent.size, unmatched, null)
    }

    /** Why a row's field value cannot be in any world within the bounds (null when it can): an input field takes its domain, any other int the clock or an instance key. */
    private fun outsideBounds(r: TraceRow): String? {
        val m = program.machines.getValue(r.machine)
        for ((name, v) in r.fields) {
            if (v == null || v is Boolean) continue
            val ty = m.context[name]
            val allowed: Set<Any?> = when {
                name in m.input -> program.domain(name, ty ?: Ty.INT).filterNotNull().toSet()
                name == m.key -> (1..program.bounds.instances).map { it.toLong() }.toSet()
                else -> (program.bounds.values[name] ?: (program.bounds.clock + (1..program.bounds.instances).map { it.toLong() })).toSet()
            }
            if (v !in allowed) return "line ${r.line}: ${r.ref} $name=$v is outside the bounds (${if (name in m.input) "values of $name" else "clock ${program.bounds.clock} and keys 1..${program.bounds.instances}"}: ${allowed.sortedBy { it.toString() }.joinToString(", ")})"
        }
        return null
    }
}

object SnapshotReport {
    private fun row(r: TraceRow) = "${r.ref} ${r.to}" + if (r.fields.isEmpty()) "" else " ${r.fields.entries.joinToString(", ", "{", "}") { "${it.key}=${it.value ?: "null"}" }}"

    fun text(file: String, specPath: String, r: SnapshotResult): String = buildString {
        val trace = r.trace
        appendLine("Snapshot check of $file")
        appendLine("specification: $specPath (${r.program.name}, rules ${r.program.rules})")
        appendLine("covers: " + r.program.machines.keys.joinToString(", ") { "$it=${trace.covers[it] ?: "snapshot"}" })
        appendLine("${trace.rows.size} rows, one world wanted that shows every one of them")
        for (x in trace.rows) appendLine("  ${row(x)}")
        appendLine()
        when {
            r.outOfBounds != null -> appendLine("Verdict: not decided: ${r.outOfBounds}")
            r.witness != null -> {
                appendLine("Verdict: reachable: a world the specification reaches shows these rows (witness: ${r.witness.size} commands)")
                r.witness.forEachIndexed { i, c -> appendLine("  ${i + 1}. ${c.describe()}") }
            }
            else -> {
                appendLine("Verdict: VIOLATION: no world the specification reaches within the bounds shows these rows (${r.worlds} worlds searched)")
                if (r.unmatched.isEmpty()) appendLine("  every row is shown by some reached world, but no reached world shows them all together")
                for (x in r.unmatched) appendLine("  no reached world shows: ${row(x)}")
            }
        }
    }

    fun json(file: String, r: SnapshotResult): Map<String, Any?> = linkedMapOf(
        "trace" to file,
        "program" to r.program.name,
        "kind" to "snapshot",
        "verdict" to when { r.outOfBounds != null -> "not decided"; r.witness != null -> "reachable"; else -> "violation" },
        "exit" to r.exitCode(),
        "worlds" to r.worlds,
        "witness" to r.witness?.map { it.describe() },
        "unmatched" to r.unmatched.map { row(it) },
        "outOfBounds" to r.outOfBounds,
    )
}
