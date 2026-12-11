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
