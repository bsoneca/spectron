package spectron

import java.nio.file.Files
import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/** How a suite finds the binary, and what it records about the path a row ran on. The working directory is the repository root. */
class SuiteBinaryTest {
    @Test fun aBinaryNamedByTheEnvironmentThatCannotRunIsAnErrorNotAQuietFallBack() {
        val missing = assertFailsWith<ReplayError> { Binary.find { if (it == "SPECTRON") "/nonexistent/spectron" else null } }
        assertTrue("SPECTRON is set to /nonexistent/spectron" in missing.message!!, missing.message)
        val notExecutable = Files.createTempFile("spectron-suite-test", ".txt")
        try {
            Files.setPosixFilePermissions(notExecutable, emptySet())
            assertFailsWith<ReplayError> { Binary.find { if (it == "SPECTRON") notExecutable.toString() else null } }
        } finally { Files.deleteIfExists(notExecutable) }
    }

    @Test fun noBinaryAskedForAndNoneOnThePathIsTheLibrarysOwnReplay() {
        assertEquals(null, Binary.find { null })
    }

    @Test fun theCheckFileIsResolvedAgainstTheRootNotTheWorkingDirectory() {
        val check = FlowCheck.parse("""{"flow":"f","spec":"s.json","replay":{"depth":1},"expect":{}}""", "flows/f/check.json")
        assertEquals(Path.of("/some/root/flows/f/check.json"), Binary.checkFile(check, Path.of("/some/root")))
    }

    @Test fun aRowRecordsThePathItRanOn() {
        val result = SpectronSuite.run(Path.of("flows/cancel"), ::adapterByName, only = { it.name == "seq-cancel-fixed" })
        val ran = result.ran.single()
        assertEquals(if (Binary.find() != null) "binary" else "in-process", ran.via)
    }

    @Test fun aRowThatTheBinaryCannotFinishInTimeIsAnErrorAndTheBinaryEnds() {
        val binary = Binary.find() ?: return // the in-process path has no process to end
        val check = FlowCheck.load(Path.of("flows/cancel"))
        val row = check.rows.first { it.name == "seq-cancel-fixed" }
        val hanging = { name: String -> object : Adapter by adapterByName(name) {
            override fun apply(cmd: spectron.kernel.Cmd, now: Int, variant: String, points: Points): Reply { Thread.sleep(60_000); return Reply.Applied }
        } }
        val started = System.nanoTime()
        val error = assertFailsWith<ReplayError> { Binary.replay(binary, check, row, hanging, Path.of(""), timeoutSeconds = 2) }
        assertTrue("did not end within 2 s" in error.message!!, error.message)
        assertTrue((System.nanoTime() - started) / 1_000_000_000L < 20, "the limit did not hold")
    }
}
