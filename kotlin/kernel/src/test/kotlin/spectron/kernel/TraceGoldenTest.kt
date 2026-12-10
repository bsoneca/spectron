package spectron.kernel

import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

// Check 3 on the committed traces. The working directory is the repository root.
class TraceGoldenTest {
    private fun check(trace: String, spec: String? = null): TraceResult {
        val path = Path.of(trace)
        val t = TraceParser.parse(path)
        val specPath = spec?.let { Path.of(it) } ?: path.toAbsolutePath().parent.resolve(t.spec!!).normalize()
        return TraceCheck(Program.load(specPath), t).run()
    }

    @Test fun cancelGoodIsAllowed() {
        val r = check("flows/cancel/traces/good.jsonl")
        assertNull(r.violation)
        assertEquals(listOf(Verdict.ALLOWED, Verdict.ALLOWED), r.steps.map { it.verdict })
    }

    @Test fun cancelBadViolatesCancelFinalAtStepTwo() {
        val r = check("flows/cancel/traces/bad.jsonl")
        val v = assertNotNull(r.violation)
        assertEquals(2, v.n)
        assertEquals("cancel_final", v.property)
        assertEquals(Verdict.ALLOWED, r.steps[0].verdict)
    }

    @Test fun signupGoodIsAllowed() {
        val r = check("flows/signup/traces/good.jsonl")
        assertNull(r.violation)
        assertTrue(r.steps.all { it.verdict == Verdict.ALLOWED }, r.steps.map { it.verdict }.toString())
    }

    @Test fun reuseChainIsAllowedV1AndViolatesV2AtTheFirstReuse() {
        val v1 = check("flows/signup/traces/reuse-chain.jsonl")
        assertNull(v1.violation)
        assertTrue(v1.steps.all { it.verdict == Verdict.ALLOWED })
        // every step is allowed, but the last one breaks proof_fresh in every consistent world (H7)
        val b = assertNotNull(v1.propertyBroken)
        assertEquals(7, b.n)
        assertEquals(listOf("proof_fresh"), b.broken.map { it.property })
        assertTrue(b.broken[0].detail.contains("40h old, limit 24h"), b.broken[0].detail)
        assertEquals(1, v1.exitCode())
        val v2 = check("flows/signup/traces/reuse-chain.jsonl", "flows/signup/v2.json")
        val v = assertNotNull(v2.violation)
        assertTrue(v.rows.any { it.machine == "contact_check" && it.fields["reused_from"] == 1L }, v.rows.toString())
        assertEquals(6, v.n)
    }

    @Test fun reuseChainIsAllowedByTheKeyedV1() {
        // The keyed v1 takes the highest key; with 3 requests the chain still agrees (key 2 is also the newest),
        // so it allows this trace too: the two programs differ only on other traces.
        val r = check("flows/signup/traces/reuse-chain.jsonl", "flows/signup/v1-keyed.json")
        assertNull(r.violation)
    }

    @Test fun anUnrecordedWriteIsAViolationJudgedAgainstTheTrackedState() {
        val r = check("flows/cancel/traces/unrecorded-write.jsonl")
        val v = assertNotNull(r.violation)
        assertEquals(2, v.n)
        assertTrue(v.reason!!.contains("the trace says from confirmed, but the instance was canceled: a write the trace did not record"), v.reason)
        assertEquals(1, r.exitCode())
    }

    @Test fun aRowWhosePayloadContradictsTheRulesIsAViolation() {
        val v = assertNotNull(check("flows/cancel/traces/wrong-payload.jsonl").violation)
        assertEquals(1, v.n)
        assertTrue(v.reason!!.contains("the rules give canceling, the trace says canceled"), v.reason)
    }

    @Test fun aMoveIntoAnOwnedStateNoArrowMakesIsAViolation() {
        val v = assertNotNull(check("flows/cancel/traces/owned-move.jsonl").violation)
        assertTrue(v.reason!!.contains("canceled_after_shipment is owned by the flow"), v.reason)
    }

    @Test fun aMoveIntoAStateTheFlowDoesNotOwnIsOnlyNotCovered() {
        val r = check("flows/cancel/traces/unowned.jsonl")
        assertNull(r.problem)
        assertEquals(listOf(Verdict.NOT_COVERED, Verdict.ALLOWED), r.steps.map { it.verdict })
        assertEquals(0, r.exitCode())
    }

    @Test fun aViolationAfterTheWorldSetWasCappedExitsTwo() {
        val f = java.nio.file.Files.createTempFile("capped", ".jsonl")
        java.nio.file.Files.writeString(f, """
            {"spec": "x", "covers": {}}
            {"machine": "signup", "key": 1, "from": null, "to": "opened", "at": 0}
            {"machine": "signup", "key": 1, "from": "opened", "to": "confirmed", "at": 0, "event": "check_contact"}
        """.trimIndent() + "\n")
        val r = TraceCheck(Program.load(Path.of("flows/signup/v1.json")), TraceParser.parse(f), cap = 2).run()
        assertTrue(r.capped)
        assertNotNull(r.violation)
        assertEquals(2, r.exitCode())
    }

    @Test fun aSpecJsonWhoseChartFailedSaysPropertiesDidNotRun() {
        val root = com.fasterxml.jackson.databind.ObjectMapper().readTree(java.nio.file.Files.readString(Path.of("flows/cancel/cancel.json"))) as com.fasterxml.jackson.databind.node.ObjectNode
        ((root["machines"]["order"]["setup"]) as com.fasterxml.jackson.databind.node.ObjectNode).set<com.fasterxml.jackson.databind.JsonNode>("guards", com.fasterxml.jackson.databind.ObjectMapper().readTree("{}"))
        val res = Explorer(Program.parse(root.toString(), "broken")).run()
        assertEquals(false, res.explored)
        @Suppress("UNCHECKED_CAST")
        val p = (SpecReport.json(res)["properties"] as Map<String, Map<String, Any?>>).getValue("cancel_final")
        assertEquals(false, p["ran"])
        assertEquals(null, p["holds"])
    }
}
