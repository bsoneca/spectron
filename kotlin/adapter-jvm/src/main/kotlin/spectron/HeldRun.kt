package spectron

import java.util.concurrent.SynchronousQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * One command A, held at an outside call across several requests of the protocol (`start`, a `steps` for B, `resume` or `abort`): the same hand-over as [Scheduler],
 * with the caller's side split in time. A runs on a thread of its own and is parked before its k-th outside call; B runs on a second thread while A is parked; exactly one
 * thread runs at a time, and every hand-over is a SynchronousQueue. A command that makes no progress for [waitMs] is reported, never waited for for ever, and its threads are
 * unwound: a parked A is cancelled (it leaves its port with [Cancelled], so what it holds is released), then both threads are interrupted and joined.
 */
class HeldRun(private val waitMs: Long) {
    sealed interface Started {
        /** A is held before the outside call it was told to stop at: the call has not been made. */
        data class Parked(val label: String) : Started

        /** A ended with fewer outside calls than k: `calls` of them. */
        data class Finished(val result: Ran<Reply>, val calls: Int) : Started

        /** A made no progress for the wait, before its k-th call. `leaked`: a thread did not end when the run was unwound. */
        data class Hung(val leaked: Boolean) : Started
    }

    /** `result` null: the thread made no progress for the wait (the run is unwound and over). */
    sealed interface Ended {
        data class Finished(val result: Ran<Reply>) : Ended
        data class Hung(val leaked: Boolean) : Ended
    }

    private sealed interface Msg
    private data class Parked(val label: String) : Msg
    private data class Finished(val result: Ran<Reply>) : Msg

    private val toCaller = SynchronousQueue<Msg>()
    private val toA = SynchronousQueue<Boolean>()
    private val calls = AtomicInteger()
    private var thread: Thread? = null
    private var bThread: Thread? = null

    @Volatile private var parked = false

    /** A is held at a call (it has been told `parked` and not yet resumed or cancelled). */
    val isHeld: Boolean get() = parked

    fun start(k: Int, a: (Points) -> Reply): Started {
        require(k >= 1) { "k counts from 1" }
        val t = Thread({
            try {
                val value = a(Points { label ->
                    if (calls.incrementAndGet() == k) {
                        parked = true
                        toCaller.put(Parked(label))
                        val go = toA.take()
                        parked = false
                        if (!go) throw Cancelled()
                    }
                })
                toCaller.put(Finished(Ran.Ok(value)))
            } catch (e: InterruptedException) {
                // the run was given up
            } catch (e: Cancelled) {
                // likewise
            } catch (t: Throwable) {
                try { toCaller.put(Finished(Ran.Failed(t))) } catch (_: InterruptedException) { }
            }
        }, "spectron-A")
        t.isDaemon = true
        thread = t
        t.start()
        val first = toCaller.poll(waitMs, TimeUnit.MILLISECONDS)
        return when (first) {
            null -> Started.Hung(!unwind())
            is Parked -> Started.Parked(first.label)
            is Finished -> Started.Finished(first.result, calls.get())
        }
    }

    /** B, to its end, while A is held; null when B made no progress for the wait (the run is then unwound: see [lastLeaked]). */
    fun side(b: () -> Reply): Ran<Reply>? {
        val queue = SynchronousQueue<Ran<Reply>>()
        val t = Thread({
            try {
                val r = try { Ran.Ok(b()) } catch (e: InterruptedException) { return@Thread } catch (e: Throwable) { Ran.Failed(e) }
                queue.put(r)
            } catch (_: InterruptedException) { }
        }, "spectron-B")
        t.isDaemon = true
        bThread = t
        t.start()
        val r = queue.poll(waitMs, TimeUnit.MILLISECONDS)
        if (r == null) { lastLeaked = !unwind(); return null }
        bThread = null
        return r
    }

    /** Whether the last unwind left a thread running. */
    var lastLeaked = false
        private set

    /** A continues after B, to its end. */
    fun resume(): Ended {
        if (!toA.offer(true, waitMs, TimeUnit.MILLISECONDS)) return Ended.Hung(!unwind())
        return when (val second = toCaller.poll(waitMs, TimeUnit.MILLISECONDS)) {
            null -> Ended.Hung(!unwind())
            is Finished -> Ended.Finished(second.result)
            is Parked -> throw IllegalStateException("A parked twice")
        }
    }

    /** Ends a run: a held A leaves its port with [Cancelled], so the call it was stopped before is never made. True when no thread is left. */
    fun abort(): Boolean = unwind()

    private fun unwind(): Boolean {
        val a = thread
        val b = bThread
        // a held A is cancelled first: it unwinds at its port and lets go of what it holds, so that a B waiting for it can go on and end
        val held = parked
        if (held) toA.offer(false, waitMs, TimeUnit.MILLISECONDS)
        if (a != null && a.isAlive) {
            if (!held) a.interrupt()
            a.join(waitMs)
            if (a.isAlive) { a.interrupt(); a.join(waitMs) }
        }
        if (b != null && b.isAlive) { b.interrupt(); b.join(waitMs) }
        val left = listOfNotNull(a, b).any { it.isAlive }
        lastLeaked = left
        parked = false
        thread = null; bThread = null
        return !left
    }
}
