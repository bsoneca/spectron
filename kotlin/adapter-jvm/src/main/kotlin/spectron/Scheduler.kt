package spectron

import java.util.concurrent.SynchronousQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

sealed interface Ran<out T> {
    data class Ok<T>(val value: T) : Ran<T>
    data class Failed(val error: Throwable) : Ran<Nothing>
}

/** A command made no progress for the wait (or ignored the interrupt that ends it): a failure, never a pass. */
class SchedulerHang(message: String) : RuntimeException(message)

/** Thrown inside a parked command to unwind it when the run is abandoned. An Error, so a use case's `catch (e: Exception)` cannot swallow it. */
class Cancelled : Error("cancelled by the scheduler", null, false, false)

/** A command went on running after it was cancelled (it swallowed the Error that unwinds it, or its thread did not end): the world may be written after the run was given up, so nothing more is run on it. */
class KeptRunning(message: String) : RuntimeException(message)

/**
 * `parkedAt` is the label of the call A was parked before, null when A ended before its k-th call. `blocked`: B made no progress while A was held (it waits for what A holds), so A was
 * resumed first and B ended after it: the pair ran in the order A;B, and `between` did not run.
 */
class Interleaving<A, B>(val a: Ran<A>, val b: Ran<B>, val parkedAt: String?, val blocked: Boolean = false)

/**
 * Runs command A on a thread of its own and parks it before its k-th outside call, runs B to completion on the
 * caller's side, then resumes A. Exactly one thread runs at a time: every hand-over is a SynchronousQueue.
 */
class Scheduler(private val waitMs: Long = 2000) {
    private sealed interface Msg
    private data class Parked(val label: String) : Msg
    private data class Finished(val result: Ran<Any?>) : Msg

