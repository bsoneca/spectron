package spectron

import spectron.kernel.Out
import spectron.kernel.Ref
import spectron.kernel.Row
import spectron.kernel.World
import kotlin.test.Test
import kotlin.test.assertEquals

/** The canonical text of a world and its digest: the vectors docs/adapter-protocol.md prints, the same ones the tool's cases hold. */
class CanonTest {
    @Test fun theEmptyWorldIsTheEmptyTextAndTheDigestOfNothing() {
        assertEquals("", Canon.encode(World(0)))
        assertEquals("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", Canon.digest(World(0)))
    }

    @Test fun rowsByRefAsTextFieldsByNameAbsentFieldsLeftOutAndTheOutboxSortedAsText() {
        val w = World(
            0,
            linkedMapOf(Ref("m", 2) to Row("b", mapOf("n" to 5L)), Ref("m", 10) to Row("a", mapOf("ok" to true, "n" to -3L, "x" to null))),
            listOf(Out(Ref("m", 2), "charge", mapOf("amount" to 7L)), Out(Ref("m", 10), "charge", emptyMap()), Out(Ref("m", 2), "charge", mapOf("amount" to 7L))),
        )
        assertEquals("Rm/10\ta\tn=-3\tok=true\nRm/2\tb\tn=5\nOm/10\tcharge\nOm/2\tcharge\tamount=7\nOm/2\tcharge\tamount=7\n", Canon.encode(w))
        assertEquals("970baf354f3b5da1cccdfb077a4a313d29042e12690476921e763878da752d84", Canon.digest(w))
    }
}
