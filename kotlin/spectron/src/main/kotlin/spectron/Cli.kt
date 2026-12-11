package spectron

import spectron.kernel.Program
import spectron.kernel.ProgramError
import java.nio.file.Files
import java.nio.file.Path
import kotlin.system.exitProcess

// replay --adapter <name> --spec <program.json> --mode seq|inter|fault [--check <check.json>] [--out <file>]
//        [--depth n] [--prefix n] [--suffix n] [--all]
// --all (interleaved): do not stop at the first world difference; list every distinct one with its count.
// <check.json> is `cue export` of a flow's check.cue (its `replay` bounds and `observe.exclude`); the flags override it.
// fault mode reads `faults` and inter mode `reactions` from <check.json>.
// gaps --check <check.json> [--out <file>]: see below. An adapter name may be `base~flag` (the base with one flag flipped; `flagsOf`).
// Adapters: signup-v1, signup-v1-keytie, signup-fixed, signup-fixed2, signup-fixed3, signup-lookup, signup-fixed4, signup-keepclaim, cancel-v1, cancel-fixed, cancel-fixed-env-rw, cancel-fixed-env-cas, cancel-fixed-suspend.
// Exit: 0 conforms, 1 differs, 2 error.
// With --out the report goes to the file too (no wall time in it, so the same run gives the same file).

private fun usage(): Nothing {
    System.err.println("usage: replay --adapter signup-v1|signup-v1-keytie|signup-fixed|signup-fixed2|signup-fixed3|signup-lookup|signup-fixed4|signup-keepclaim|cancel-v1|cancel-fixed|cancel-fixed-env-rw|cancel-fixed-env-cas|cancel-fixed-suspend --spec <program.json> --mode seq|inter|fault [--check <check.json>] [--out <file>] [--depth n] [--prefix n] [--suffix n] | gaps --check <check.json> [--out <file>]")
    exitProcess(2)
}

// gaps --check <check.json> [--out <file>]: the self-check by mutation (Gaps.kt) of the flow whose check.json this is.
// Exit: 0 the surviving mutants are the pinned ones and the fingerprint probe finds nothing, 1 a new survivor, a closed one or a divergence
// (printed as `new gap:` / `gap closed:`), 2 error. Paths in the rows start at the working directory (the repository root).
private fun gaps(a: List<String>): Nothing {
    fun option(name: String): String? = a.indexOf(name).takeIf { it >= 0 }?.let { a.getOrNull(it + 1) ?: usage() }
    try {
        val file = Path.of(option("--check") ?: usage())
        val check = FlowCheck.parse(Files.readString(file), file.toString())
        val t0 = System.nanoTime()
        val result = Gaps(check, Path.of(""), ::adapterByName).run()
        val text = GapsReport.text(result)
        print(text)
        option("--out")?.let { out -> Path.of(out).toAbsolutePath().parent?.let(Files::createDirectories); Files.writeString(Path.of(out), text) }
        println("wall time: ${"%.2f".format((System.nanoTime() - t0) / 1e9)} s")
        exitProcess(if (result.ok) 0 else 1)
    } catch (e: ReplayError) {
        System.err.println("error: ${e.message}"); exitProcess(2)
    } catch (e: ProgramError) {
        System.err.println("error: ${e.message}"); exitProcess(2)
    } catch (e: java.io.IOException) {
        System.err.println("error: ${e.message}"); exitProcess(2)
    } catch (e: Throwable) {
        System.err.println("error: ${e.javaClass.name}: ${e.message}"); exitProcess(2)
    }
}

fun main(args: Array<String>) {
    val a = args.toList()
    if (a.firstOrNull() == "gaps") gaps(a)
    if (a.firstOrNull() != "replay") usage()
    fun option(name: String): String? = a.indexOf(name).takeIf { it >= 0 }?.let { a.getOrNull(it + 1) ?: usage() }
    try {
        val adapter = adapterByName(option("--adapter") ?: usage())
        val specPath = option("--spec") ?: usage()
        val mode = option("--mode") ?: usage()
        if (mode != "seq" && mode != "inter" && mode != "fault") usage()
        // the same parser as SpectronSuite (FlowCheck), so the CLI and a service's JUnit read a check.json alike
        val check: FlowCheck? = option("--check")?.let { FlowCheck.parse(Files.readString(Path.of(it)), it) }
        val bounds = ReplayBounds(
            option("--depth")?.toInt() ?: check?.replay?.depth ?: throw ReplayError("no replay depth: pass --check or --depth"),
            option("--prefix")?.toInt() ?: check?.replay?.prefix ?: 3,
            option("--suffix")?.toInt() ?: check?.replay?.suffix ?: 2,
        )
        val exclude = check?.exclude ?: emptyMap()
        val faults = check?.faults ?: emptyMap()
        val reactions = check?.reactions ?: emptyList()
        val program = Program.load(Path.of(specPath))
        val r = Replay(program, adapter, exclude, bounds, all = "--all" in a, scheduler = option("--hang-ms")?.let { Scheduler(it.toLong()) } ?: Scheduler(), faultRules = faults, reactions = if (mode == "inter") reactions else emptyList(), aborts = check?.aborts ?: emptySet())
        val t0 = System.nanoTime()
        val failure = when (mode) { "seq" -> r.sequential(); "fault" -> r.faults(); else -> r.interleaved() }
        val text = ReplayReport.text(r, mode, specPath, failure)
        print(text)
        option("--out")?.let { out -> Path.of(out).toAbsolutePath().parent?.let(Files::createDirectories); Files.writeString(Path.of(out), text) }
        println("wall time: ${"%.2f".format((System.nanoTime() - t0) / 1e9)} s")
        exitProcess(if (failure == null) 0 else 1)
    } catch (e: ReplayError) {
        System.err.println("error: ${e.message}"); exitProcess(2)
    } catch (e: ProgramError) {
        System.err.println("error: ${e.message}"); exitProcess(2)
    } catch (e: java.io.IOException) {
        System.err.println("error: ${e.message}"); exitProcess(2)
    } catch (e: Throwable) {
        System.err.println("error: ${e.javaClass.name}: ${e.message}"); exitProcess(2)
    }
}
