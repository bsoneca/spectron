package spectron.kernel

import java.nio.file.Files
import java.nio.file.Path
import kotlin.system.exitProcess

// spec <program.json> [--out <file>]            check 1; exit 0 every chart check passes and every property holds, 1 one does not, 2 an error
// trace <trace.jsonl> [--spec <program.json>] [--out <file>] [--strict] [--max-not-covered <n>] [--allow-empty] [--verbose]
//                                               check 3; exit 0 no violation, 1 violation (or, with --strict or --max-not-covered, steps that are not covered), 2 error, an empty trace, or a capped world set
// trace-batch <list> <out dir>                  for run.sh's differential of the two kernels (not for a person): <list> has one `trace|spec|name` per line, each run as `trace` is, in this one JVM;
//                                               <out dir>/<name>.txt, <name>.txt.json and <name>.exit are written (a trace that is an error leaves <name>.err and exit 2); a line may end with the trace's flags, `|--strict --verbose`
// table <program.json> --out <file>            the table of single-instance arrows (JSON lines) the oracle rows ask pronto's runtime the same questions of; exit 0
// With --out, the text report goes to <file> and a machine-readable <file>.json beside it.

private fun usage(): Nothing {
    System.err.println("usage: spec <program.json> [--out <file>] | trace <trace.jsonl> [--spec <program.json>] [--out <file>] | table <program.json> --out <file>")
    exitProcess(2)
}

private fun traceOptions(a: List<String>): TraceOptions = TraceOptions(
    strict = "--strict" in a, allowEmpty = "--allow-empty" in a, verbose = "--verbose" in a,
    maxNotCovered = option(a, "--max-not-covered")?.let { it.toIntOrNull()?.takeIf { n -> n >= 0 } ?: throw TraceError("--max-not-covered needs a number of steps (0 or more), not $it") },
)

private fun option(args: List<String>, name: String): String? = args.indexOf(name).takeIf { it >= 0 }?.let { args.getOrNull(it + 1) ?: usage() }

private fun write(out: String?, text: String, json: Map<String, Any?>) {
    if (out == null) return
    val p = Path.of(out)
    p.toAbsolutePath().parent?.let { Files.createDirectories(it) }
    Files.writeString(p, text)
    Files.writeString(Path.of("$out.json"), Json.write(json) + "\n")
}

fun main(args: Array<String>) {
    val a = args.toList()
    if (a.size < 2) usage()
    // A stale report must never survive a run that fails: remove it (and its .json) before anything can fail.
    option(a, "--out")?.let { out -> Files.deleteIfExists(Path.of(out)); Files.deleteIfExists(Path.of("$out.json")) }
    try {
        when (a[0]) {
            "spec" -> {
                val run = Checks.spec(Path.of(a[1]))
                print(run.text)
                write(option(a, "--out"), run.text, run.json)
                exitProcess(run.exit)
            }
            "trace" -> {
                val out = option(a, "--out")
                val run = try {
                    Checks.trace(Path.of(a[1]), option(a, "--spec")?.let { Path.of(it) }, traceOptions(a))
                } catch (e: Exception) {
                    // the report files say that the run failed: no report of an earlier run, and no empty file, stands for this one
                    if (out != null) write(out, "error: ${e.message}\n", linkedMapOf("error" to e.message, "exit" to 2))
                    throw e
                }
                if (out == null) print(run.text) else println(run.verdictLine)
                write(out, run.text, run.json)
                exitProcess(run.exit)
            }
            "trace-batch" -> {
                val dir = Path.of(a[2])
                Files.createDirectories(dir)
                for (l in Files.readAllLines(Path.of(a[1]))) {
                    if (l.isBlank()) continue
                    val parts = l.split("|")
                    val (t, spec, name) = parts
                    val flags = parts.getOrNull(3)?.split(" ")?.filter { it.isNotEmpty() } ?: emptyList()
                    val out = dir.resolve("$name.txt")
                    val code = try {
                        val run = Checks.trace(Path.of(t), Path.of(spec), traceOptions(flags))
                        Files.writeString(out, run.text)
                        Files.writeString(Path.of("$out.json"), Json.write(run.json) + "\n")
                        run.exit
                    } catch (e: TraceError) { Files.writeString(dir.resolve("$name.err"), "error: ${e.message}\n"); 2
                    } catch (e: ProgramError) { Files.writeString(dir.resolve("$name.err"), "error: ${e.message}\n"); 2
                    } catch (e: Throwable) { Files.writeString(dir.resolve("$name.err"), "error: $e\n"); 2 }
                    Files.writeString(dir.resolve("$name.exit"), "$code\n")
                }
            }
            "table" -> {
                val out = option(a, "--out") ?: usage()
                val table = Table.run(Path.of(a[1]))
                Table.write(table, Path.of(out))
                println("table of ${table.program.name}: ${table.lines.size} lines, ${table.skipped.size} (state, event) pairs skipped")
            }
            else -> usage()
        }
    } catch (e: TraceError) {
        System.err.println("error: ${e.message}"); exitProcess(2)
    } catch (e: ProgramError) {
        System.err.println("error: ${e.message}"); exitProcess(2)
    } catch (t: Throwable) {
        // exit 1 means "violation": anything unexpected is an error, never a verdict
        System.err.println("error: $t"); exitProcess(2)
    }
}
