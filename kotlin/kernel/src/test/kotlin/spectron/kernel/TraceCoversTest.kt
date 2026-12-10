package spectron.kernel

import java.nio.file.Files
import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

// Rule 3b and the covers values `own` and `snapshot`. The working directory is the repository root.
class TraceCoversTest {
    private fun file(vararg lines: String): Path = Files.createTempFile("trace", ".jsonl").also { Files.write(it, lines.toList()) }
    private fun cancel(trace: String): TraceResult {
        val t = TraceParser.parse(Path.of(trace))
        return TraceCheck(Program.load(Path.of("flows/cancel/cancel.json")), t).run()
    }

    // ---- 3b
    @Test fun leavingAnOwnedStateByNoArrowIsAViolation() {
        val v = assertNotNull(cancel("flows/cancel/traces/overwrite.jsonl").violation)
        assertEquals(2, v.n)
        assertTrue(v.reason!!.contains("order/7 left canceling, which the flow owns, for shipped"), v.reason)
    }

    @Test fun ruleThreeBDoesNotFireOnTheExistingVerdicts() {
        assertNull(cancel("flows/cancel/traces/env-declared.jsonl").violation)
        assertNull(cancel("flows/cancel/traces/unowned.jsonl").violation)
        assertTrue(cancel("flows/cancel/traces/owned-move.jsonl").violation!!.reason!!.contains("canceled_after_shipment is owned by the flow"))
    }

    // ---- own
    // opened -send-> sent (flow), sent -deliver-> delivered (env), delivered -ack-> acked (flow); delivered is not owned
    private val synthetic = """
        {"name":"synthetic","rules":"v1","coverage":{"m":"partial"},
         "machines":{"m":{
           "config":{"id":"m","initial":"opened","startIn":["opened"],"states":{
             "opened":{"on":{"send":[{"target":"sent"}]}},
             "sent":{"on":{"deliver":[{"target":"delivered"}]}},
             "delivered":{"on":{"ack":[{"target":"acked"}]}},
             "acked":{}}},
           "setup":{"types":{"key":"id","context":{"id":"int"},"spawnedBy":"outside","input":[],
             "events":{"send":{"tier":"outside","payload":{}},"deliver":{"tier":"env","payload":{}},"ack":{"tier":"outside","payload":{}}}},
             "reads":{},"guards":{},"actions":{}}}},
         "properties":{},"bounds":{"instances":1,"contacts":[],"clock":[0,1]}}
    """.trimIndent()

    @Test fun ownGapBridgedByAnEnvArrowIsAllowedWithOneAssumedMove() {
        val trace = file(
            """{"covers":{"m":"own"}}""",
            """{"machine":"m","key":1,"from":"opened","to":"sent","at":0,"event":"send"}""",
            """{"machine":"m","key":1,"from":"delivered","to":"acked","at":1,"event":"ack"}""",
        )
        val r = TraceCheck(Program.parse(synthetic), TraceParser.parse(trace)).run()
        assertNull(r.violation, r.violation?.reason)
        assertEquals(Verdict.ALLOWED, r.steps[1].verdict)
        assertEquals(1, r.steps[1].assumed.size)
        assertTrue(r.steps[1].assumed[0].contains("deliver"), r.steps[1].assumed.toString())
        // the same trace under `all` has a write it did not record
        val all = file(
            """{"covers":{"m":"all"}}""",
            """{"machine":"m","key":1,"from":"opened","to":"sent","at":0,"event":"send"}""",
            """{"machine":"m","key":1,"from":"delivered","to":"acked","at":1,"event":"ack"}""",
        )
        assertNotNull(TraceCheck(Program.parse(synthetic), TraceParser.parse(all)).run().violation)
    }

    @Test fun ownGapOutOfAStaysState() {
        val v = assertNotNull(cancel("flows/cancel/traces/own-stays.jsonl").violation)
        assertEquals(2, v.n)
        assertEquals("cancel_final", v.property)
        assertTrue(v.reason!!.contains("order/7 left canceled for confirmed by a write the trace did not record"), v.reason)
    }

    @Test fun ownGapOutOfAnOwnedState() {
        val v = assertNotNull(cancel("flows/cancel/traces/own-overwrite.jsonl").violation)
        assertEquals(2, v.n)
        assertTrue(v.reason!!.contains("an unrecorded write moved order/7 from canceling, which the flow owns, to error"), v.reason)
    }

