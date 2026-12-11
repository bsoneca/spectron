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

    companion object { val NONE = Points { } }
}

/** What fault mode makes an outside call throw, before the call reaches the outside. Unchecked, so `Wrap` passes it through unchanged. */
class InjectedFault(val label: String) : RuntimeException("injected failure: $label did not answer")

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
