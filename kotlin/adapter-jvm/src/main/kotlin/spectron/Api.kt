package spectron

import spectron.kernel.Cmd
import spectron.kernel.World

/** A failure of the tool or of how it is used (a bad flag, an unknown adapter, a row that proves nothing): exit 2, never a verdict. */
class ReplayError(message: String) : RuntimeException(message)

/** What the code said, in the specification's three words (and Crashed: something no specification word covers). */
sealed interface Reply {
    /** The specification takes a move. */
    data object Applied : Reply

    /** The specification refuses (the state ignores the event, or no guard holds): nothing changed. */
    data class Refused(val why: String) : Reply

    /** The code gave up in a way the adapter declares legal (signup: DuplicateKeyException; cancel: LOST_RACE); it must have changed nothing observable. */
    data class Aborted(val why: String) : Reply

    /** Any other failure (an exception the adapter does not declare as a legal give-up): always a difference. */
    data class Crashed(val why: String) : Reply
}

fun Reply.kind(): String = when (this) { is Reply.Applied -> "applied"; is Reply.Refused -> "refused"; is Reply.Aborted -> "aborted"; is Reply.Crashed -> "crashed" }
fun Reply.show(): String = when (this) {
    is Reply.Applied -> "applied"
    is Reply.Refused -> "refused ($why)"
    is Reply.Aborted -> "aborted ($why)"
    is Reply.Crashed -> "crashed ($why)"
}

/** Called by every wrapped port before each call it forwards; the scheduler parks a command here. */
fun interface Points {
    fun point(label: String)

    /**
     * Told after a wrapped call returned normally (its effect has landed). It may throw: the use case then sees that throwable in place of the result,
     * as a call whose answer was lost. Nothing in the repository's own use of Points other than `LoseAt` does.
     */
    fun returned(label: String) {}

    /**
     * Told after `point(label)`, with the call itself. Returning true takes the call: it is not made now, the use case sees a timeout (`lost`, or a
     * `LostResponse` with `late` set), and the holder makes `call` later, once the command returned. Nothing but `LateAt` does.
     */
    fun defer(label: String, call: () -> Unit): Boolean = false

    /** Told before every call, with whether the method is a `suspend` one: `Wrap` calls this overload. Only `StallAt` looks at `suspending`. */
    fun point(label: String, suspending: Boolean) = point(label)

    companion object { val NONE = Points { } }
}

/** What fault mode makes an outside call throw, before the call reaches the outside. Unchecked, so `Wrap` passes it through unchanged. */
class InjectedFault(val label: String) : RuntimeException("injected failure: $label did not answer")

/**
 * What a call whose answer was lost throws once it took effect: the port's client timed out. Unchecked, so `Wrap` passes it through unchanged, and not an
 * InjectedFault (that one is a call that never reached the outside). A port that wants its own timeout type gives `Wrap.port` a `lost` factory.
 */
class LostResponse(val label: String, val late: Boolean = false) : RuntimeException(
    if (late) "injected late effect: $label timed out before it took effect, and takes effect after the command"
    else "injected lost response: $label took effect, and its answer did not come back (timed out)"
)

/**
 * The points of a `{lose: k}` item: the k-th call runs whole, then fails in place of its answer. A call that starts after it disarms it (the k-th did not
 * return normally), so only a k-th call that returned loses its answer. The calls of a command are assumed sequential.
 */
class LoseAt(private val k: Int, private val seen: (String) -> Unit = {}) : Points {
    private var n = 0
    private var armed = false

    /** The label of the call whose answer was lost, or null while none was. */
    var lost: String? = null
        private set

    override fun point(label: String) { seen(label); n++; armed = n == k }

    override fun returned(label: String) {
        if (armed && lost == null) { armed = false; lost = label; throw LostResponse(label) }
    }
}

/**
 * The points of a `{late: k}` item: the k-th call is not made; the code sees it time out, and the call is made when `land()` is called (after the command
 * returned), as the code gave it. The calls of a command are assumed sequential.
 */
class LateAt(private val k: Int, private val seen: (String) -> Unit = {}) : Points {
    private var n = 0
    private var pending: (() -> Unit)? = null

    /** The label of the call that timed out, or null while none did. */
    var late: String? = null
        private set

    override fun point(label: String) { seen(label); n++ }

    override fun defer(label: String, call: () -> Unit): Boolean {
        if (n != k || late != null) return false
        late = label; pending = call
        return true
    }

