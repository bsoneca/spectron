package spectron.kernel

import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.databind.node.ObjectNode
import java.nio.file.Files
import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

// Actions written as rules: the kernel asks pronto's runtime, through the spectron binary's sidecar, for what an action writes. The working directory is the repository root.
class ReduceTest {
    private val file = "ts/tests/programs/reduce.json"
    private val text = Files.readString(Path.of(file))

    /** The program with `edit` applied to its JSON. */
    private fun program(edit: (ObjectNode) -> Unit = {}): Program {
        val root = ObjectMapper().readTree(text) as ObjectNode
        edit(root)
        return Program.parse(root.toString(), file)
    }

    private fun machine(root: ObjectNode) = root["machines"]["m"] as ObjectNode
    private fun reduce(root: ObjectNode, action: String) = (machine(root)["setup"]["actions"][action][0]["reduce"]) as ObjectNode

    private fun create(k: Kernel, key: Int, input: Map<String, Any>): World = k.commit(k.initialWorld(), Cmd.Create("m", key, input)).world

    private fun fieldsOf(w: World, key: Int): Map<String, Any?> = w.rows.values.first { it.fields["id"] == key.toLong() }.fields

    private fun <T> withProgram(p: Program, body: (Program) -> T): T = try { body(p) } finally { p.close() }

    @Test fun aReducerIsLoadedAsAStepWithWhatItDeclaresItReadsAndWrites() = withProgram(program()) { p ->
        assertEquals(listOf(Step.Reduce("m", "add", "add", listOf("by"), false, listOf("n"))), p.machine("m").actions.getValue("add"))
        assertEquals(listOf(Step.Reduce("m", "mark", "mark", emptyList(), true, listOf("stamp"))), p.machine("m").actions.getValue("mark"))
        assertTrue(ChartChecks(p).run().all { it.ok }, ChartChecks(p).run().filter { !it.ok }.toString())
    }

    @Test fun theKernelAppliesWhatAReducerWritesAndLeavesTheOtherFields() = withProgram(program()) { p ->
        val k = Kernel(p)
        val w = create(k, 1, mapOf("n" to 5L, "t" to 3L))
        val o = k.commit(w, Cmd.Send("m", 1, "add", mapOf("by" to 2L)))
        assertTrue(o.applied)
        val f = fieldsOf(o.world, 1)
        assertEquals(7L, f["n"]); assertEquals(3L, f["t"]); assertEquals(false, f["flag"])
    }

    @Test fun aReducerWritesAnOptionalIntegerAsAbsentAndReadsItAsTheSentinel() = withProgram(program()) { p ->
        val k = Kernel(p)
        val flipped = k.commit(create(k, 1, mapOf("n" to 0L, "t" to 3L)), Cmd.Send("m", 1, "flip", emptyMap())).world
        assertEquals(null, fieldsOf(flipped, 1)["t"]); assertEquals(true, fieldsOf(flipped, 1)["flag"])
        // t absent in, stamp (an optional integer) absent out
        val mirrored = k.commit(create(k, 2, mapOf("n" to 0L)), Cmd.Send("m", 2, "mirror", emptyMap())).world
        assertEquals(null, fieldsOf(mirrored, 2)["stamp"])
    }

    @Test fun theSentinelWrittenToAPlainIntegerIsAnErrorNamingTheAction() = withProgram(program()) { p ->
        val k = Kernel(p)
        val w = create(k, 2, mapOf("n" to 0L))
        val m = assertFailsWith<RulesError> { k.commit(w, Cmd.Send("m", 2, "copy", emptyMap())) }.message!!
        assertTrue("action copy of m" in m && "state.n: invalid integer" in m, m)
    }

    @Test fun aReducerIsHandedTheWholeContextSoNothingIsClobbered() = withProgram(program()) { p ->
        val k = Kernel(p)
        val w = k.commit(create(k, 1, mapOf("n" to 5L, "t" to 3L)), Cmd.Send("m", 1, "keep", emptyMap())).world
        assertEquals(5L, fieldsOf(w, 1)["n"]); assertEquals(3L, fieldsOf(w, 1)["t"])
        val seen = k.commit(w, Cmd.Send("m", 1, "peekid", emptyMap())).world
        assertEquals(8L, fieldsOf(seen, 1)["stamp"])
    }

