package spectron

import java.util.Collections
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** A command held at an outside call across several requests: the hand-over of [Scheduler], with the caller's side split in time. */
class HeldRunTest {
    private val NOW = { spectron.kernel.World(0) }

    private fun live() = Thread.getAllStackTraces().keys.filter { (it.name == "spectron-A" || it.name == "spectron-B") && it.isAlive }

    private fun a(log: MutableList<String>) = { p: Points -> log += "A0"; p.point("Port.one"); log += "A1"; p.point("Port.two"); log += "A2"; Reply.Applied as Reply }

    @Test fun aCommandIsHeldBeforeItsKthCallWhileAnotherRunsAndThenGoesOn() {
        val log = Collections.synchronizedList(mutableListOf<String>())
        val run = HeldRun(2000, NOW)
        assertEquals(HeldRun.Started.Parked("Port.two", spectron.kernel.World(0)), run.start(2) { p -> a(log)(p) })
        assertTrue(run.isHeld)
        assertEquals(listOf("A0", "A1"), log)
        assertEquals(HeldRun.Side.Done(Ran.Ok(Reply.Applied)), run.side { log += "B"; Reply.Applied })
        assertEquals(listOf("A0", "A1", "B"), log)
        val ended = assertIs<HeldRun.Ended.Finished>(run.resume())
        assertEquals(Ran.Ok(Reply.Applied), ended.result)
        assertNull(ended.b)
        assertEquals(listOf("Port.two"), ended.calls.map { it.first })
        assertEquals(listOf("A0", "A1", "B", "A2"), log)
        assertEquals(emptyList(), live())
    }

    @Test fun aCommandWithFewerCallsEndsAndSaysHowManyItMade() {
        val log = Collections.synchronizedList(mutableListOf<String>())
        val r = HeldRun(2000, NOW).start(3) { p -> a(log)(p) }
        assertEquals(2, assertIs<HeldRun.Started.Finished>(r).calls)
        assertEquals(emptyList(), live())
    }

    @Test fun anAbortLeavesTheCallItWasHeldBeforeUnmade() {
        val log = Collections.synchronizedList(mutableListOf<String>())
        val run = HeldRun(2000, NOW)
        run.start(1) { p -> a(log)(p) }
        assertTrue(run.abort())
        assertEquals(listOf("A0"), log)
        assertEquals(false, run.isHeld)
        assertEquals(emptyList(), live())
    }

    @Test fun aCommandThatCatchesEveryExceptionStillLeavesItsPortWhenCancelled() {
        // an adapter that turns any exception into a reply must not keep the thread: the hand-over ends it with an Error
        val run = HeldRun(2000, NOW)
        run.start(1) { p -> try { p.point("Port.one"); Reply.Applied } catch (e: Exception) { Reply.Crashed("$e") } }
        assertTrue(run.abort())
        assertEquals(emptyList(), live())
    }

    @Test fun aSecondCommandBlockedOnALockTheHeldOneHoldsIsBlockedAndEndsAfterTheHeldOne() {
        val lock = java.util.concurrent.locks.ReentrantLock()
        val log = Collections.synchronizedList(mutableListOf<String>())
        val run = HeldRun(300, NOW)
        run.start(1) { p -> lock.lockInterruptibly(); try { p.point("Port.one"); log += "A"; Reply.Applied } finally { lock.unlock() } }
        assertEquals(HeldRun.Side.Blocked, run.side { lock.lockInterruptibly(); try { log += "B"; Reply.Applied } finally { lock.unlock() } })
        assertTrue(run.isHeld)
        val ended = assertIs<HeldRun.Ended.Finished>(run.resume())
        assertEquals(Ran.Ok(Reply.Applied), ended.result)
        assertEquals(Ran.Ok(Reply.Applied), ended.b)
        assertEquals(listOf("A", "B"), log)
        assertEquals(emptyList(), live())
    }

    @Test fun twoCommandsThatWaitForEachOtherAreHungAfterAIsResumedAndNothingIsLeft() {
        val x = java.util.concurrent.locks.ReentrantLock(); val y = java.util.concurrent.locks.ReentrantLock()
        val run = HeldRun(300, NOW)
        run.start(1) { p -> x.lockInterruptibly(); try { p.point("Port.one"); y.lockInterruptibly(); y.unlock(); Reply.Applied } finally { x.unlock() } }
        assertEquals(HeldRun.Side.Blocked, run.side { y.lockInterruptibly(); try { x.lockInterruptibly(); x.unlock(); Reply.Applied } finally { y.unlock() } })
        assertEquals(HeldRun.Ended.Hung("A", false), run.resume())
        assertEquals(emptyList(), live())
    }

    @Test fun aCommandThatSwallowsTheCancellationIsReportedAsKeptRunning() {
        val run = HeldRun(300, NOW)
        run.start(1) { p -> try { p.point("Port.one") } catch (e: Throwable) { /* swallowed */ }; p.point("Port.two"); Reply.Applied }
        assertEquals(false, run.abort())
        assertTrue(run.lastLeaked)
    }

    @Test fun aCommandThatMakesNoProgressBeforeItsCallIsHungAndEnded() {
        val run = HeldRun(200, NOW)
        val r = run.start(1) { Thread.sleep(60_000); Reply.Applied }
        assertEquals(HeldRun.Started.Hung(false), r)
        assertEquals(emptyList(), live())
    }

    @Test fun aHeldCommandThatHangsAfterItIsResumedIsHungAndEnded() {
        val run = HeldRun(200, NOW)
        run.start(1) { p -> p.point("Port.one"); Thread.sleep(60_000); Reply.Applied }
        assertNotNull(run.side { Reply.Applied })
        assertEquals(HeldRun.Ended.Hung("A", false), run.resume())
        assertEquals(emptyList(), live())
    }
}
