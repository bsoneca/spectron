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

/** `parkedAt` is the label of the call A was parked before, null when A ended before its k-th call. */
class Interleaving<A, B>(val a: Ran<A>, val b: Ran<B>, val parkedAt: String?)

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
        val thread = Thread({
            val calls = AtomicInteger() // a point may now come from the thread that resumes a coroutine
            try {
                val value = a(Points { label ->
                    if (calls.incrementAndGet() == k) {
                        parked.set(true)
                        toCaller.put(Parked(label))
                        val go = toA.take()
                        parked.set(false)
                        if (!go) throw Cancelled()
                    }
                })
                toCaller.put(Finished(Ran.Ok(value)))
            } catch (e: InterruptedException) {
                // the caller gave up on this run
            } catch (e: Cancelled) {
                // likewise
            } catch (t: Throwable) {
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
            val runB = {
                bThread.start()
                bQueue.poll(waitMs, TimeUnit.MILLISECONDS) ?: throw SchedulerHang("B made no progress for $waitMs ms")
            }
            return when (first) {
                is Finished -> Interleaving(first.result as Ran<A>, runB(), null)
                is Parked -> {
                    val bResult = runB()
                    between()
                    if (!toA.offer(true, waitMs, TimeUnit.MILLISECONDS)) throw SchedulerHang("A, parked before ${first.label}, did not take the resume")
                    val second = toCaller.poll(waitMs, TimeUnit.MILLISECONDS)
                        ?: throw SchedulerHang("A made no progress for $waitMs ms after it was resumed before ${first.label}")
                    check(second is Finished) { "A parked twice" }
                    Interleaving(second.result as Ran<A>, bResult, first.label)
                }
            }
        } finally {
            // a parked A is cancelled first: it leaves its port with Cancelled and lets go of what it holds, so that a B waiting for it can go on and end;
            // then the threads are interrupted, A before B, and joined
            if (parked.get()) toA.offer(false, waitMs, TimeUnit.MILLISECONDS)
            for (t in listOf(thread) + bThreads) if (t.isAlive) { t.interrupt(); t.join(waitMs) }
            if ((bThreads + thread).any { it.isAlive }) throw SchedulerHang("a command ignored the interrupt that ends a hung run: its thread is leaked")
        }
    }
}
