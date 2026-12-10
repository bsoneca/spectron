package spectron.kernel

import java.nio.file.Files
import java.nio.file.Path
import kotlin.system.exitProcess

// spec <program.json> [--out <file>]            check 1; exit 0 whenever it ran (verdicts are in the report)
// trace <trace.jsonl> [--spec <program.json>] [--out <file>]   check 3; exit 0 no violation, 1 violation, 2 error
// With --out, the text report goes to <file> and a machine-readable <file>.json beside it.

private fun usage(): Nothing {
    System.err.println("usage: spec <program.json> [--out <file>] | trace <trace.jsonl> [--spec <program.json>] [--out <file>]")
    exitProcess(2)
}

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
            }
            "trace" -> {
                val run = Checks.trace(Path.of(a[1]), option(a, "--spec")?.let { Path.of(it) })
                print(run.text)
                write(option(a, "--out"), run.text, run.json)
                exitProcess(run.exit)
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
