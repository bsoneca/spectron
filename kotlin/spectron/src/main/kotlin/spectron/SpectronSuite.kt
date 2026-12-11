package spectron

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import spectron.kernel.Checks
import spectron.kernel.Program
import java.nio.file.Files
import java.nio.file.Path

// One entry point to run a flow's rows from a service's own test suite (JUnit): the same rows run.sh asserts, without a shell.
// A service's build has no `cue`, so the rows are read from the committed flows/<flow>/check.json, which run.sh keeps equal to
// `cue export schema/program.cue schema/check.cue flows/<flow>/check*.cue -e check --out json`.

/** One row of the verdict table: `check` is spec, trace, seq, inter, fault, gaps or oracle; paths are relative to `root`. */
data class Row(
    val name: String, val check: String, val program: String, val adapter: String?, val trace: String?,
    val all: Boolean, val exit: Int, val contains: List<String>, val matches: List<String>, val args: List<String>,
)

/** `via` is the path the row ran on: "binary" (the `spectron` binary, this JVM its adapter) or "in-process" (this library's own replay). */
data class RowResult(val row: Row, val exit: Int, val report: String, val problems: List<String>, val via: String = "in-process") { val ok get() = problems.isEmpty() }

data class SuiteResult(val ran: List<RowResult>, val skipped: List<String>) {
    val failures get() = ran.filterNot { it.ok }
}

/** The `gaps` block of a check.json: see schema/check.cue. `null` bounds mean the flow's replay bounds. */
data class GapsSpec(
    val program: String, val depth: Int?, val prefix: Int?, val suffix: Int?, val instances: Int?, val skip: Set<String>,
    val codeBase: String?, val fingerprintAdapter: String?, val fingerprintDepth: Int, val fingerprintPairs: Int, val expect: List<String>,
)

