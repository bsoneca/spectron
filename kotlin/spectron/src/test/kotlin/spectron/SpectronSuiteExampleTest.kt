package spectron

import spectron.adapters.CancelAdapter
import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * How a service's own test suite runs a flow's rows (HOWTO.md, "Adding a flow"): one call, the flow's folder, a factory that makes the
 * service's adapter by name. The working directory is the repository root.
 */
class SpectronSuiteExampleTest {
    @Test fun everyCancelRowPasses() {
        val result = SpectronSuite.run(Path.of("flows/cancel"), ::adapterByName)
        assertEquals(emptyList(), result.failures.map { "${it.row.name}: ${it.problems}" })
        assertTrue(result.ran.size >= 20, "ran ${result.ran.size} rows, skipped ${result.skipped}")
    }

    @Test fun aServiceWhoseCancelIsTheV1CodeFailsTheRowThatKnowsIt() {
        // the service's adapter for "cancel-fixed" is really the v1 code: the interleaved row finds it
        val v1 = { name: String -> if (name == "cancel-fixed") CancelAdapter(name, guardTransient = false) else adapterByName(name) }
        val result = SpectronSuite.run(Path.of("flows/cancel"), v1, only = { it.name == "inter-cancel-fixed" })
        assertEquals(1, result.ran.size)
        val failure = result.failures.single()
        assertEquals(1, failure.exit)
        assertTrue("exit 1, wanted 0" in failure.problems, failure.problems.toString())
    }

    @Test fun aRowWhoseAdapterTheFactoryDoesNotKnowIsSkippedNotFailed() {
        val onlyCancel = { name: String -> if (name.startsWith("cancel-")) adapterByName(name) else null }
        val result = SpectronSuite.run(Path.of("flows/signup"), onlyCancel, only = { it.check != "spec" && it.check != "trace" })
        assertEquals(emptyList(), result.ran)
        assertTrue("inter-signup-fixed" in result.skipped)
    }

    @Test fun signupRunsOnlyTheRowsTheTestNames() {
        val result = SpectronSuite.run(Path.of("flows/signup"), ::adapterByName, only = { it.name == "inter-signup-fixed" || it.name == "fault-signup-fixed2" })
        assertEquals(setOf("inter-signup-fixed", "fault-signup-fixed2"), result.ran.map { it.row.name }.toSet())
        assertEquals(emptyList(), result.failures.map { "${it.row.name}: ${it.problems}" })
    }
}
