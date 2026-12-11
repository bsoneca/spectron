package spectron

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.coroutines.Continuation
import kotlin.coroutines.EmptyCoroutineContext
import kotlin.coroutines.startCoroutine

/** Runs a suspend block to its end on the calling thread's behalf, standard library only (no coroutines dependency). */
object Blocking {
    const val DEFAULT_TIMEOUT_MS = 10_000L

    /**
     * Starts the block and waits for it to finish, whichever thread finishes it. The block's own exception is rethrown;
     * an interrupt of the waiting thread propagates as InterruptedException (the block is then abandoned, not cancelled).
     * A block that has not finished after `timeoutMs` (a port that never resumes its continuation) throws [SchedulerHang]: a failure, never a wait for ever.
     */
    fun <T> run(timeoutMs: Long = DEFAULT_TIMEOUT_MS, block: suspend () -> T): T {
        val latch = CountDownLatch(1)
        var value: Any? = null
        var failure: Throwable? = null
        block.startCoroutine(Continuation(EmptyCoroutineContext) { r ->
            r.onSuccess { value = it }.onFailure { failure = it }
            latch.countDown()
        })
        if (!latch.await(timeoutMs, TimeUnit.MILLISECONDS)) throw SchedulerHang("a suspend call did not resume its continuation within $timeoutMs ms")
        failure?.let { throw it }
        @Suppress("UNCHECKED_CAST")
        return value as T
    }
}
