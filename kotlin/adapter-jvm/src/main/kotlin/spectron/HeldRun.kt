package spectron

import spectron.kernel.World
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * One command A, held at an outside call across several requests of the protocol (`start`, a `steps` for B, `resume` or `abort`): the same hand-over as [Scheduler],
 * with the caller's side split in time. A runs on a thread of its own and is parked before its k-th outside call; B runs on a second thread while A is parked; exactly one
 * thread runs at a time, and every hand-over is a SynchronousQueue. A command that makes no progress for [waitMs] is reported, never waited for for ever. B that makes no progress
 * while A is held is `blocked` (it waits for what A holds), not hung: A is resumed first, and B ends after it. Only when nothing goes on then is the run hung, and its threads are
 * unwound: a parked A is cancelled (it leaves its port with [Cancelled], so what it holds is released), then both threads are interrupted and joined.
 */
class HeldRun(private val waitMs: Long, private val observe: () -> World, private val site: (() -> Site?)? = null) {
    sealed interface Started {
        /** A is held before the outside call it was told to stop at: the call has not been made. `world` is what the code holds there, observed on A's own thread. */
        data class Parked(val label: String, val world: World) : Started

        /** A ended with fewer outside calls than k: `calls` of them. */
        data class Finished(val result: Ran<Reply>, val calls: Int) : Started

        /** A made no progress for the wait, before its k-th call. */
        data class Hung(val leaked: Boolean) : Started
    }

    sealed interface Side {
        data class Done(val result: Ran<Reply>) : Side
        /** B made no progress for the wait while A was held. */
        data object Blocked : Side
    }

    sealed interface Ended {
        /** A ended; `b` is B's result when B was blocked (it ended after A); `calls` are the calls A made from the one it was held before, each with the world just before it. */
        data class Finished(val result: Ran<Reply>, val b: Ran<Reply>?, val calls: List<Triple<String, World, Site?>>) : Ended
        data class Hung(val who: String, val leaked: Boolean) : Ended
    }

    private sealed interface Msg
    private data class Parked(val label: String, val world: World) : Msg
    private data class Finished(val result: Ran<Reply>) : Msg

    private val toCaller = SynchronousQueue<Msg>()
    private val toA = SynchronousQueue<Boolean>()
    private val calls = AtomicInteger()
    private val after = java.util.Collections.synchronizedList(ArrayList<Triple<String, World, Site?>>())
    private val bQueue = SynchronousQueue<Ran<Reply>>()
    private var thread: Thread? = null
    private var bThread: Thread? = null
    private var blocked = false
    private val cancelled = AtomicBoolean()
    private val kept = AtomicBoolean()

    @Volatile private var parked = false

    /** A is held at a call (it has been told `parked` and not yet resumed or cancelled). */
    val isHeld: Boolean get() = parked

    fun start(k: Int, a: (Points) -> Reply): Started {
        require(k >= 1) { "k counts from 1" }
        val t = Thread({
            try {
                val value = a(Points { label ->
                    if (cancelled.get()) { kept.set(true); throw Cancelled() }
                    val n = calls.incrementAndGet()
                    if (n == k) {
                        val w = observe()
                        parked = true
                        toCaller.put(Parked(label, w))
                        val go = toA.take()
                        parked = false
                        if (!go) throw Cancelled()
                        after += Triple(label, observe(), site?.invoke())
                    } else if (n > k) after += Triple(label, observe(), site?.invoke())
                })
                if (cancelled.get()) kept.set(true)
                toCaller.put(Finished(Ran.Ok(value)))
            } catch (e: InterruptedException) {
                // the run was given up
            } catch (e: Cancelled) {
                // likewise
            } catch (t: Throwable) {
                if (cancelled.get()) kept.set(true)
                try { toCaller.put(Finished(Ran.Failed(t))) } catch (_: InterruptedException) { }
            }
        }, "spectron-A")
        t.isDaemon = true
        thread = t
        t.start()
        return when (val first = toCaller.poll(waitMs, TimeUnit.MILLISECONDS)) {
            null -> Started.Hung(!unwind())
            is Parked -> Started.Parked(first.label, first.world)
            is Finished -> Started.Finished(first.result, calls.get())
        }
    }

    /** B, to its end, while A is held; `Blocked` when B made no progress for the wait (it is left running: A is resumed next, and B ends after it). */
    fun side(b: () -> Reply): Side {
        val t = Thread({
            try {
                val r = try { Ran.Ok(b()) } catch (e: InterruptedException) { return@Thread } catch (e: Throwable) { Ran.Failed(e) }
                bQueue.put(r)
            } catch (_: InterruptedException) { }
        }, "spectron-B")
        t.isDaemon = true
        bThread = t
        t.start()
        val r = bQueue.poll(waitMs, TimeUnit.MILLISECONDS)
        if (r == null) { blocked = true; return Side.Blocked }
        bThread = null
        return Side.Done(r)
    }

    /** Whether the last unwind left a thread running, or a command that went on after it was cancelled. */
    var lastLeaked = false
        private set

    /** A continues after B, to its end; when B was blocked, B ends after A. */
    fun resume(): Ended {
        if (!toA.offer(true, waitMs, TimeUnit.MILLISECONDS)) return Ended.Hung("A", !unwind())
        val second = toCaller.poll(waitMs, TimeUnit.MILLISECONDS) ?: return Ended.Hung("A", !unwind())
        check(second is Finished) { "A parked twice" }
        var b: Ran<Reply>? = null
        if (blocked) {
            b = bQueue.poll(waitMs, TimeUnit.MILLISECONDS) ?: return Ended.Hung("B", !unwind())
            bThread = null
        }
        return Ended.Finished(second.result, b, synchronized(after) { ArrayList(after) })
    }

    /** Ends a run: a held A leaves its port with [Cancelled], so the call it was stopped before is never made. True when no thread is left and no command went on. */
    fun abort(): Boolean = unwind()

    private fun unwind(): Boolean {
        val a = thread
        val b = bThread
        // a held A is cancelled first: it unwinds at its port and lets go of what it holds, so that a B waiting for it can go on and end
        val held = parked
        // one deadline for the whole unwind (the hand-over, A's own end, the interrupts of both threads): an abort or a hung reply takes at most unwindMs(waitMs) on top of the waits that
        // came before it, which is what the tool's bound on --hang-ms assumes; threads that already ended cost nothing
        val end = System.nanoTime() + unwindMs(waitMs) * 1_000_000
        if (held) { cancelled.set(true); toA.offer(false, msUntil(end), TimeUnit.MILLISECONDS) }
        // a cancelled A ends on its own: the call it was held at may be on another thread (a suspend port that resumed on the storage's thread), and an interrupt sent
        // while A waits for that thread would reach the command as an ordinary failure, which it may turn into a reply; it is interrupted only if it does not end by halfway
        if (held && a != null) a.join(msUntil(midway(end)))
        endThreads(listOfNotNull(a, b), end)
        val left = listOfNotNull(a, b).any { it.isAlive } || kept.get()
        lastLeaked = left
        parked = false
        thread = null; bThread = null
        return !left
    }
}
