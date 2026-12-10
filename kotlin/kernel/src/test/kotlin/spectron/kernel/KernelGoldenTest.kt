package spectron.kernel

import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.databind.node.ObjectNode
import java.nio.file.Files
import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

// Golden test of check 1. The working directory is the repository root.
class KernelGoldenTest {
    private val mapper = ObjectMapper()
    private fun spec(path: String): SpecResult = Explorer(Program.load(Path.of(path))).run()
    private fun eval(path: String) = mapper.readTree(Files.readString(Path.of(path)))

    @Test
    fun signupV1MatchesTheGoldenReport() {
        val r = spec("flows/signup/v1-keyed.json")
        val golden = eval("flows/signup/golden/v1.json")
        assertTrue(r.chart.all { it.ok }, r.chart.toString())
        assertEquals(false, r.properties.getValue("contact_proven").ok)
        assertEquals(4, r.properties.getValue("contact_proven").ledger!!.size)
        assertEquals(false, r.properties.getValue("proof_fresh").ok)
        assertEquals(9, r.properties.getValue("proof_fresh").ledger!!.size)
        assertEquals(true, r.properties.getValue("one_code").ok)
        assertEquals(true, r.properties.getValue(NO_DROPPED_TRIGGERS).ok)
        assertEquals(emptyList(), r.unreached)
        // The golden report counts worlds by (now, rows, entered, evidence, outbox).
        assertEquals(108321, r.worlds)
        assertEquals(golden["worlds"].asInt(), r.worlds)
        assertEquals(golden["commits"].asInt(), r.commits)
        assertEquals(golden["guards"]["evaluations"].asLong(), r.guardEvaluations)
        // Same shortest ledgers, command for command.
        for (p in listOf("contact_proven", "proof_fresh")) {
            val mine = r.properties.getValue(p).ledger!!.map { Json.mapper.valueToTree<com.fasterxml.jackson.databind.JsonNode>(it.toJson()) }
            assertEquals(golden["properties"][p]["ledger"].map { it.toString() }, mine.map { it.toString() }, p)
        }
    }

    @Test
    fun signupV2AllHold() {
        val r = spec("flows/signup/v2.json")
        val golden = eval("flows/signup/golden/v2.json")
        assertTrue(r.chart.all { it.ok }, r.chart.toString())
        for ((n, p) in r.properties) assertTrue(p.ok, "$n: ${p.detail}")
        assertEquals(emptyList(), r.unreached)
        assertEquals(golden["worlds"].asInt(), r.worlds)
        assertEquals(golden["commits"].asInt(), r.commits)
        assertEquals(golden["guards"]["evaluations"].asLong(), r.guardEvaluations)
    }

    @Test
    fun orderByChangesOnlyWhichCheckIsReused() {
        // The patched v1 (orderBy created_at) is still violated the same way; only the read's choice differs.
        val r = spec("flows/signup/v1.json")
        assertEquals(4, r.properties.getValue("contact_proven").ledger!!.size)
        assertEquals(9, r.properties.getValue("proof_fresh").ledger!!.size)
        assertEquals(true, r.properties.getValue("one_code").ok)
    }

    @Test
    fun cancelFinalHolds() {
        val r = spec("flows/cancel/cancel.json")
        assertTrue(r.chart.all { it.ok }, r.chart.toString())
        assertEquals(true, r.properties.getValue("cancel_final").ok, r.properties.getValue("cancel_final").detail)
        assertEquals(true, r.properties.getValue(NO_DROPPED_TRIGGERS).ok)
        assertEquals(emptyList(), r.unreached)
        assertEquals(false, r.depthLimited)
    }

    @Test
    fun anEnvArrowOutOfCanceledBreaksCancelFinal() {
        val root = mapper.readTree(Files.readString(Path.of("flows/cancel/cancel.json"))) as ObjectNode
        val order = root["machines"]["order"] as ObjectNode
        (order["setup"]["types"]["events"] as ObjectNode).set<ObjectNode>("to_pending", mapper.readTree("""{"tier":"env","payload":{}}"""))
        (order["config"]["states"]["canceled"] as ObjectNode).set<ObjectNode>("on", mapper.readTree("""{"to_pending":[{"target":"pending","actions":[]}]}"""))
        val r = Explorer(Program.parse(mapper.writeValueAsString(root), "broken")).run()
        assertTrue(r.chart.all { it.ok }, r.chart.toString())
        val p = r.properties.getValue("cancel_final")
        assertEquals(false, p.ok)
        // The order must be born canceled (startIn) and then moved by the env arrow: two commands, none shorter.
        assertEquals(2, p.ledger!!.size)
        assertEquals(Cmd.Create("order", 1, emptyMap(), "canceled"), p.ledger!![0])
        assertEquals(Cmd.Env("order", 1, "to_pending"), p.ledger!![1])
        assertTrue(p.detail!!.contains("left canceled for pending"), p.detail)
    }
}
