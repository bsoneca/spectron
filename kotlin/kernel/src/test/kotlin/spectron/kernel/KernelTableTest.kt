package spectron.kernel

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

// The table of single-instance arrows (Table.kt): its counts for the cancel flow are pinned, and what it leaves out is named. The working directory is the repository root.
class KernelTableTest {
    private val cancel = Table.build(Program.load(java.nio.file.Path.of("flows/cancel/cancel.json")))

    @Test fun cancelHasEveryStateFieldEventAndPayload() {
        // 12 states x 2 (the shipment known or not) x (the cancel with 2 x 4 payloads + 7 env events)
        assertEquals(360, cancel.lines.size)
        assertEquals(emptyList(), cancel.skipped)
        assertEquals(150, cancel.lines.count { it.target != null })
        assertEquals(210, cancel.lines.count { it.target == null })
        assertEquals(mapOf("cancel" to 12 * 2 * 8, "to_awaiting_payment" to 24, "to_payment_started" to 24, "to_payment_received" to 24, "to_payment_settled" to 24, "to_confirmed" to 24, "to_shipped" to 24, "to_error" to 24),
            cancel.lines.groupingBy { it.event }.eachCount())
    }

    @Test fun cancelAnswersAreTheKernelsOwn() {
        fun line(state: String, shipped: Long?, permanent: Boolean, at: Long?) = cancel.lines.single {
            it.state == state && it.fields["shipped_at"] == shipped && it.event == "cancel" && it.payload == mapOf("permanent" to permanent, "canceled_at" to at)
        }
        assertEquals("canceled", line("pending", null, true, null).target)
        assertEquals("canceling", line("pending", 1, false, 2).target)
        assertEquals(null, line("canceling", 1, false, 2).target) // not permanent: refused
        assertEquals("canceled_after_shipment", line("shipped", 1, false, 1).target) // at the shipment's hour: late
        assertEquals(null, line("shipped", 1, false, 0).target) // before it
        assertEquals(null, line("shipped", null, false, 1).target) // the shipment unknown: false for every operator
        assertEquals(null, line("shipped", 1, false, null).target) // the instant unknown too
        assertEquals(null, line("canceled", 1, true, 1).target) // ignored, though permanent
    }

    @Test fun anArrowThatSpawnsSendsOrReadsIsListedNotTabled() {
        val signup = Table.build(Program.load(java.nio.file.Path.of("flows/signup/v2.json")))
        assertEquals(listOf(Triple("signup", "opened", "check_contact") to listOf("spawn", "send"), Triple("contact_check", "code_sent", "verify") to listOf("send")),
            signup.skipped.map { Triple(it.machine, it.state, it.event) to it.why })
        assertTrue(signup.lines.none { it.machine == "signup" && it.state == "opened" && it.event == "check_contact" })
        // a moving arrow of an inside event is a line, delivered as a send would deliver it, and the hour it stamps is the clock's
        val start = signup.lines.filter { it.machine == "contact_check" && it.event == "start" && it.state == "new" }
        assertEquals(36 * 3, start.size)
        assertTrue(start.all { it.target == "code_sent" && it.after!!["created_at"] == it.now })
        assertEquals(setOf(0L, 20L, 40L), start.map { it.now }.toSet())
    }

    @Test fun theLinesAreJsonOneToALineWithTheirAnswer() {
        val lines = cancel.toJsonLines().trim().lines()
        assertEquals(361, lines.size)
        assertEquals("""{"kind":"table","program":"cancel","rules":"v1"}""", lines[0])
        assertEquals("""{"kind":"line","machine":"order","state":"pending","fields":{"id":1,"shipped_at":null,"canceled_late_at":null},"now":0,"event":"cancel","tier":"outside","payload":{"permanent":false,"canceled_at":null},"result":{"target":"canceling","fields":{"id":1,"shipped_at":null,"canceled_late_at":null}},"reason":""}""", lines[1])
        assertTrue(lines.drop(1).any { it.endsWith(""""result":"refused","reason":"canceled ignores cancel"}""") })
        // every refusal is an arrow's: the kernel names no bad command and no cycle
        assertTrue(cancel.lines.filter { it.target == null }.all { it.reason == "${it.state} ignores ${it.event}" })
    }
}