    @Test fun aReducerThatDeclaresTheClockIsHandedTheStepsTime() = withProgram(program()) { p ->
        val k = Kernel(p)
        val o = k.commit(create(k, 1, mapOf("n" to 0L, "t" to 3L)), Cmd.Advance(1))
        assertEquals(3_600_000L, fieldsOf(k.commit(o.world, Cmd.Send("m", 1, "mark", emptyMap())).world, 1)["stamp"])
        // a day on, in the program's unit: the time is handed in milliseconds
        assertEquals(25L, fieldsOf(k.commit(o.world, Cmd.Send("m", 1, "nextday", emptyMap())).world, 1)["stamp"])
    }

    @Test fun aReducerAskedTwiceOnTheSameContextAndPayloadIsAnsweredFromTheCache() = withProgram(program()) { p ->
        val k = Kernel(p)
        var w = create(k, 1, mapOf("n" to 5L, "t" to 3L))
        w = k.commit(w, Cmd.Send("m", 1, "keep", emptyMap())).world
        k.commit(w, Cmd.Send("m", 1, "keep", emptyMap()))
        assertEquals(2L, p.answers.stats!!.reducedAsked)
        assertEquals(1L, p.answers.stats!!.reducedQuestions)
    }

    /** Applying `action` with the reducer named `rule` is an error naming the action and the reason. */
    private fun failure(rule: String, edit: (ObjectNode) -> Unit = {}): String = withProgram(program { r -> reduce(r, "add").put("name", rule); edit(r) }) { p ->
        val k = Kernel(p)
        val w = create(k, 1, mapOf("n" to 1L, "t" to 3L))
        assertFailsWith<RulesError> { k.commit(w, Cmd.Send("m", 1, "add", mapOf("by" to 1L))) }.message!!
    }

    @Test fun aReducerThatFailsIsAnErrorNamingTheActionNeverANoOp() {
        for ((rule, why, edit) in listOf(
            Triple("throws", "the reducer threw", {_: ObjectNode -> }),
            Triple("nonObject", "a reducer cannot select the target state", {_: ObjectNode -> }),
            Triple("undeclared", "undeclared writes id outside its contract", {_: ObjectNode -> }),
            Triple("huge", "state.n: invalid integer", {_: ObjectNode -> }),
            Triple("wrongType", "state.n: invalid integer", {_: ObjectNode -> }),
            Triple("nosuch", "mecha missing function nosuch", {_: ObjectNode -> }),
        )) {
            val m = failure(rule, edit)
            assertTrue("action add of m" in m && why in m, "$rule: $m")
        }
        val undeclaredRead = failure("peek") { reduce(it, "add").putArray("event") }
        assertTrue("action add of m" in undeclaredRead && "peek reads by outside its contract" in undeclaredRead, undeclaredRead)
        val undeclaredWrite = failure("sneak")
        assertTrue("action add of m" in undeclaredWrite && "sneak writes flag outside its contract" in undeclaredWrite, undeclaredWrite)
    }

    @Test fun aReducerNamedLikeTheFilesWholeStateFunctionIsRefused() {
        val m = failure("project")
        assertTrue("project is the rules file's whole-state function, not a reducer" in m || "not a rule" in m, m)
    }

    @Test fun theChartChecksRefuseAReducerTheProgramCannotRun() {
        fun problems(edit: (ObjectNode) -> Unit): String = withProgram(program(edit)) { p -> ChartChecks(p).run().filter { !it.ok }.joinToString("; ") { it.detail } }
        assertTrue("add: is a rule, and m names no rules file" in problems { machine(it).remove("rules") })
        assertTrue("add: rule add writes nosuch, not a field of m" in problems { reduce(it, "add").putArray("writes").add("nosuch") })
        assertTrue("add: rule add writes no field" in problems { reduce(it, "add").putArray("writes") })
        assertTrue("add: rule add reads payload nosuch, not carried by add" in problems { reduce(it, "add").putArray("event").add("by").add("nosuch") })
    }

    @Test fun mutantsInsideARuleCannotBeMadeAndDroppingItsActionCan() = withProgram(program()) { p ->
        val ids = Mutate.all(p).map { it.id }
        assertTrue(ids.any { it.startsWith("drop-action") && "add" in it }, ids.toString())
        assertTrue("mutants inside a rule that writes fields cannot be made for rule actions" in Mutate.notApplicable(p), Mutate.notApplicable(p).toString())
    }
}
