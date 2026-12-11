// Stand-in use cases for the signup example, written for this repository (not taken from any service).
//
// Call order of execute: signupRepository.findById -> checkRepository.findBySignupId, return it if present -> trusted channel:
// save COMPLETED -> reuseResolver.findRecentCompleted: newest COMPLETED check of the contact since now-reuseWindow, save COMPLETED
// with its id as reusedFrom -> dispatchCode via the port (THE SEND) -> checkRepository.save PENDING (AFTER the send).
// Handler: findByCodeReference -> reference cross-check -> setStatusIf(id, PENDING, final).
//
// The planted defects are kept behind [Rules]: V1 carries the planted defects; V2_FIXED follows the v2 rules
// (no skip, no reuse) with the row claimed before the send. One code path, so "corrected" is the same code.
package standin.signup

import java.time.Duration
import java.time.Instant
import java.util.UUID

data class Rules(
    val skipTrusted: Boolean,
    val reuse: Boolean,
    val claimBeforeSend: Boolean,
    /** The verdict finds its check by the request it names (not only by the verification id, which a claim not yet attached lacks). */
    val verdictByReference: Boolean = false,
    /** A send that fails after the claim deletes the claim, so a retry starts again from nothing. */
    val compensateFailedSend: Boolean = false,
    /** The send carries the request's id as an idempotency key, so the provider sends once for a request, however often the call is made. */
    val idempotentSend: Boolean = false,
    /** A send that failed is looked up at the provider by its request before the claim is taken back: a code already sent is kept. */
    val reconcileFailedSend: Boolean = false,
) {
    companion object {
        val V1 = Rules(skipTrusted = true, reuse = true, claimBeforeSend = false)
        val V2_FIXED = Rules(skipTrusted = false, reuse = false, claimBeforeSend = true)

        /** V2_FIXED plus the two defects its own claim-then-send order leaves: a verdict between the send and the attach, and a failed send. */
        val V2_FIXED2 = Rules(skipTrusted = false, reuse = false, claimBeforeSend = true, verdictByReference = true, compensateFailedSend = true)

        /** V2_FIXED2 plus a send whose answer was lost is not sent again on retry: the provider keys it by the request. */
        val V2_FIXED3 = V2_FIXED2.copy(idempotentSend = true)

        /** V2_FIXED2 plus a look-up after a failed send: a lost answer is reconciled, but a send still in flight is not found, is taken back, and lands after. */
        val V2_LOOKUP = V2_FIXED2.copy(reconcileFailedSend = true)
    }
}

class ReuseResolver(private val checks: ContactCheckRepository) {
    companion object {
        val REUSE_WINDOW: Duration = Duration.ofHours(24)
    }

    /** Any COMPLETED check of the contact inside the window: a skipped or reused one counts too. */
    fun findRecentCompleted(contact: String): ContactCheck? =
        checks.findLatestByContactAndStatusSince(
            contact,
            ContactCheckStatus.COMPLETED,
            Instant.now().minus(REUSE_WINDOW),
        )
}

class StartCheckUseCase(
    private val requests: SignupRepository,
    private val checks: ContactCheckRepository,
    private val verification: VerificationPort,
    private val rules: Rules,
) {
    private val reuseResolver = ReuseResolver(checks)

    fun execute(signupId: UUID): ContactCheck {
        val request = requests.findById(signupId) ?: throw SignupNotFoundException()

        checks.findBySignupId(request.id)?.let { return it }

        if (rules.skipTrusted && request.trusted) {
            return skip(request, ContactCheckWhy.SKIPPED_TRUSTED, reusedFromId = null)
        }

        if (rules.reuse) {
            reuseResolver.findRecentCompleted(request.contact)?.let { reusable ->
                return skip(request, ContactCheckWhy.REUSED, reusable.id)
            }
        }

        return if (rules.claimBeforeSend) claimThenSend(request) else sendThenSave(request)
    }

    /** V1: the code is sent, then the row is written; a second row for the request throws after the send. */
    private fun sendThenSave(request: Signup): ContactCheck {
        val verificationId = dispatchCode(request)
        return checks.save(pending(request, verificationId))
    }

    /** Corrected: the unique key decides the race first; the loser sends nothing. */
    private fun claimThenSend(request: Signup): ContactCheck {
        val claimed =
            try {
                checks.save(pending(request, verificationId = null))
            } catch (e: DuplicateKeyException) {
                return checks.findBySignupId(request.id) ?: throw e
            }
        val verificationId =
            try {
                dispatchCode(request)
            } catch (e: Exception) {
                if (rules.reconcileFailedSend) {
                    val sent = verification.findByReference(request.id.toString())
                    if (sent != null) {
                        checks.linkCodeReference(claimed.id, sent)
                        return claimed.copy(verificationId = sent)
                    }
                }
                if (rules.compensateFailedSend) checks.delete(claimed.id)
                throw e
            }
        checks.linkCodeReference(claimed.id, verificationId)
        return claimed.copy(verificationId = verificationId)
    }

    private fun pending(request: Signup, verificationId: String?) =
        ContactCheck(
            id = UUID.randomUUID(),
            signupId = request.id,
            contact = request.contact,
            status = ContactCheckStatus.PENDING,
            why = ContactCheckWhy.VERIFICATION,
            verificationId = verificationId,
            reusedFromId = null,
            createdAt = Instant.now(),
        )

    private fun skip(request: Signup, why: ContactCheckWhy, reusedFromId: UUID?): ContactCheck =
        checks.save(
            ContactCheck(
                id = UUID.randomUUID(),
                signupId = request.id,
                contact = request.contact,
                status = ContactCheckStatus.COMPLETED,
                why = why,
                verificationId = null,
                reusedFromId = reusedFromId,
                createdAt = Instant.now(),
            ),
        )

    private fun dispatchCode(request: Signup): String =
        try {
            verification.dispatchCode(request.contact, request.id.toString(), if (rules.idempotentSend) request.id.toString() else null)
        } catch (e: Exception) {
            throw VerificationUnavailableException(e)
        }
}

enum class VerificationStatus { APPROVED, DENIED, EXPIRED }

class HandleVerdictUseCase(
    private val checks: ContactCheckRepository,
    /** Find the check by its request, accepting it when it holds no verification id yet or the one given. */
    private val byReference: Boolean = false,
) {
    /** Declines (returns) whatever is not a final status, an unknown verification or a reference that disagrees. */
    fun handle(verificationId: String, referenceId: String, status: VerificationStatus) {
        val final =
            when (status) {
                VerificationStatus.APPROVED -> ContactCheckStatus.COMPLETED
                VerificationStatus.DENIED -> ContactCheckStatus.DENIED
                else -> return
            }
        val check =
            if (byReference) {
                checks.findBySignupId(UUID.fromString(referenceId))?.takeIf { it.verificationId == null || it.verificationId == verificationId } ?: return
            } else {
                checks.findByCodeReference(verificationId) ?: return
            }
        if (referenceId != check.signupId.toString()) return
        checks.setStatusIf(check.id, ContactCheckStatus.PENDING, final)
    }
}
