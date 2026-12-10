package spectron.kernel

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

// The `cmp` guard: comparison of ints and instants. The working directory is the repository root.
class KernelCmpTest {
    /** One machine `m`: a poke moves s0 to hit when `cmp: [op, a, b]` holds; `lo` is an input that may be absent, `at` a payload that may be absent. */
    private fun program(op: String, a: String, b: String) = Program.parse("""
        {"name":"cmp","rules":"t","ir":{"sha256":"${"0".repeat(64)}"},"properties":{},
         "bounds":{"instances":1,"contacts":[],"clock":[0],"values":{"lo":[1],"at":[0,1,2]}},
         "machines":{"m":{
           "config":{"id":"m","initial":"s0","states":{"s0":{"on":{"poke":[{"target":"hit","guard":"g"}]}},"hit":{"meta":{"ignore":["poke"]}}}},
           "setup":{"types":{"key":"id","context":{"id":"int","lo":"int?"},"spawnedBy":"outside","input":["lo"],
                    "events":{"poke":{"tier":"outside","payload":{"at":"int?"}}}},
                    "reads":{},"guards":{"g":{"spec":{"cmp":["$op","$a","$b"]},"note":"t"}},"actions":{}}}}}
    """)

    /** Does the poke move the order, for a payload `at` (null = absent) and a `lo` (null = absent)? */
    private fun moves(op: String, lo: Long?, at: Long?): Boolean {
        val k = Kernel(program(op, "\$event.at", "lo"))
        val w = k.commit(k.initialWorld(), Cmd.Create("m", 1, if (lo == null) emptyMap() else mapOf("lo" to lo))).world
        return k.commit(w, Cmd.Send("m", 1, "poke", if (at == null) emptyMap() else mapOf("at" to at))).applied
    }

    @Test fun eachOperatorComparesAsInts() {
        val table = mapOf("<" to setOf(0L), "<=" to setOf(0L, 1L), "==" to setOf(1L), "!=" to setOf(0L, 2L), ">=" to setOf(1L, 2L), ">" to setOf(2L))
        for ((op, yes) in table) for (at in 0L..2L) assertEquals(at in yes, moves(op, 1, at), "at $at $op lo 1")
    }

    @Test fun aNullOperandIsFalseForEveryOperator() {
        for (op in CMP_OPS) {
            assertEquals(false, moves(op, null, 1), "absent lo, $op")
            assertEquals(false, moves(op, 1, null), "absent at, $op")
            assertEquals(false, moves(op, null, null), "both absent, $op")
        }
    }

    @Test fun anAbsentPayloadIsEnumeratedWithItsValues() {
        val k = Kernel(program("==", "\$event.at", "lo"))
        val w = k.commit(k.initialWorld(), Cmd.Create("m", 1, mapOf("lo" to 1L))).world
        val pokes = k.enabledCommands(w).filterIsInstance<Cmd.Send>().map { it.payload }
        assertEquals(listOf(emptyMap(), mapOf("at" to 0L), mapOf("at" to 1L), mapOf("at" to 2L)), pokes)
        // and an absent input: the first create leaves it out, then lo = 1
        val creates = k.enabledCommands(k.initialWorld()).filterIsInstance<Cmd.Create>().map { it.input }
        assertEquals(listOf(emptyMap(), mapOf("lo" to 1L)), creates)
    }

    @Test fun theChartChecksNameAnUnknownOperand() {
        assertTrue(ChartChecks(program("==", "\$event.at", "lo")).run().all { it.ok })
        val badPayload = ChartChecks(program("==", "\$event.nope", "lo")).run().first { !it.ok }
        assertTrue("cmp names payload nope" in badPayload.detail, badPayload.detail)
        val badField = ChartChecks(program("==", "\$event.at", "nolo")).run().first { !it.ok }
        assertTrue("cmp names nolo, not a field of m" in badField.detail, badField.detail)
    }

    @Test fun aComparisonOperatorOutsideTheSetIsAProgramError() {
        val e = kotlin.runCatching { program("=~", "\$event.at", "lo") }.exceptionOrNull()
        assertTrue(e is ProgramError && "cmp is [op, a, b]" in e.message!!, e.toString())
    }
}
