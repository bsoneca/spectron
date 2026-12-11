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
    private fun live() = Thread.getAllStackTraces().keys.filter { (it.name == "spectron-A" || it.name == "spectron-B") && it.isAlive }

    private fun a(log: MutableList<String>) = { p: Points -> log += "A0"; p.point("Port.one"); log += "A1"; p.point("Port.two"); log += "A2"; Reply.Applied as Reply }

    @Test fun aCommandIsHeldBeforeItsKthCallWhileAnotherRunsAndThenGoesOn() {
        val log = Collections.synchronizedList(mutableListOf<String>())
        val run = HeldRun(2000)
        assertEquals(HeldRun.Started.Parked("Port.two"), run.start(2) { p -> a(log)(p) })
        assertTrue(run.isHeld)
        assertEquals(listOf("A0", "A1"), log)
        assertEquals(Ran.Ok(Reply.Applied), run.side { log += "B"; Reply.Applied })
        assertEquals(listOf("A0", "A1", "B"), log)
        assertEquals(HeldRun.Ended.Finished(Ran.Ok(Reply.Applied)), run.resume())
        assertEquals(listOf("A0", "A1", "B", "A2"), log)
        assertEquals(emptyList(), live())
    }

    @Test fun aCommandWithFewerCallsEndsAndSaysHowManyItMade() {
        val log = Collections.synchronizedList(mutableListOf<String>())
        val r = HeldRun(2000).start(3) { p -> a(log)(p) }
        assertEquals(2, assertIs<HeldRun.Started.Finished>(r).calls)
        assertEquals(emptyList(), live())
    }

    @Test fun anAbortLeavesTheCallItWasHeldBeforeUnmade() {
        val log = Collections.synchronizedList(mutableListOf<String>())
        val run = HeldRun(2000)
        run.start(1) { p -> a(log)(p) }
        assertTrue(run.abort())
        assertEquals(listOf("A0"), log)
        assertEquals(false, run.isHeld)
        assertEquals(emptyList(), live())
    }

    @Test fun aCommandThatCatchesEveryExceptionStillLeavesItsPortWhenCancelled() {
        // an adapter that turns any exception into a reply must not keep the thread: the hand-over ends it with an Error
        val run = HeldRun(2000)
        run.start(1) { p -> try { p.point("Port.one"); Reply.Applied } catch (e: Exception) { Reply.Crashed("$e") } }
        assertTrue(run.abort())
        assertEquals(emptyList(), live())
    }

    @Test fun aSecondCommandBlockedOnALockTheHeldOneHoldsIsHungAndNothingIsLeft() {
        val lock = Any()
        val run = HeldRun(300)
        run.start(1) { p -> synchronized(lock) { p.point("Port.one"); Reply.Applied } }
        val b = run.side { synchronized(lock) { Reply.Applied } }
        assertNull(b)
        assertEquals(false, run.lastLeaked)
        assertEquals(emptyList(), live())
        assertEquals(false, run.isHeld)
    }

    @Test fun aCommandThatMakesNoProgressBeforeItsCallIsHungAndEnded() {
        val run = HeldRun(200)
        val r = run.start(1) { Thread.sleep(60_000); Reply.Applied }
        assertEquals(HeldRun.Started.Hung(false), r)
        assertEquals(emptyList(), live())
    }

    @Test fun aHeldCommandThatHangsAfterItIsResumedIsHungAndEnded() {
        val run = HeldRun(200)
        run.start(1) { p -> p.point("Port.one"); Thread.sleep(60_000); Reply.Applied }
        assertNotNull(run.side { Reply.Applied })
        assertEquals(HeldRun.Ended.Hung(false), run.resume())
        assertEquals(emptyList(), live())
    }
}
