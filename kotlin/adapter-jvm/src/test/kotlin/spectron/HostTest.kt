package spectron

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** The host speaks `spectron-adapter/1`: each request is a line, each reply one line, answered in order. */
class HostTest {
    private val mapper = ObjectMapper()

    private fun serve(vararg requests: String): List<JsonNode> {
        val out = ByteArrayOutputStream()
        val host = Host(mapOf("cancel-fixed" to listOf("guardTransient")), { name, mutant -> if (name == "cancel-fixed" && mutant == null) adapterByName(name) else null },
            ByteArrayInputStream((requests.joinToString("\n") + "\n").toByteArray()), out)
        assertEquals(0, host.serve())
        return out.toString(Charsets.UTF_8).lines().filter { it.isNotBlank() }.map { mapper.readTree(it) }
    }

    @Test fun helloNamesTheProtocolTheCapabilitiesAndTheAdapters() {
        val r = serve("""{"id":1,"op":"hello","protocol":"spectron-adapter/1"}""")[0]
        assertEquals(1, r["id"].asInt())
        assertEquals("spectron-adapter/1", r["protocol"].asText())
        assertTrue(r["adapters"]["cancel-fixed"]["capabilities"].map { it.asText() }.containsAll(listOf("snapshot", "points", "fault", "fingerprint", "batch")))
        assertTrue(r["adapters"]["cancel-fixed"]["capabilities"].none { it.asText() == "pause" })
    }

    @Test fun anErrorReplyKeepsTheRequestIdAndNamesItsKind() {
        val r = serve("""{"id":7,"op":"nope"}""", "this is not json", """{"id":9,"op":"start"}""")
        assertEquals(7, r[0]["id"].asInt())
        assertEquals("bad-request", r[0]["error"]["kind"].asText())
        assertEquals("bad-request", r[1]["error"]["kind"].asText())
        assertEquals("unsupported", r[2]["error"]["kind"].asText())
        assertEquals(9, r[2]["id"].asInt())
    }

    @Test fun resetGivesAHandleAFingerprintAndTheObservedWorld() {
        val r = serve(
            """{"id":1,"op":"hello","protocol":"spectron-adapter/1"}""",
            """{"id":2,"op":"open","adapter":"cancel-fixed"}""",
            """{"id":3,"op":"reset"}""",
            """{"id":4,"op":"bye"}""",
        )
        assertEquals(3, r[2]["id"].asInt())
        assertTrue(r[2]["snap"].isIntegralNumber)
        assertTrue(r[2]["fingerprint"].isTextual)
        assertTrue(r[2]["observe"]["rows"].isObject)
        assertEquals(4, r[3]["id"].asInt())
    }
}