/** A flow's check.json: what to compare, the replay bounds, the faults and reactions, and the rows in the order the overlay files give them. */
class FlowCheck(
    val flow: String, val spec: String, val replay: ReplayBounds, val exclude: Map<String, Set<String>>,
    val faults: Map<String, FaultRule>, val reactions: List<Reaction>, val rows: List<Row>, val gaps: GapsSpec? = null,
    /** Env events whose writer may give up on a lost race (check.cue `aborts`). */
    val aborts: Set<String> = emptySet(),
    /** The file this was read from (a real file the binary can read too), or "check.json" for a text parsed from memory. */
    val source: String = "check.json",
) {
    companion object {
        private val mapper = ObjectMapper()

        fun load(flowDir: Path): FlowCheck {
            val file = flowDir.resolve("check.json")
            if (!Files.isRegularFile(file)) throw ReplayError("$file: no check.json (run.sh checks it against `cue export`; see HOWTO.md, \"Adding a flow\")")
            return parse(Files.readString(file), file.toString())
        }

        fun parse(json: String, source: String = "check.json"): FlowCheck {
            val n = try { mapper.readTree(json) } catch (e: Exception) { throw ReplayError("$source: not JSON: ${e.message}") }
            fun strings(x: JsonNode?) = x?.map { it.asText() } ?: emptyList()
            val replay = n["replay"] ?: throw ReplayError("$source: no replay bounds")
            val bounds = ReplayBounds(replay["depth"].asInt(), replay["interleave"]?.get("prefix")?.asInt() ?: 3, replay["interleave"]?.get("suffix")?.asInt() ?: 2)
            val exclude = n["observe"]?.fields()?.asSequence()?.associate { (m, v) -> m to strings(v["exclude"]).toSet() } ?: emptyMap()
            val faults = n["faults"]?.fields()?.asSequence()?.associate { (label, v) ->
                label to FaultRule(when (val after = v["after"]?.asText() ?: "unchanged") {
                    "unchanged" -> FaultRule.After.UNCHANGED
                    "retryable" -> FaultRule.After.RETRYABLE
                    else -> throw ReplayError("$source: faults.$label.after: $after is neither unchanged nor retryable")
                }, when (val lost = v["lost"]?.asText()) {
                    null -> false
                    "retryable" -> true
                    else -> throw ReplayError("$source: faults.$label.lost: $lost is not retryable (the call took effect, so the world is never the one before the command: retryable is the only rule for a lost answer)")
                }, when (val late = v["late"]?.asText()) {
                    null -> false
                    "retryable" -> true
                    else -> throw ReplayError("$source: faults.$label.late: $late is not retryable (the call takes effect after the code gave up on it, so once it lands the world is never the one before the command: retryable is the only rule for a late effect)")
                }, when (val stall = v["stall"]) {
                    null -> false
                    else -> if (stall.isBoolean && stall.asBoolean()) true
                        else throw ReplayError("$source: faults.$label.stall: ${stall.asText()} is not true (a stalled call never reached the outside: it is judged by the label's after, once the code gave it up)")
                })
            } ?: emptyMap()
            val reactions = n["reactions"]?.map { Reaction(it["effect"].asText(), it["event"].asText()) } ?: emptyList()
            val rows = (n["expect"] ?: throw ReplayError("$source: no expect")).fields().asSequence().map { (name, r) ->
                Row(
                    name, r["check"].asText(), r["program"].asText(), r["adapter"]?.asText(), r["trace"]?.asText(), r["all"]?.asBoolean() ?: false,
                    r["exit"].asInt(), strings(r["contains"]), strings(r["matches"]), strings(r["args"]),
                )
            }.toList()
            val gaps = n["gaps"]?.let { g ->
                fun int(name: String) = g[name]?.asInt()
                GapsSpec(
                    g["program"].asText(), int("depth"), int("prefix"), int("suffix"), int("instances"), strings(g["skip"]).toSet(),
                    g["code"]?.get("base")?.asText(), g["fingerprint"]?.get("adapter")?.asText(), g["fingerprint"]?.get("depth")?.asInt() ?: 2,
                    g["fingerprint"]?.get("pairs")?.asInt() ?: 2000, strings(g["expect"]),
                )
            }
            return FlowCheck(n["flow"].asText(), n["spec"].asText(), bounds, exclude, faults, reactions, rows, gaps, strings(n["aborts"]).toSet(), source)
        }
    }
}

/** The `spectron` binary a suite hands its sequential and fault rows to: `SPECTRON` (a path), else `spectron` on PATH. */
object Binary {
    /** The binary to use, or null when none is asked for and none is on PATH; an error when `SPECTRON` names a file that cannot be run (a typo must not fall back to the other path). */
    fun find(env: (String) -> String? = System::getenv): Path? {
        env("SPECTRON")?.takeIf { it.isNotBlank() }?.let {
            val p = Path.of(it)
            if (!Files.isRegularFile(p) || !Files.isExecutable(p)) throw ReplayError("SPECTRON is set to $it, which is not an executable file: unset it to run on the library's own replay, or point it at the binary")
            return p
        }
        for (dir in (env("PATH") ?: "").split(java.io.File.pathSeparator)) {
            if (dir.isBlank()) continue
            val p = Path.of(dir, "spectron")
            if (Files.isRegularFile(p) && Files.isExecutable(p)) return p
        }
        return null
    }

    /**
     * Runs one replay row (`seq`, `fault` or `inter`) on the binary: the JVM here is the adapter. The binary is started as `spectron replay ... --adapter-parent`, which speaks
     * the protocol on its own stdin and stdout to this process; this process serves it from [adapterFactory] on the child's stdio and returns its exit status and
     * report. The test JVM is the code under test's own: no second JVM starts.
     */
    /** The check.json file the binary reads: `source` resolved against `root`, where the rows' paths start. */
    fun checkFile(check: FlowCheck, root: Path): Path = root.toAbsolutePath().resolve(check.source).normalize()

