package spectron

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

class WrapLateTest {
    @Test fun aSynchronousCallTimesOutNowAndTakesEffectOnlyWhenTheHolderLandsIt() {
        val real = RecordingMailer()
        val seen = mutableListOf<Triple<String, Any?, String?>>()
        val late = LateAt(2)
        val port = Wrap.port(Mailer::class.java, real, late, Done { l, r, f -> seen += Triple(l, r, f?.message) })
        assertEquals(1, port.send("a"))
        val e = assertFailsWith<LostResponse> { port.send("b") }
        assertEquals(true, e.late)
        assertEquals("Mailer.send", late.late)
        assertEquals(listOf("a"), real.sent) // the effect has not landed: the code's own read sees nothing
        assertEquals(1, seen.size) // done was told of the first call only
        late.land()
        assertEquals(listOf("a", "b"), real.sent)
        assertEquals(Triple("Mailer.send", 2, null), seen.last()) // done is told at landing
        late.land() // landing twice makes the call once
        assertEquals(listOf("a", "b"), real.sent)
        assertEquals(3, port.send("c")) // only the k-th is late
    }

    @Test fun aLostFactoryGivesTheCallerThePortsOwnTimeout() {
        val real = RecordingMailer()
        val late = LateAt(1)
        val port = Wrap.port(Mailer::class.java, real, late, lost = { ClientTimeout(it) })
        assertEquals("client timed out: Mailer.send", assertFailsWith<ClientTimeout> { port.send("a") }.message)
        late.land()
        assertEquals(listOf("a"), real.sent)
    }

    @Test fun aSuspendCallThatReallySuspendsTimesOutNowAndLandsThroughBlocking() {
        val real = RecordingMailer()
        val late = LateAt(1)
        val port = Wrap.port(Mailer::class.java, real, late)
        assertFailsWith<LostResponse> { Blocking.run { port.sendLater("a") } }
        assertEquals(emptyList(), real.sent)
        late.land()
        assertEquals(listOf("a"), real.sent)
    }

    @Test fun aRealCallThatFailsWhenItLandsIsSwallowedAndNothingLanded() {
        val failing = object : Mailer {
            override fun send(to: String): Int = throw IllegalStateException("refused")
            override suspend fun sendLater(to: String): Int = throw IllegalStateException("refused")
        }
        val told = mutableListOf<String?>()
        val late = LateAt(1)
        val port = Wrap.port(Mailer::class.java, failing, late, Done { _, _, f -> told += f?.message })
        assertFailsWith<LostResponse> { port.send("a") }
        late.land()
        assertEquals(listOf<String?>("refused"), told)
        assertNull(LateAt(1).also { it.land() }.late)
    }

    @Test fun theLateResponseSaysItTimedOutBeforeItTookEffect() {
        val m = LostResponse("X.y", late = true).message!!
        assertTrue("timed out before it took effect" in m && "after the command" in m)
    }
}
