package spectron

import java.util.Collections
import kotlin.coroutines.intrinsics.COROUTINE_SUSPENDED
import kotlin.coroutines.intrinsics.suspendCoroutineUninterceptedOrReturn
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

interface Mailer {
    fun send(to: String): Int
    suspend fun sendLater(to: String): Int
}

/** A provider that remembers what it was asked to send: the effect of a call. */
class RecordingMailer : Mailer {
    val sent = Collections.synchronizedList(mutableListOf<String>())
    override fun send(to: String): Int { sent += to; return sent.size }
    override suspend fun sendLater(to: String): Int = suspendCoroutineUninterceptedOrReturn { c ->
        Thread({ c.resumeWith(runCatching { sent += to; sent.size }) }, "hop-mailer").also { it.isDaemon = true }.start()
        COROUTINE_SUSPENDED
    }
}

/** The port client's own timeout. */
class ClientTimeout(val label: String) : RuntimeException("client timed out: $label")

class WrapLoseTest {
    @Test fun aSynchronousCallRunsWholeThenTheCallerSeesALostResponseAndDoneSawTheSuccess() {
        val real = RecordingMailer()
        val seen = mutableListOf<Triple<String, Any?, String?>>()
        val loser = LoseAt(2)
        val port = Wrap.port(Mailer::class.java, real, loser, Done { l, r, f -> seen += Triple(l, r, f?.message) })
        assertEquals(1, port.send("a"))
        val e = assertFailsWith<LostResponse> { port.send("b") }
        assertEquals("Mailer.send", e.label)
        assertEquals(listOf("a", "b"), real.sent) // the effect landed
        assertEquals("Mailer.send", loser.lost)
        assertEquals(Triple("Mailer.send", 2, null), seen.last())
        assertEquals(3, port.send("c")) // only the k-th loses its answer
    }

    @Test fun aLostFactoryGivesTheCallerThePortsOwnTimeout() {
        val real = RecordingMailer()
        val port = Wrap.port(Mailer::class.java, real, LoseAt(1), lost = { ClientTimeout(it) })
        val e = assertFailsWith<ClientTimeout> { port.send("a") }
        assertEquals("client timed out: Mailer.send", e.message)
        assertEquals(listOf("a"), real.sent)
    }

    @Test fun aSuspendCallThatReallySuspendsResumesTheCallerWithTheLostResponseAfterItsEffect() {
        val real = RecordingMailer()
        val port = Wrap.port(Mailer::class.java, real, LoseAt(1))
        assertFailsWith<LostResponse> { Blocking.run { port.sendLater("a") } }
        assertEquals(listOf("a"), real.sent)
        val typed = Wrap.port(Mailer::class.java, RecordingMailer(), LoseAt(1), lost = { ClientTimeout(it) })
        assertFailsWith<ClientTimeout> { Blocking.run { typed.sendLater("a") } }
    }

    @Test fun aCallThatStartsAfterTheKthDisarmsItAndAFailedRealCallLosesNothing() {
        val loser = LoseAt(1)
        loser.point("A.x"); loser.point("A.y") // the first did not return normally: the second call started
        loser.returned("A.y")
        assertNull(loser.lost)
        val failing = object : Mailer {
            override fun send(to: String): Int = throw IllegalStateException("real failure")
            override suspend fun sendLater(to: String): Int = throw IllegalStateException("real failure")
        }
        val l2 = LoseAt(1)
        val port = Wrap.port(Mailer::class.java, failing, l2)
        assertEquals("real failure", assertFailsWith<IllegalStateException> { port.send("a") }.message)
        assertNull(l2.lost)
    }

    @Test fun theLostResponseSaysItWasATimeoutAfterTheEffect() {
        assertTrue("took effect" in LostResponse("X.y").message!! && "timed out" in LostResponse("X.y").message!!)
    }
}
