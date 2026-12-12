// Stand-in data and ports for the signup example, written for this repository (not taken from any service).
// Only what the use cases below touch is kept.
package standin.signup

import java.time.Instant
import java.util.UUID

enum class ContactCheckStatus { PENDING, COMPLETED, DENIED }

/** Why a check is what it is: its own verification, a skip by a trusted channel, or another check reused. */
enum class ContactCheckWhy { VERIFICATION, SKIPPED_TRUSTED, REUSED }

/** Whether the channel is trusted is a flag here. */
data class Signup(val id: UUID, val contact: String, val trusted: Boolean)

data class ContactCheck(
    val id: UUID,
    val signupId: UUID,
    val contact: String,
    val status: ContactCheckStatus,
    val why: ContactCheckWhy,
    val verificationId: String?,
    val reusedFromId: UUID?,
    val createdAt: Instant,
)

/** The table's unique key on signup_id refused a second row. */
class DuplicateKeyException(message: String) : RuntimeException(message)

class SignupNotFoundException : RuntimeException("signup not found")

class VerificationUnavailableException(cause: Throwable) : RuntimeException(cause)

interface SignupRepository {
    fun findById(id: UUID): Signup?
}

interface ContactCheckRepository {
    fun findBySignupId(signupId: UUID): ContactCheck?
    fun findByCodeReference(verificationId: String): ContactCheck?
    fun findLatestByContactAndStatusSince(contact: String, status: ContactCheckStatus, since: Instant): ContactCheck?

    /** Throws [DuplicateKeyException] when the request already has a check. */
    fun save(check: ContactCheck): ContactCheck

    /** Moves a check only while it still has [expected]; returns the rows written (0 or 1). */
    fun setStatusIf(id: UUID, expected: ContactCheckStatus, new: ContactCheckStatus): Int

    /** Records the id the verification service gave (used when the row is claimed before the send). */
    fun linkCodeReference(id: UUID, verificationId: String): Int

    /** Removes a check (used to take back a claim whose send failed); returns the rows deleted (0 or 1). */
    fun delete(id: UUID): Int
}

/** What the code's own deadline raises when the send did not answer within [ms]. */
class SendTimedOut(ms: Long) : RuntimeException("the send did not answer within $ms ms")

interface VerificationPort {
    /**
     * Starts a verification (sends the code); returns its id. [reference] is the signup's id. With an [idempotencyKey] the provider sends
     * once for a key: a second call with the same key sends nothing and returns the id of the first.
     */
    fun dispatchCode(contact: String, reference: String, idempotencyKey: String? = null): String

    /** The id of the latest verification started for [reference], or null when none was: what a code that gave up on a send asks the provider. */
    fun findByReference(reference: String): String?
}