    /** Makes the late call. A failure of the real call is the outside refusing it: nothing landed. */
    fun land() {
        val c = pending ?: return
        pending = null
        try { c() } catch (e: Exception) { }
    }
}

/** What a stalled call raises in the code's thread when the code cancelled it (interrupted that thread). Unchecked; the interrupt status is set again. */
class StallCancelled(val label: String) : RuntimeException("$label: the stalled call was cancelled by the code")

/** What a stalled call raises once the command returned without cancelling it: the outside ended the call; nothing reached it. */
class StallEnded(val label: String) : RuntimeException("$label: the outside ended a stalled call the code had stopped waiting for")

/** A stall reached a call it cannot hold (a suspend call: the adapter cannot see a coroutine's cancellation). An Error, so no use case swallows it. */
class StallRefused(val label: String) : Error("$label: a suspend call cannot be stalled by this adapter")

/**
 * The points of a `{stall: k}` item. The k-th call blocks the thread that makes it until that thread is interrupted (CANCELLED), or `end()` releases it
 * after the command returned (ABANDONED), or `boundMs` passed (HUNG: it is then unwound with `Cancelled`, which a use case's `catch (e: Exception)` cannot
 * swallow). The call is never made. Thread-safe: the code may make the call on a thread of its own.
 */
class StallAt(private val k: Int, private val boundMs: Long, private val seen: (String) -> Unit = {}) : Points {
    enum class Ended { CANCELLED, ABANDONED, HUNG }

    private val lock = Object()
    private var n = 0
    private var held: Thread? = null
    private val release = java.util.concurrent.CountDownLatch(1)
    private val left = java.util.concurrent.CountDownLatch(1)

    /** The label of the call that was held, or null while none was. */
    @Volatile var stalled: String? = null
        private set
    /** How the stall ended, or null while it has not. */
    @Volatile var ended: Ended? = null
        private set
    /** A thread of the command could not be ended within the bound after the command returned. */
    @Volatile var leaked = false
        private set
    /** The k-th call is one this adapter cannot hold (a suspend call). */
    @Volatile var refused = false
        private set

    override fun point(label: String) = point(label, false)

    override fun point(label: String, suspending: Boolean) {
        synchronized(lock) {
            seen(label)
            n++
            if (n != k || stalled != null) return
            stalled = label
            if (suspending) { refused = true; throw StallRefused(label) }
            held = Thread.currentThread()
        }
        try {
            val answered = try { release.await(boundMs, java.util.concurrent.TimeUnit.MILLISECONDS) } catch (e: InterruptedException) { synchronized(lock) { if (ended == null) ended = Ended.CANCELLED }; false }
            synchronized(lock) {
                if (ended == null) ended = if (answered) Ended.ABANDONED else Ended.HUNG
            }
            when (ended) {
                Ended.CANCELLED -> { Thread.currentThread().interrupt(); throw StallCancelled(label) }
                Ended.ABANDONED -> throw StallEnded(label)
                else -> throw Cancelled()
            }
        } finally {
            left.countDown()
        }
    }

    /** After the command returned: releases a call still held (ABANDONED: it throws StallEnded), then waits up to the bound for its thread to leave the port (else leaked). */
    fun end() {
        // an interrupt the held thread has already taken (Future.cancel(true) just ran) is being turned into CANCELLED there: let it, before judging by the interrupt flag
        if (stalled != null && !refused && ended == null) left.await(50, java.util.concurrent.TimeUnit.MILLISECONDS)
        val t = synchronized(lock) {
            if (stalled == null || refused) return
            if (ended == null) {
                // a pending interrupt of the held thread is the code's cancellation (Future.cancel(true) sets it before it returns)
                ended = if (held?.isInterrupted == true) Ended.CANCELLED else Ended.ABANDONED
                release.countDown()
            }
            held
        }
        if (!left.await(boundMs, java.util.concurrent.TimeUnit.MILLISECONDS)) { leaked = true; t?.interrupt() }
    }
}

interface Adapter {
    val name: String
    fun reset()
    fun snapshot(): Any
    fun restore(s: Any)

    /** One specification command may stand for several real inputs (late=false: an instant before the shipment, or none). */
    fun variants(cmd: Cmd): List<String> = listOf("")

    /** Runs the real use case. */
    fun apply(cmd: Cmd, now: Int, variant: String, points: Points): Reply

    /** The abstraction function: rows and outbox in the specification's vocabulary (no evidence). */
    fun observe(): World

    /** Canonical concrete state, including what observe() hides. */
    fun fingerprint(): String
}
