package spectron

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue
import spectron.kernel.Cmd

/** The failing test `spectron replay --test` exports: the hello that declares it, the text the host renders, and the [Exported] checks the text drives the code through. */
class ExportTest {
    private val mapper = ObjectMapper()

    /** The writer the host of the library is built with (`spectron.HostKt`), and so the host under test here. */
    private val writer = TestExport("spectron.adapterByName")

    private fun serve(vararg requests: String, exporter: TestExport? = writer): List<JsonNode> {
        val out = ByteArrayOutputStream()
        val host = Host(mapOf("cancel-fixed" to listOf("guardTransient")), { name, _ -> adapterByName(name) },
            ByteArrayInputStream((requests.joinToString("\n") + "\n").toByteArray()), out, exporter = exporter)
        assertEquals(0, host.serve())
        return out.toString(Charsets.UTF_8).lines().filter { it.isNotBlank() }.map { mapper.readTree(it) }
    }

    // ---- 1. the handshake: protocol 1.3, and the capability it adds

    @Test fun helloSays1_3AndDeclaresTestWhenItHasAFailingTestWriter() {
        val r = serve("""{"id":1,"op":"hello","protocol":"spectron-adapter/1"}""")[0]
        assertEquals(Host.REPLY_PROTOCOL_TEST, r["protocol"].asText())
        assertTrue(r["adapters"]["cancel-fixed"]["capabilities"].map { it.asText() }.contains("test"), r.toString())
        // the capability is the op: a scenario of it comes back as the file and the text of a test
        assertEquals("SpectronCancelFixedSeqTest.kt", serve("""{"id":2,"op":"test","adapter":"cancel-fixed","scenario":$seq}""")[0]["test"]["file"].asText())
        // and without the writer the same hello is the 1.2 one, with no `test` and no op
        assertEquals("spectron-adapter/1.1", serve("""{"id":1,"op":"hello","protocol":"spectron-adapter/1"}""", exporter = null)[0]["protocol"].asText())
        assertEquals("unsupported", serve("""{"id":2,"op":"test","adapter":"cancel-fixed","scenario":{}}""", exporter = null)[0]["error"]["kind"].asText())
    }

    // ---- 2 and 3. the text: the literals of a seq scenario, and always the same bytes

    private val seq = """{"kind":"seq","title":"cancel-fixed against cancel, rules v1 (flows/cancel/cancel.json), sequential","found":"order/1.state: specification canceled, code canceling",""" +
        """"program":{"path":"flows/cancel/cancel.json","sha256":"${"a".repeat(64)}"},"exclude":{"order":["canceled_late_at"]},""" +
        """"steps":[{"cmd":{"create":{"machine":"order","key":1,"input":{"shipped_at":null},"state":"pending"}},"variant":"","now":0,"reply":"applied","text":"create order/1 {} in pending"},""" +
        """{"cmd":{"send":{"machine":"order","key":1,"event":"cancel","payload":{"permanent":false}}},"variant":"","now":0,"reply":"applied","text":"send order/1 cancel {permanent=false}"}],""" +
        """"world":{"rows":{"order/1":{"state":"canceled","fields":{"canceled_late_at":0,"id":1}}},"outbox":[]}}"""

    @Test fun aSeqScenarioIsRenderedWithItsCommandsAsKotlinLiterals() {
        val (file, text) = writer.render("cancel-fixed", null, mapper.readTree(seq))
        assertEquals("SpectronCancelFixedSeqTest.kt", file)
        assertTrue("""Cmd.Create("order", 1, mapOf(), "pending")""" in text, text)
        assertTrue("""Cmd.Send("order", 1, "cancel", mapOf("permanent" to false))""" in text, text)
        assertTrue("""exclude = mapOf("order" to setOf("canceled_late_at"))""" in text, text)
        assertTrue("""t.world(""" in text, text)
    }