    @Test fun ownGapOutOfAnOwnedStateInTheSyntheticProgramIsAViolation() {
        // a gap out of an owned state in the synthetic program (acked has no env arrow out): an overwrite
        val trace = file(
            """{"covers":{"m":"own"}}""",
            """{"machine":"m","key":1,"from":"opened","to":"sent","at":0,"event":"send"}""",
            """{"machine":"m","key":1,"from":"delivered","to":"acked","at":1,"event":"ack"}""",
            """{"machine":"m","key":1,"from":"opened","to":"sent","at":1}""",
        )
        val r = TraceCheck(Program.parse(synthetic), TraceParser.parse(trace)).run()
        assertEquals(3, r.violation!!.n)
        assertTrue(r.violation!!.reason!!.contains("an unrecorded write moved m/1 from acked, which the flow owns, to opened"), r.violation!!.reason)
    }

    @Test fun ownGapOutOfAnUnownedStateIsThenJudgedAsAnOrdinaryStep() {
        // the order was shipped (env only), the trace says pending, and no env path leads from shipped to pending: the row is taken to have been
        // in pending, and `pending -> awaiting_payment` is then an env arrow like any other
        val own = file(
            """{"covers":{"order":"own"}}""",
            """{"machine":"order","key":7,"from":"confirmed","to":"shipped","at":0}""",
            """{"machine":"order","key":7,"from":"pending","to":"awaiting_payment","at":1}""",
        )
        val c = TraceCheck(Program.load(Path.of("flows/cancel/cancel.json")), TraceParser.parse(own)).run()
        assertNull(c.violation, c.violation?.reason)
        assertEquals(Verdict.OUTSIDE, c.steps[1].verdict)
        assertTrue(c.steps[1].note!!.contains("taken to have been in pending"), c.steps[1].note)
    }

    @Test fun ownGapThenAStepTheRulesForbidFromTheRowsFromStateIsAViolation() {
        // a trace where row 2 says pending -> canceled_after_shipment by cancel {permanent:false}; the rules give canceling from pending
        val trace = file(
            """{"covers":{"order":"own"}}""",
            """{"machine":"order","key":7,"from":"confirmed","to":"shipped","at":0}""",
            """{"machine":"order","key":7,"from":"pending","to":"canceled_after_shipment","at":1,"event":"cancel","payload":{"permanent":false}}""",
        )
        val r = TraceCheck(Program.load(Path.of("flows/cancel/cancel.json")), TraceParser.parse(trace)).run()
        val v = assertNotNull(r.violation, "own coverage let the forbidden step through")
        assertEquals(2, v.n)
        assertTrue(v.reason!!.contains("the rules give canceling, the trace says canceled_after_shipment"), v.reason)
        assertEquals(1, r.exitCode())
        // the same trace under `all` is a violation too: `own` is no weaker here
        val all = file(trace.toFile().readLines().first().replace("own", "all"), *trace.toFile().readLines().drop(1).toTypedArray())
        assertNotNull(TraceCheck(Program.load(Path.of("flows/cancel/cancel.json")), TraceParser.parse(all)).run().violation)
    }

    // ---- snapshot
    private fun snapshot(trace: String, spec: String): SnapshotResult {
        val p = Program.load(Path.of(spec))
        return SnapshotCheck(p, TraceParser.parse(Path.of(trace))).run()
    }

    @Test fun snapshotReachableWithAWitness() {
        val r = snapshot("flows/signup/traces/snapshot-reuse.jsonl", "flows/signup/v1.json")
        assertEquals(0, r.exitCode())
        assertEquals(6, r.witness!!.size)
    }

    @Test fun snapshotUnreachableListsTheUnmatchedRow() {
        val r = snapshot("flows/signup/traces/snapshot-reuse.jsonl", "flows/signup/v2.json")
        assertEquals(1, r.exitCode())
        assertTrue(r.unmatched.any { it.ref.toString() == "contact_check/2" }, r.unmatched.toString())
        assertEquals(1, snapshot("flows/signup/traces/snapshot-stale.jsonl", "flows/signup/v1.json").exitCode())
    }

