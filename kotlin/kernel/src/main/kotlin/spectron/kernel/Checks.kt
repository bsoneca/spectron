package spectron.kernel

import java.nio.file.Path

// The kernel's checks as functions: what Main prints and writes, and what a service's test suite calls.
// A check returns its exit status, its text report and the machine-readable report; it never exits the process.

data class CheckRun(val exit: Int, val text: String, val json: Map<String, Any?>) {
    /** The line of the text report that gives its verdict. */
    val verdictLine get() = text.lineSequence().firstOrNull { it.startsWith("Verdict: ") } ?: ""
}

/** A path as the user would type it: relative to the working directory when it is inside it. */
fun shownPath(p: Path): String {
    val cwd = Path.of("").toAbsolutePath()
    val abs = p.toAbsolutePath().normalize()
    return if (abs.startsWith(cwd)) cwd.relativize(abs).toString() else abs.toString()
}

object Checks {
    /** Check 1; exit 0 when every chart check passes and every property holds, 1 when one fails; an error is Main's exit 2. */
    fun spec(program: Program): CheckRun {
        val result = Explorer(program).run()
        val holds = result.chart.all { it.ok } && result.properties.values.all { it.ok }
        return CheckRun(if (holds) 0 else 1, SpecReport.text(result), SpecReport.json(result))
    }

    fun spec(path: Path): CheckRun = spec(Program.load(path))

    /** Check 3 with the specification named by `spec`, or else by the trace's header (relative to the trace file). */
    fun trace(trace: Path, spec: Path? = null, options: TraceOptions = TraceOptions()): CheckRun {
        val t = TraceParser.parse(trace)
        val specPath = spec
            ?: t.spec?.let { (trace.toAbsolutePath().parent ?: Path.of(".")).resolve(it).normalize() }
            ?: throw TraceError("no specification: the trace has no header with \"spec\" and there is no --spec")
        return run(trace, t, Program.load(specPath), shownPath(specPath), options)
    }

    fun trace(trace: Path, program: Program, specShown: String, options: TraceOptions = TraceOptions()): CheckRun = run(trace, TraceParser.parse(trace), program, specShown, options)

    private fun run(path: Path, t: Trace, program: Program, specShown: String, options: TraceOptions): CheckRun {
        val file = path.toString()
        if (t.snapshot) {
            if (t.rows.isEmpty() && !options.allowEmpty) throw TraceError("$file: the snapshot has no rows: an export that found nothing is not a pass (--allow-empty says an empty one is meant)")
            val r = SnapshotCheck(program, t).run()
            return CheckRun(r.exitCode(), SnapshotReport.text(file, specShown, r), SnapshotReport.json(file, r))
        }
        val r = TraceCheck(program, t, options = options).run()
        return CheckRun(r.exitCode(), TraceReport.text(file, specShown, r, t), TraceReport.json(file, r, t.rows.size))
    }
}
