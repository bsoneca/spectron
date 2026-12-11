package spectron

import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

class SchedulerTest {
    private fun liveSchedulerThreads() = Thread.getAllStackTraces().keys.count { it.name == "spectron-A" && it.isAlive }

    private fun run(k: Int, log: MutableList<String>): Interleaving<String, String> =
        Scheduler().interleave(k, { p -> log += "A0"; p.point("Port.one"); log += "A1"; p.point("Port.two"); log += "A2"; "a" }, { log += "B"; "b" })

    @Test fun parksAtTheFirstPoint() {
        val log = Collections.synchronizedList(mutableListOf<String>())
        val r = run(1, log)
        assertEquals(listOf("A0", "B", "A1", "A2"), log)
        assertEquals("Port.one", r.parkedAt)
        assertEquals(Ran.Ok("a"), r.a); assertEquals(Ran.Ok("b"), r.b)
    }

    @Test fun parksAtTheSecondPoint() {
        val log = Collections.synchronizedList(mutableListOf<String>())
        assertEquals("Port.two", run(2, log).parkedAt)
        assertEquals(listOf("A0", "A1", "B", "A2"), log)
    }

    @Test fun aCommandWithFewerPointsRunsFirstAndIsNotParked() {
        val log = Collections.synchronizedList(mutableListOf<String>())
        assertNull(run(3, log).parkedAt)
        assertEquals(listOf("A0", "A1", "A2", "B"), log)
    }

    @Test fun exceptionsAreResultsNotCrashes() {
        val r = Scheduler().interleave<String, String>(1, { p -> p.point("Port.one"); error("A failed") }, { throw IllegalArgumentException("B failed") })
        assertEquals("A failed", assertIs<Ran.Failed>(r.a).error.message)
        assertEquals("B failed", assertIs<Ran.Failed>(r.b).error.message)
    }

    @Test fun exactlyOneThreadRunsAtATime() {
        val active = AtomicInteger()
        val overlaps = AtomicInteger()
        fun enter() { if (active.incrementAndGet() != 1) overlaps.incrementAndGet() }
        fun leave() { active.decrementAndGet() }
        repeat(200) {
            Scheduler().interleave<Unit, Unit>(1, { p -> enter(); leave(); p.point("Port.one"); enter(); leave() }, { enter(); leave() })
        }
        assertEquals(0, overlaps.get())
        assertEquals(0, liveSchedulerThreads())
    }

    @Test fun theSameRunGivesTheSameOrderEveryTime() {
        val orders = (1..100).map { val log = Collections.synchronizedList(mutableListOf<String>()); run(2, log); log.toList() }.toSet()
        assertEquals(1, orders.size)
        assertEquals(0, liveSchedulerThreads())
    }

    @Test fun aCommandThatStopsAfterTheResumeIsAHang() {
        val never = CountDownLatch(1)
        val e = assertFailsWith<SchedulerHang> { Scheduler(150).interleave<Unit, Unit>(1, { p -> p.point("Port.one"); never.await() }, { }) }
        assertTrue("after it was resumed" in e.message!!, e.message)
        assertEquals(0, liveSchedulerThreads())
    }

    @Test fun aCommandThatStopsBeforeItsPointIsAHang() {
        val never = CountDownLatch(1)
        val e = assertFailsWith<SchedulerHang> { Scheduler(150).interleave<Unit, Unit>(1, { never.await() }, { }) }
        assertTrue("before its call number 1" in e.message!!, e.message)
        assertEquals(0, liveSchedulerThreads())
    }

    @Test fun aSecondCommandThatBlocksIsAHangToo() {
        val never = CountDownLatch(1)
        val e = assertFailsWith<SchedulerHang> { Scheduler(150).interleave<Unit, Unit>(1, { p -> p.point("Port.one") }, { never.await() }) }
        assertTrue("B made no progress" in e.message!!, e.message)
        assertEquals(0, liveSchedulerThreads())
        assertEquals(0, Thread.getAllStackTraces().keys.count { it.name == "spectron-B" && it.isAlive })
    }

    @Test fun betweenRunsAfterBAndBeforeAResumes() {
        val log = Collections.synchronizedList(mutableListOf<String>())
        val r = Scheduler().interleave(1, { p -> log += "A0"; p.point("Port.one"); log += "A1"; "a" }, { log += "B"; "b" }, { log += "between" })
        assertEquals(listOf("A0", "B", "between", "A1"), log)
        assertEquals("Port.one", r.parkedAt)
    }

    @Test fun betweenIsNotCalledWhenAWasNeverParked() {
        val log = Collections.synchronizedList(mutableListOf<String>())
        val r = Scheduler().interleave(3, { p -> log += "A0"; p.point("Port.one"); "a" }, { log += "B"; "b" }, { log += "between" })
        assertNull(r.parkedAt)
        assertEquals(listOf("A0", "B"), log)
    }

    @Test fun aSecondCommandThatWaitsForTheHeldOneIsBlockedAResumesFirstAndBEndsAfterIt() {
        val log = Collections.synchronizedList(mutableListOf<String>())
        val lock = java.util.concurrent.locks.ReentrantLock()
        val r = Scheduler(300).interleave(1,
            { p -> lock.lockInterruptibly(); try { log += "A0"; p.point("Port.one"); log += "A1"; "a" } finally { lock.unlock() } },
            { lock.lockInterruptibly(); try { log += "B"; "b" } finally { lock.unlock() } }, { log += "between" })
        assertEquals(true, r.blocked)
        assertEquals(listOf("A0", "A1", "B"), log)
        assertEquals(0, liveSchedulerThreads())
    }

    @Test fun aCommandThatSwallowsTheCancellationAndGoesOnIsKeptRunningNotACleanRun() {
        val e = assertFailsWith<KeptRunning> { Scheduler(200).interleave<Unit, Unit>(1, { p -> try { p.point("Port.one") } catch (t: Throwable) { }; p.point("Port.two") }, { }, { throw IllegalStateException("the hook failed") }) }
        assertTrue(e.message!!.contains("went on running"))
    }
}
