package spectron.kernel

import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

// Programs the committed flows do not reach (schema/testdata/programs/): integers beyond 32 bits, an order by something that is not an int, the exit status of a check
// that fails. The TypeScript kernel's unit cases (ts/tests/cases/range.json) hold the same programs to the same reports. The working directory is the repository root.
class KernelRangeTest {
    private fun spec(name: String) = Checks.spec(Path.of("schema/testdata/programs/$name.json"))

    @Test fun aClockValueBeyond32BitsIsTheClockValue() {
        val run = spec("clock-past-32-bits")
        assertEquals(0, run.exit)
        assertTrue("explored 6 worlds, 6 commits" in run.text, run.text)
        assertTrue("Unreached states: none" in run.text, run.text)
    }

    @Test fun aSpawnKeyBeyondTheIntRangeIsRefusedNotTruncated() {
        val run = spec("key-past-32-bits")
        assertTrue("explored 2 worlds, 1 commits" in run.text, run.text)
        assertTrue("Unreached states: a.done, b.born" in run.text, run.text)
    }

    @Test fun aNumberBeyond2To53IsRefusedByItsPathAndAsWritten() {
        val e = assertFailsWith<ProgramError> { spec("value-past-2-53") }
        assertTrue("bounds.values.k.0 is 9007199254740993, outside the integer range of a program (-9007199254740991 to 9007199254740991)" in e.message!!, e.message)
    }

    @Test fun anOrderByAFlagIsRefusedByTheChartChecks() {
        val run = spec("orderby-flag")
        assertEquals(1, run.exit)
        assertTrue("orderBy f is not an int field of c" in run.text, run.text)
    }

    @Test fun anAbsentOrderByValueTiesAndTheKeyDecides() {
        val run = spec("order-by-values")
        assertEquals(0, run.exit)
        assertTrue("explored 123 worlds, 188 commits" in run.text, run.text)
    }

    @Test fun aFailingChartCheckIsExit1() {
        val run = spec("initial-not-a-state")
        assertEquals(1, run.exit)
        assertTrue("FAIL 1 reachable states" in run.text, run.text)
    }
}