    fun replay(binary: Path, check: FlowCheck, row: Row, adapterFactory: (String) -> Adapter?, root: Path, timeoutSeconds: Long = 600): Pair<Int, String> {
        val name = row.adapter ?: throw ReplayError("row ${row.name}: a replay row names its adapter")
        val dir = Files.createTempDirectory("spectron-suite")
        val out = dir.resolve("report.txt")
        val err = dir.resolve("stderr.txt")
        var process: Process? = null
        try {
            val cmd = arrayListOf(binary.toString(), "replay", "--spec", row.program, "--mode", row.check, "--check", checkFile(check, root).toString(), "--adapter", name, "--adapter-parent", "--out", out.toString())
            if (row.all) cmd += "--all"
            cmd += row.args
            process = ProcessBuilder(cmd).directory(root.toAbsolutePath().toFile()).redirectError(err.toFile()).start()
            val host = Host(mapOf(name to emptyList()), { n, _ -> adapterFactory(n) }, process.inputStream, process.outputStream)
            // the host serves on its own thread, so that the time limit holds while the code under test is the one that hangs
            val serving = Thread { try { host.serve() } catch (_: java.io.IOException) { /* the binary ended the pipe */ } }.apply { isDaemon = true; start() }
            val deadline = System.nanoTime() + timeoutSeconds * 1_000_000_000L
            serving.join(timeoutSeconds * 1000)
            if (serving.isAlive || !process.waitFor(maxOf(0L, deadline - System.nanoTime()), java.util.concurrent.TimeUnit.NANOSECONDS)) throw ReplayError("the binary did not end within $timeoutSeconds s")
            val code = process.exitValue()
            val report = if (Files.isRegularFile(out)) Files.readString(out) else "error: ${Files.readString(err).trim().ifEmpty { "the binary ended with exit $code and no report" }}\n"
            return code to report
        } finally {
            if (process != null && process.isAlive) { process.destroyForcibly(); process.waitFor(5, java.util.concurrent.TimeUnit.SECONDS) }
            dir.toFile().deleteRecursively()
        }
    }
}

object SpectronSuite {
    /**
     * Runs the flow's rows once each. `adapterFactory` makes a fresh adapter for a name, or null when this service does not know it:
     * such a row is skipped (named in `skipped`), and so is every `gaps` row, every `oracle` row (it needs pronto's runtime: run.sh runs it) and every row `only` turns down. `root` is where the rows' paths start
     * (the repository root). The sequential, fault and interleaved rows go to the `spectron` binary (`SPECTRON`, else PATH) with this JVM as the adapter, when one is found;
     * without one they run on this library's own replay (the same reports). Every row says which path it took (`RowResult.via`).
     */
    fun run(flowDir: Path, adapterFactory: (String) -> Adapter?, only: (Row) -> Boolean = { true }, root: Path = Path.of("")): SuiteResult {
        val check = FlowCheck.load(flowDir)
        val ran = ArrayList<RowResult>(); val skipped = ArrayList<String>()
        // one program per file for the whole suite: a program with rules has one rules sidecar, ended with the suite
        val programs = HashMap<String, Program>()
        try {
            for (row in check.rows) {
                if (!only(row) || row.check == "gaps" || row.check == "oracle" || (row.adapter != null && adapterFactory(row.adapter) == null)) { skipped += row.name; continue }
                // a sequential, fault or interleaved row may go to the binary, which loads the program itself: it is handed none, or it would never leave this JVM
                val program = if (row.check == "seq" || row.check == "fault" || row.check == "inter") null else try { programs.getOrPut(row.program) { Program.load(root.resolve(row.program)) } } catch (e: Throwable) { null }
                ran += runRow(check, row, adapterFactory, root, program)
            }
        } finally { programs.values.forEach { it.close() } }
        return SuiteResult(ran, skipped)
    }

