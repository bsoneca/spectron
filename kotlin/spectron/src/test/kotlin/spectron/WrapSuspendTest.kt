package spectron

import java.util.Collections
import kotlin.coroutines.intrinsics.COROUTINE_SUSPENDED
import kotlin.coroutines.intrinsics.suspendCoroutineUninterceptedOrReturn
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

interface SuspendCalc {
    suspend fun add(a: Int, b: Int): Int
    suspend fun boom(): Int
}

/** Answers at once on the caller's thread. */
class DirectCalc : SuspendCalc {
    val calls = mutableListOf<String>()
    override suspend fun add(a: Int, b: Int): Int { calls += "add"; return a + b }
    override suspend fun boom(): Int { calls += "boom"; throw IllegalStateException("real failure") }
}

/** Really suspends: the answer comes from a thread of its own, which resumes the caller. */
class HopCalc : SuspendCalc {
    val calls = Collections.synchronizedList(mutableListOf<String>())
    private suspend fun <T> hop(block: () -> T): T = suspendCoroutineUninterceptedOrReturn { c ->
        Thread({ c.resumeWith(runCatching(block)) }, "hop-calc").also { it.isDaemon = true }.start()
        COROUTINE_SUSPENDED
    }
    override suspend fun add(a: Int, b: Int): Int = hop { calls += "add"; a + b }
    override suspend fun boom(): Int = hop { calls += "boom"; throw IllegalStateException("real failure") }
}

interface TwiceCalc { suspend fun f(): Int }

class WrapSuspendTest {
    @Test fun aSuspendCallThatNeverResumesThrowsSchedulerHangAfterTheTimeout() {
        val t0 = System.nanoTime()
        val e = assertFailsWith<SchedulerHang> { Blocking.run(100) { kotlin.coroutines.suspendCoroutine<Unit> { } } }
        assertTrue("did not resume" in e.message!!, e.message)
        assertTrue((System.nanoTime() - t0) / 1_000_000 < 5_000)
    }

    @Test fun aContinuationResumedTwiceIsRefusedTheSecondTime() {
        val caught = Collections.synchronizedList(mutableListOf<Throwable>())
        val finished = java.util.concurrent.CountDownLatch(1)
        val real = object : TwiceCalc {
            override suspend fun f(): Int = suspendCoroutineUninterceptedOrReturn { c ->
                Thread({
                    c.resumeWith(Result.success(1))
                    try { c.resumeWith(Result.success(2)) } catch (e: IllegalStateException) { caught += e }
                    finished.countDown()
                }, "twice").also { it.isDaemon = true }.start()
                COROUTINE_SUSPENDED
            }
        }
        val port = Wrap.port(TwiceCalc::class.java, real, Points.NONE, Done { _, _, _ -> })
        assertEquals(1, Blocking.run { port.f() })
        assertTrue(finished.await(5, java.util.concurrent.TimeUnit.SECONDS))
        assertEquals(1, caught.size)
        assertTrue("resumed twice" in caught.single().message!!, caught.toString())
    }

    @Test fun thePointFiresBeforeTheCallAndTheResultPassesThrough() {
        for (real in listOf<Pair<SuspendCalc, () -> List<String>>>(DirectCalc().let { it to { it.calls } }, HopCalc().let { it to { it.calls.toList() } })) {
            val seen = mutableListOf<String>()
            val port = Wrap.port(SuspendCalc::class.java, real.first, Points { seen += it; assertEquals(emptyList<String>(), real.second()) })
            assertEquals(5, Blocking.run { port.add(2, 3) })
            assertEquals(listOf("SuspendCalc.add"), seen)
            assertEquals(listOf("add"), real.second())
        }
    }

    @Test fun theUseCaseSeesTheRealException() {
        for (real in listOf<SuspendCalc>(DirectCalc(), HopCalc())) {
            val port = Wrap.port(SuspendCalc::class.java, real, Points.NONE)
            assertEquals("real failure", assertFailsWith<IllegalStateException> { Blocking.run { port.boom() } }.message)
        }
    }

    @Test fun doneFiresWhenTheRealSuspensionResumesOnTheThreadThatResumesIt() {
        val seen = Collections.synchronizedList(mutableListOf<Triple<String, Any?, String>>())
        val done = Done { label, result, failure -> seen += Triple(label, result ?: failure?.message, Thread.currentThread().name) }
        val hopping = Wrap.port(SuspendCalc::class.java, HopCalc(), Points.NONE, done)
        assertEquals(7, Blocking.run { hopping.add(3, 4) })
        assertFailsWith<IllegalStateException> { Blocking.run { hopping.boom() } }
        assertEquals(listOf(Triple("SuspendCalc.add", 7, "hop-calc"), Triple("SuspendCalc.boom", "real failure", "hop-calc")), seen.toList())
        // a call that returned at once reports at once, on the caller's thread
        seen.clear()
        val direct = Wrap.port(SuspendCalc::class.java, DirectCalc(), Points.NONE, done)
        val me = Thread.currentThread().name
        assertEquals(2, Blocking.run { direct.add(1, 1) })
        assertEquals(listOf(Triple("SuspendCalc.add", 2, me)), seen.toList())
    }

    private fun run(k: Int, log: MutableList<String>): Interleaving<Int, String> = Scheduler().interleave(
        k,
        { p ->
            val port = Wrap.port(SuspendCalc::class.java, HopCalc(), p)
            Blocking.run { log += "A0"; port.add(1, 1); log += "A1"; port.add(2, 2); log += "A2"; 4 }
        },
        { log += "B"; "b" },
    )

    @Test fun theSchedulerParksAtASuspendCallWithTheSameLogOrderAsAPlainOne() {
        val l1 = Collections.synchronizedList(mutableListOf<String>())
        assertEquals("SuspendCalc.add", run(1, l1).parkedAt)
        assertEquals(listOf("A0", "B", "A1", "A2"), l1) // SchedulerTest.parksAtTheFirstPoint
        val l2 = Collections.synchronizedList(mutableListOf<String>())
        assertEquals("SuspendCalc.add", run(2, l2).parkedAt)
        assertEquals(listOf("A0", "A1", "B", "A2"), l2) // the second point comes from the thread that resumed the coroutine
        val l3 = Collections.synchronizedList(mutableListOf<String>())
        assertNull(run(3, l3).parkedAt)
        assertEquals(listOf("A0", "A1", "A2", "B"), l3)
    }

    @Test fun theSameSuspendRunGivesTheSameOrderEveryTime() {
        val orders = (1..50).map { val log = Collections.synchronizedList(mutableListOf<String>()); run(2, log); log.toList() }.toSet()
        assertEquals(1, orders.size)
        assertTrue(Thread.getAllStackTraces().keys.none { it.name == "spectron-A" && it.isAlive })
    }
}
