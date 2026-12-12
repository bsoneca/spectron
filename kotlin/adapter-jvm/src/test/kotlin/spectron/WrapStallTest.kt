package spectron

import java.util.concurrent.Callable
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class WrapStallTest {
    @Test fun aCodeWithNoDeadlineIsUnwoundAfterTheBoundAndTheRealPortIsNeverCalled() {
        val real = RecordingMailer()
        val stall = StallAt(1, 100)
        val port = Wrap.port(Mailer::class.java, real, stall)
        val t0 = System.nanoTime()
        assertFailsWith<Cancelled> { port.send("a") }
        assertTrue((System.nanoTime() - t0) / 1_000_000 >= 90)
        stall.end()
        assertEquals(StallAt.Ended.HUNG, stall.ended)
        assertEquals("Mailer.send", stall.stalled)
        assertFalse(stall.leaked)
        assertEquals(emptyList(), real.sent)
    }

    @Test fun aDeadlineThatCancelsTheCallInterruptsItsThreadAndIsCancelled() {
        val real = RecordingMailer()
        val stall = StallAt(1, 2000)
        val port = Wrap.port(Mailer::class.java, real, stall)
        val pool = Executors.newCachedThreadPool { r -> Thread(r, "test-send").also { it.isDaemon = true } }
        val seen = java.util.concurrent.atomic.AtomicReference<Throwable?>()
        val interrupted = java.util.concurrent.atomic.AtomicBoolean()
        val f = pool.submit(Callable { try { port.send("a") } catch (e: Throwable) { seen.set(e); interrupted.set(Thread.currentThread().isInterrupted); throw e } })
        assertFailsWith<TimeoutException> { f.get(20, TimeUnit.MILLISECONDS) }
        f.cancel(true)
        stall.end()
        assertEquals(StallAt.Ended.CANCELLED, stall.ended)
        assertFalse(stall.leaked)
        assertTrue(seen.get() is StallCancelled, seen.toString())
        assertTrue(interrupted.get())
        assertEquals(emptyList(), real.sent)
    }

    @Test fun aCodeThatStopsWaitingWithoutCancellingIsAbandonedAndTheCallIsEndedAfterTheCommand() {
        val real = RecordingMailer()
        val stall = StallAt(1, 2000)
        val port = Wrap.port(Mailer::class.java, real, stall)
        val pool = Executors.newCachedThreadPool { r -> Thread(r, "test-send").also { it.isDaemon = true } }
        val f = pool.submit(Callable { port.send("a") })
        assertFailsWith<TimeoutException> { f.get(20, TimeUnit.MILLISECONDS) }
        stall.end() // the command has returned
        assertEquals(StallAt.Ended.ABANDONED, stall.ended)
        assertFalse(stall.leaked)
        val e = assertFailsWith<ExecutionException> { f.get(1, TimeUnit.SECONDS) }
        assertTrue(e.cause is StallEnded, e.toString())
        assertEquals(emptyList(), real.sent)
    }

    @Test fun aSuspendCallCannotBeStalledAndSaysSoWithAnError() {
        val stall = StallAt(1, 100)
        val port = Wrap.port(Mailer::class.java, RecordingMailer(), stall)
        assertFailsWith<StallRefused> { Blocking.run { port.sendLater("a") } }
        assertTrue(stall.refused)
        assertNotNull(stall.stalled)
        stall.end()
    }

    @Test fun onlyTheKthCallStallsAndTheFirstKAreSeen() {
        val seen = mutableListOf<String>()
        val real = RecordingMailer()
        val stall = StallAt(2, 50) { seen += it }
        val port = Wrap.port(Mailer::class.java, real, stall)
        port.send("a")
        assertFailsWith<Cancelled> { port.send("b") }
        assertEquals(listOf("Mailer.send", "Mailer.send"), seen)
        assertEquals(listOf("a"), real.sent)
    }
}