    /**
     * One row, judged as run.sh judges it: the exit status, every `contains` line, every `matches` regular expression (the whole report, `.` matches
     * a line break). `programOverride` and `boundsOverride` run the row against another program or other bounds (a mutant).
     */
    fun runRow(
        check: FlowCheck, row: Row, adapterFactory: (String) -> Adapter?, root: Path = Path.of(""),
        programOverride: Program? = null, boundsOverride: ((ReplayBounds) -> ReplayBounds)? = null,
    ): RowResult {
        if ((row.check == "seq" || row.check == "fault" || row.check == "inter") && programOverride == null && boundsOverride == null && Files.isRegularFile(Binary.checkFile(check, root))) {
            val binary = Binary.find() // an error where SPECTRON names what cannot run: never a quiet fall back to the other path
            if (binary != null) {
                val (exit, report) = try { Binary.replay(binary, check, row, adapterFactory, root) } catch (e: Throwable) { 2 to "error: ${e.message ?: e.javaClass.name}\n" }
                return judge(row, exit, report, "binary")
            }
        }
        var loaded: Program? = null // a program this row loaded is closed with the row (its rules sidecar ends); one it was handed is its owner's
        val (exit, report) = try { execute(check, row, adapterFactory, root, programOverride ?: Program.load(root.resolve(row.program)).also { loaded = it }, boundsOverride) } catch (e: Throwable) {
            // an error is never a verdict, as in the CLI: exit 2 and the message (an Error too, never a crash of the caller's JUnit)
            2 to "error: ${e.message ?: e.javaClass.name}\n"
        } finally { loaded?.close() }
        return judge(row, exit, report)
    }

    private fun judge(row: Row, exit: Int, report: String, via: String = "in-process"): RowResult {
        val problems = ArrayList<String>()
        if (exit != row.exit) problems += "exit $exit, wanted ${row.exit}"
        for (s in row.contains) if (s !in report) problems += "report lacks: $s"
        for (re in row.matches) if (!Regex(re, RegexOption.DOT_MATCHES_ALL).containsMatchIn(report)) problems += "report does not match: $re"
        return RowResult(row, exit, report, problems, via)
    }

    private fun execute(
        check: FlowCheck, row: Row, adapterFactory: (String) -> Adapter?, root: Path,
        program: Program, boundsOverride: ((ReplayBounds) -> ReplayBounds)?,
    ): Pair<Int, String> {
        when (row.check) {
            "spec" -> return Checks.spec(program).let { it.exit to it.text }
            "trace" -> return Checks.trace(root.resolve(row.trace ?: throw ReplayError("row ${row.name}: a trace row names its trace")), program, row.program).let { it.exit to it.text }
            "seq", "inter", "fault" -> {
                val adapter = adapterFactory(row.adapter ?: throw ReplayError("row ${row.name}: a replay row names its adapter")) ?: throw ReplayError("row ${row.name}: unknown adapter ${row.adapter}")
                fun option(name: String): Int? = row.args.indexOf(name).takeIf { it >= 0 }?.let { row.args.getOrNull(it + 1)?.toInt() ?: throw ReplayError("row ${row.name}: $name needs a number") }
                var bounds = ReplayBounds(option("--depth") ?: check.replay.depth, option("--prefix") ?: check.replay.prefix, option("--suffix") ?: check.replay.suffix)
                boundsOverride?.let { bounds = it(bounds) }
                val r = Replay(program, adapter, check.exclude, bounds, all = row.all, scheduler = option("--hang-ms")?.let { Scheduler(it.toLong()) } ?: Scheduler(), faultRules = check.faults, reactions = if (row.check == "inter") check.reactions else emptyList(), aborts = check.aborts)
                val failure = when (row.check) { "seq" -> r.sequential(); "fault" -> r.faults(); else -> r.interleaved() }
                return (if (failure == null) 0 else 1) to ReplayReport.text(r, row.check, row.program, failure)
            }
            else -> throw ReplayError("row ${row.name}: ${row.check} is not a check SpectronSuite runs")
        }
    }
}
