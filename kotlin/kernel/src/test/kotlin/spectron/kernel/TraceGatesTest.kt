package spectron.kernel

import java.nio.file.Files
import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

// What a trace must not be able to pass with: a name the program does not have, an empty export, an instance nobody created, a capped world set, a value taken from nowhere.
// The working directory is the repository root.
class TraceGatesTest {
    private val cancel = Path.of("flows/cancel/cancel.json")
    private val order = """{"covers":{"order":"all"}}"""
    private fun file(vararg lines: String): Path = Files.createTempFile("trace", ".jsonl").also { Files.write(it, lines.toList()) }
    private fun run(options: TraceOptions, vararg lines: String, program: Program = Program.load(cancel)): TraceResult = TraceCheck(program, TraceParser.parse(file(*lines)), options = options).run()
    private fun run(vararg lines: String): TraceResult = run(TraceOptions(), *lines)
    private fun error(vararg lines: String): String = assertFailsWith<TraceError> { run(*lines) }.message!!

    @Test fun anEventTheMachineDoesNotHaveIsAnErrorNamingIt() {
        val m = error(order, """{"machine":"order","key":7,"from":"confirmed","to":"canceling","at":0,"event":"cancle"}""")
        assertTrue(m.contains(":2: event cancle is not an event of order"), m)
    }

    @Test fun aPayloadFieldTheEventDoesNotHaveIsAnErrorNamingIt() {
        val m = error(order, """{"machine":"order","key":7,"from":"confirmed","to":"canceling","at":0,"event":"cancel","payload":{"permanant":false}}""")
        assertTrue(m.contains(":2: payload.permanant is not a payload field of order.cancel"), m)
    }

    @Test fun aKeyOfALineTheSchemaDoesNotKnowIsAnErrorNamingIt() {
        assertTrue(error(order, """{"machine":"order","key":7,"to":"x","at":0,"evnt":"cancel"}""").contains(":2: evnt is not a key of a row"))
        assertTrue(error("""{"cover":{}}""", """{"machine":"order","key":7,"to":"x","at":0}""").contains(":1: cover is not a key of a header"))
    }

    @Test fun aPayloadWithNoEventThatNoEventTakesIsAViolation() {
        val r = run(order, """{"machine":"order","key":7,"from":"confirmed","to":"canceled","at":0,"payload":{"permanent":false}}""")
        assertTrue(assertNotNull(r.violation).reason!!.contains("no event of order explains confirmed -> canceled with the payload {permanent=false}"))
    }

    @Test fun aStateTheProgramDoesNotHaveIsListedAndOnlyNotCoveredUnlessStrict() {
        val rows = arrayOf(order, """{"machine":"order","key":7,"from":"confirmed","to":"bogus","at":0}""", """{"machine":"order","key":8,"from":"confirmed","to":"bogus","at":0}""")
        val r = run(*rows)
        assertEquals(0, r.exitCode())
        assertEquals(mapOf("order.bogus" to 2), r.unknownStates)
        val strict = run(TraceOptions(strict = true), *rows)
        assertEquals(1, strict.exitCode())
        assertTrue(strict.notAccepted().single().contains("2 steps not covered (--strict)"))
        assertEquals(1, run(TraceOptions(maxNotCovered = 1), *rows).exitCode())
        assertEquals(0, run(TraceOptions(maxNotCovered = 2), *rows).exitCode())
    }

    @Test fun underCoversAllAFromForAnInstanceNoRowCreatedIsAViolation() {
        val chain = Program.load(Path.of("ts/tests/programs/chain.json"))
        val r = run(TraceOptions(), """{"covers":{"m":"all"}}""", """{"machine":"m","key":5,"from":"sent","to":"delivered","at":0}""", """{"machine":"m","key":5,"from":"delivered","to":"acked","at":1}""", program = chain)
        assertTrue(assertNotNull(r.violation).reason!!.contains("no row created the instance and startIn does not allow sent"))
        assertNull(run(TraceOptions(), """{"covers":{"m":"all"}}""", """{"machine":"m","key":5,"from":"opened","to":"sent","at":0,"event":"send"}""", program = chain).violation)
    }

    @Test fun aTraceOfNoRowsIsAnErrorUnlessItIsMeant() {
        assertTrue(error(order).contains("the trace has no rows"))
        assertTrue(error().contains("the trace has no rows"))
        assertEquals(0, run(TraceOptions(allowEmpty = true), order).exitCode())
        assertTrue(assertFailsWith<TraceError> { TraceParser.parse(file("""{"key":1,"to":"p","at":0}""")) }.message!!.contains(":1: machine is missing"))
    }

    @Test fun aCappedWorldSetIsNeverAPass() {
        val r = run(TraceOptions(cap = 1), """{"covers":{"signup":"all","contact_check":"all"}}""", """{"machine":"signup","key":1,"to":"opened","at":0,"fields":{"contact":7}}""", program = Program.load(Path.of("flows/signup/v1.json")))
        assertTrue(r.capped)
        assertEquals(2, r.exitCode())
    }

    @Test fun aStepAllowedOnlyForAValueTheTraceLeftOutSaysSo() {
        val s = Program.load(Path.of("flows/signup/v1.json"))
        val rows = arrayOf("""{"covers":{"signup":"all","contact_check":"all"}}""", """{"machine":"signup","key":1,"to":"opened","at":0,"fields":{"contact":7}}""",
            """{"machine":"signup","key":1,"from":"opened","to":"confirmed","at":0,"tx":"a"}""", """{"machine":"contact_check","key":1,"to":"completed","at":0,"tx":"a"}""")
        val r = run(TraceOptions(), *rows, program = s)
        assertEquals(0, r.exitCode())
        assertEquals(listOf("signup/1.trusted=true"), r.steps[1].assumedValues)
        assertEquals(1, run(TraceOptions(strict = true), *rows, program = s).exitCode())
    }

    @Test fun aTxThatComesBackAfterAnotherIsAnError() {
        val s = Program.load(Path.of("flows/signup/v1.json"))
        val m = assertFailsWith<TraceError> {
            run(TraceOptions(), """{"covers":{"signup":"all"}}""", """{"machine":"signup","key":1,"to":"opened","at":0,"fields":{"contact":7,"trusted":false},"tx":"a"}""",
                """{"machine":"signup","key":2,"to":"opened","at":0,"fields":{"contact":8,"trusted":false},"tx":"b"}""", """{"machine":"signup","key":3,"to":"opened","at":0,"fields":{"contact":7,"trusted":false},"tx":"a"}""", program = s)
        }.message!!
        assertTrue(m.contains(":4: tx a comes back after another transaction"), m)
    }
}