    @Test fun snapshotNeedingMoreInstancesThanTheBoundsIsExitTwo() {
        val lines = mutableListOf("""{"covers":{"signup":"snapshot","contact_check":"snapshot"}}""")
        for (k in 1..4) lines += """{"machine":"signup","key":$k,"to":"confirmed","at":0,"fields":{"contact":7,"trusted":false}}"""
        val r = SnapshotCheck(Program.load(Path.of("flows/signup/v1.json")), TraceParser.parse(file(*lines.toTypedArray()))).run()
        assertEquals(2, r.exitCode())
        assertNotNull(r.outOfBounds)
    }

    private val signupRows = arrayOf(
        """{"machine":"signup","key":1,"to":"confirmed","at":0,"fields":{"contact":7,"trusted":false}}""",
        """{"machine":"contact_check","key":1,"to":"completed","at":0,"fields":{"contact":7,"created_at":0,"reused_from":null}}""",
    )
    private val bothSnapshot = """{"covers":{"signup":"snapshot","contact_check":"snapshot"}}"""

    @Test fun aSnapshotValueOutsideTheBoundsIsNotDecidedNotAViolation() {
        val program = Program.load(Path.of("flows/signup/v1.json"))
        // contact 9 is not in contacts [7, 8]
        val contact = SnapshotCheck(program, TraceParser.parse(file(bothSnapshot, signupRows[0].replace("7", "9"), signupRows[1]))).run()
        assertEquals(2, contact.exitCode()); assertTrue(contact.outOfBounds!!.contains("contact=9"), contact.outOfBounds)
        // created_at 35 is not in the clock [0, 20, 40]
        val clock = SnapshotCheck(program, TraceParser.parse(file(bothSnapshot, signupRows[0], signupRows[1].replace("\"created_at\":0", "\"created_at\":35")))).run()
        assertEquals(2, clock.exitCode()); assertTrue(clock.outOfBounds!!.contains("created_at=35"), clock.outOfBounds)
        assertTrue(SnapshotReport.text("f", "s", clock).contains("Verdict: not decided"))
        // in bounds, the same rows are decided (here: reachable or not, but never exit 2)
        assertTrue(SnapshotCheck(program, TraceParser.parse(file(bothSnapshot, *signupRows))).run().exitCode() != 2)
    }

    @Test fun aSnapshotSearchCutByTheDepthBoundIsNotDecided() {
        val program = Program.parse(synthetic.replace(""""clock":[0,1]}""", """"clock":[0,1],"depth":2}"""))
        val trace = file("""{"covers":{"m":"snapshot"}}""", """{"machine":"m","key":1,"to":"acked","at":0}""")
        val r = SnapshotCheck(program, TraceParser.parse(trace)).run()
        assertEquals(2, r.exitCode())
        assertTrue(r.outOfBounds!!.contains("cut by bounds.depth 2"), r.outOfBounds)
        // deep enough, it is reachable; a state the bound did not cut is still a plain violation
        assertEquals(0, SnapshotCheck(Program.parse(synthetic.replace(""""clock":[0,1]}""", """"clock":[0,1],"depth":9}""")), TraceParser.parse(trace)).run().exitCode())
        assertEquals(1, SnapshotCheck(Program.parse(synthetic.replace(""""clock":[0,1]}""", """"clock":[0,1],"depth":9}""")), TraceParser.parse(file("""{"covers":{"m":"snapshot"}}""", """{"machine":"m","key":1,"to":"nowhere","at":0}"""))).run().exitCode())
    }

    @Test fun aSnapshotHeaderThatLeavesAMachineOutIsATraceError() {
        val program = Program.load(Path.of("flows/signup/v1.json"))
        val t = TraceParser.parse(file("""{"covers":{"signup":"snapshot"}}""", signupRows[0]))
        val e = assertFailsWith<TraceError> { SnapshotCheck(program, t).run() }
        assertTrue(e.message!!.contains("contact_check"), e.message)
    }

    @Test fun snapshotMixedWithAnotherCoversIsATraceError() {
        val t = file(
            """{"covers":{"signup":"snapshot","contact_check":"all"}}""",
            """{"machine":"signup","key":1,"to":"confirmed","at":0}""",
        )
        assertFailsWith<TraceError> { TraceParser.parse(t) }
    }
}