    @Test fun theSameScenarioAlwaysGivesTheSameBytes() {
        val one = writer.render("cancel-v1", "guardTransient", mapper.readTree(seq))
        val two = writer.render("cancel-v1", "guardTransient", mapper.readTree(seq))
        assertEquals(one, two)
        // the mutant names its own file: no timestamp, no random name, and nothing left to chance in the literals
        assertTrue(one.first.startsWith("SpectronCancelV1Guard"), one.first)
    }

    // ---- 4. the interleaved check: the acceptance pair of the cancel flow

    private val soft = Cmd.Send("order", 1, "cancel", mapOf("permanent" to false))
    private val hard = Cmd.Send("order", 1, "cancel", mapOf("permanent" to true))

    /** What the specification allows: either order, and each leaves the order canceled. */
    private val outcomes = listOf(
        Exported.Outcome("A;B", "applied", "applied", """{"rows":{"order/1":{"state":"canceled","fields":{"id":1}}},"outbox":[]}"""),
        Exported.Outcome("B;A", "refused", "applied", """{"rows":{"order/1":{"state":"canceled","fields":{"id":1}}},"outbox":[]}"""),
    )

    private val ordered = Cmd.Create("order", 1, emptyMap(), "pending")

    @Test fun theAcceptancePairIsADifferenceOnV1AndNoneOnTheFixedCode() {
        fun pair(name: String) {
            // the prefix first, as the exported test runs it: the pair must not reset what it left
            val t = Exported(adapterByName(name))
            t.step(ordered, 0, "", "applied")
            t.pair(Exported.Side(soft), Exported.Side(hard), 0, 2, false, 2000L, outcomes)
        }
        // v1 writes the transient state with `update`: it lands over what B canceled, a world no serial order is
        assertFailsWith<AssertionError> { pair("cancel-v1") }
        // the fixed code writes conditionally: the pair is one the specification allows
        pair("cancel-fixed")
    }

    // ---- 5. the fault check: a lost answer, at the signup flow's dispatch

    private val signedUp = Cmd.Create("signup", 1, mapOf("contact" to 7L, "trusted" to false), "opened")
    private val checkContact = Cmd.Send("signup", 1, "check_contact")
    private val before = """{"rows":{"signup/1":{"state":"opened","fields":{"contact":7,"id":1,"trusted":false}}},"outbox":[]}"""

    /** What the specification leaves when the check runs once: the code sent, and the send in the outbox once. */
    private val spec = """{"rows":{"contact_check/1":{"state":"code_sent","fields":{"contact":7,"created_at":0,"request":1,"trusted":false}},""" +
        """"signup/1":{"state":"checking","fields":{"contact":7,"id":1,"trusted":false}}},"outbox":[{"ref":"contact_check/1","effect":"send_code","payload":{"contact":7,"request":1}}]}"""

    private fun lostAtDispatch(name: String) {
        val t = Exported(adapterByName(name))
        t.step(signedUp, 0, "", "applied")
        t.fault(checkContact, 0, "", "lose", "VerificationPort.dispatchCode", 1, "retryable", "applied", spec, before)
    }

    @Test fun aLostAnswerSendsTheCodeTwiceOnTheRetryOnFixed2AndOnceOnFixed4() {
        // fixed2 takes back the claim of a send that failed, and so sends a second one when the answer was only lost
        assertFailsWith<AssertionError> { lostAtDispatch("signup-fixed2") }
        // fixed4 sends with the request as an idempotency key: the retry sends once, and the world is the specification's
        lostAtDispatch("signup-fixed4")
    }

    // ---- 6. a difference of a kind no test is exported of

    @Test fun aKindNoTestIsExportedOfIsUnsupported() {
        val r = serve("""{"id":2,"op":"test","adapter":"cancel-fixed","scenario":{"kind":"stall","title":"a stalled call","found":"","program":{},"exclude":{},"steps":[]}}""")[0]
        assertEquals("unsupported", r["error"]["kind"].asText(), r.toString())
    }
}