    @Suppress("UNCHECKED_CAST")
    /** `between` runs on the caller after B has finished and before A resumes, and only when A was parked. */
    fun <A, B> interleave(k: Int, a: (Points) -> A, b: () -> B, between: () -> Unit = {}): Interleaving<A, B> {
        require(k >= 1) { "k counts from 1" }
        val toCaller = SynchronousQueue<Msg>()
        val toA = SynchronousQueue<Boolean>()
        val bThreads = ArrayList<Thread>()
        val parked = java.util.concurrent.atomic.AtomicBoolean()
        val cancelled = java.util.concurrent.atomic.AtomicBoolean()
        val kept = java.util.concurrent.atomic.AtomicBoolean()
        val thread = Thread({
            val calls = AtomicInteger() // a point may now come from the thread that resumes a coroutine
            try {
                val value = a(Points { label ->
                    if (cancelled.get()) { kept.set(true); throw Cancelled() }
                    if (calls.incrementAndGet() == k) {
                        parked.set(true)
                        toCaller.put(Parked(label))
                        val go = toA.take()
                        parked.set(false)
                        if (!go) throw Cancelled()
                    }
                })
                if (cancelled.get()) kept.set(true)
                toCaller.put(Finished(Ran.Ok(value)))
            } catch (e: InterruptedException) {
                // the caller gave up on this run
            } catch (e: Cancelled) {
                // likewise
            } catch (t: Throwable) {
                if (cancelled.get()) kept.set(true)
                try { toCaller.put(Finished(Ran.Failed(t))) } catch (_: InterruptedException) { }
            }
        }, "spectron-A")
        thread.isDaemon = true
        thread.start()
        try {
            val first = toCaller.poll(waitMs, TimeUnit.MILLISECONDS)
                ?: throw SchedulerHang("A made no progress for $waitMs ms before its call number $k")
            val bQueue = SynchronousQueue<Ran<B>>()
            val bThread = Thread({
                try {
                    val r = try { Ran.Ok(b()) } catch (e: InterruptedException) { return@Thread } catch (t: Throwable) { Ran.Failed(t) }
                    bQueue.put(r)
                } catch (_: InterruptedException) { }
            }, "spectron-B")
            bThread.isDaemon = true
            bThreads += bThread
            val noB = SchedulerHang("B made no progress for $waitMs ms")
            return when (first) {
                is Finished -> { bThread.start(); Interleaving(first.result as Ran<A>, bQueue.poll(waitMs, TimeUnit.MILLISECONDS) ?: throw noB, null) }
                is Parked -> {
                    bThread.start()
                    var bResult = bQueue.poll(waitMs, TimeUnit.MILLISECONDS)
                    // B waits for what A holds: not a hang. A is resumed, ends, and B goes on after it (the order A;B). Only when nothing goes on then is it a cycle.
                    val blocked = bResult == null
                    if (!blocked) between()
                    if (!toA.offer(true, waitMs, TimeUnit.MILLISECONDS)) throw SchedulerHang("A, parked before ${first.label}, did not take the resume")
                    val second = toCaller.poll(waitMs, TimeUnit.MILLISECONDS)
                        ?: throw SchedulerHang("A made no progress for $waitMs ms after it was resumed before ${first.label}")
                    check(second is Finished) { "A parked twice" }
                    if (blocked) bResult = bQueue.poll(waitMs, TimeUnit.MILLISECONDS) ?: throw noB
                    Interleaving(second.result as Ran<A>, bResult!!, first.label, blocked)
                }
            }
        } finally {
            // a parked A is cancelled first: it leaves its port with Cancelled and lets go of what it holds, so that a B waiting for it can go on and end;
            // then the threads are interrupted, A before B, and joined
            // one deadline for the whole unwind: the hand-over, A's own end and the interrupts together take at most unwindMs(waitMs) (see HeldRun.unwind); threads that already ended cost nothing
            val end = System.nanoTime() + unwindMs(waitMs) * 1_000_000
            if (parked.get()) { cancelled.set(true); toA.offer(false, msUntil(end), TimeUnit.MILLISECONDS); thread.join(msUntil(midway(end))) } // a cancelled A ends on its own before any interrupt
            endThreads(listOf(thread) + bThreads, end)
            if ((bThreads + thread).any { it.isAlive } || kept.get()) throw KeptRunning("a command went on running after the run was given up")
        }
    }
}

/**
 * Ends the threads of a run that was given up, by the deadline `end` (System.nanoTime): each is interrupted again and again until it ends or the deadline has passed, because one that
 * catches the interrupt (a use case that turns every exception into a reply) goes on to the next blocking call with its flag cleared. The threads share the deadline: the whole
 * unwind takes at most the time it was given, however many threads there are.
 */
internal fun endThreads(ts: List<Thread>, end: Long) {
    while (ts.any { it.isAlive } && System.nanoTime() < end) for (t in ts) if (t.isAlive) { t.interrupt(); t.join(10) }
}

/** The least unwind time: see [unwindMs]. */
internal const val UNWIND_MIN_MS = 1000L

/**
 * The time an adapter gives a cancelled or finishing command to end before it calls it kept-running: max(hang wait, [UNWIND_MIN_MS]). The hang wait measures how long a command may make
 * no progress; it is the wrong bound for a thread that is ending, which under load can need more than a short wait (a 40 ms one). It is one deadline for a whole unwind, and costs nothing
 * when the threads have ended, because join and isAlive return at once.
 */
internal fun unwindMs(waitMs: Long): Long = maxOf(waitMs, UNWIND_MIN_MS)

/** The milliseconds left until the deadline `end` (System.nanoTime), at least 1: `join(0)` and `offer(0)` would mean for ever and not at all. */
internal fun msUntil(end: Long): Long = maxOf(1L, (end - System.nanoTime()) / 1_000_000)

/** The instant halfway from now to the deadline `end`: a cancelled A gets that long to end on its own, and the interrupts the rest. */
internal fun midway(end: Long): Long { val now = System.nanoTime(); return now + maxOf(0L, end - now) / 2 }
