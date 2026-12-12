// Stand-in: in-memory versions of the three ports, for the spectron tool to wrap.
package standin.signup

import java.time.Instant
import java.util.UUID

class InMemorySignupRepository : SignupRepository {
    private var rows = LinkedHashMap<UUID, Signup>()

    fun add(request: Signup) { rows[request.id] = request }
    override fun findById(id: UUID): Signup? = rows[id]

    fun snapshot(): Any = LinkedHashMap(rows)
    @Suppress("UNCHECKED_CAST")
    fun restore(s: Any) { rows = LinkedHashMap(s as Map<UUID, Signup>) }
}

/**
 * A database-backed repository would filter on created_at with a `since` computed from Instant.now(), and the database
 * would assign the row's time. Tests and the tool cannot move the clock the use case reads, so the time that
 * matters is moved HERE, at the repository edge: when [hour] is given, each row keeps the logical
 * `createdHour` it was saved at, and `findLatest...Since` ignores `since` and asks "was it saved
 * less than [windowHours] logical hours ago" (newest first by createdHour, then insertion order, as a
 * query ordered by created_at would). Without [hour] it uses [now] (the "database clock") against `since`.
 */
class InMemoryContactCheckRepository(
    private val hour: (() -> Long)? = null,
    private val windowHours: Long = 24,
    private val now: () -> Instant = Instant::now,
    /**
     * Which of two checks saved with an equal `createdHour` is "most recent". SQL leaves the order of equal `created_at` to the
     * database, so both answers are valid databases: null (the default) = the latest save wins; a function = the check whose
     * request has the higher key wins (the key of a request id is the caller's mapping, kept out of the use cases).
     */
    private val tieBreakByRequestKey: ((UUID) -> Int)? = null,
) : ContactCheckRepository {
    private data class Row(val check: ContactCheck, val createdHour: Long, val savedAt: Instant, val seq: Int)

    private var rows = ArrayList<Row>()

    val checks: List<ContactCheck> get() = rows.map { it.check }

    override fun findBySignupId(signupId: UUID): ContactCheck? =
        rows.firstOrNull { it.check.signupId == signupId }?.check

    override fun findByCodeReference(verificationId: String): ContactCheck? =
        rows.firstOrNull { it.check.verificationId == verificationId }?.check

    override fun findLatestByContactAndStatusSince(
        contact: String,
        status: ContactCheckStatus,
        since: Instant,
    ): ContactCheck? =
        rows
            .filter { it.check.contact == contact && it.check.status == status }
            .filter { r -> hour?.let { h -> h() < r.createdHour + windowHours } ?: !r.savedAt.isBefore(since) }
            .maxWithOrNull(compareBy<Row>({ it.createdHour }, { tieBreakByRequestKey?.invoke(it.check.signupId) ?: it.seq }))
            ?.check

    override fun save(check: ContactCheck): ContactCheck {
        if (rows.any { it.check.signupId == check.signupId }) {
            throw DuplicateKeyException("signup_id ${check.signupId}")
        }
        rows.add(Row(check, hour?.invoke() ?: 0L, now(), rows.size))
        return check
    }

    override fun setStatusIf(id: UUID, expected: ContactCheckStatus, new: ContactCheckStatus): Int =
        update(id) { if (it.status == expected) it.copy(status = new) else null }

    override fun linkCodeReference(id: UUID, verificationId: String): Int =
        update(id) { it.copy(verificationId = verificationId) }

    override fun delete(id: UUID): Int {
        val i = rows.indexOfFirst { it.check.id == id }
        if (i < 0) return 0
        rows.removeAt(i)
        return 1
    }

    private fun update(id: UUID, f: (ContactCheck) -> ContactCheck?): Int {
        val i = rows.indexOfFirst { it.check.id == id }
        if (i < 0) return 0
        val next = f(rows[i].check) ?: return 0
        rows[i] = rows[i].copy(check = next)
        return 1
    }

    fun snapshot(): Any = ArrayList(rows)
    @Suppress("UNCHECKED_CAST")
    fun restore(s: Any) { rows = ArrayList(s as List<Row>) }
}

class InMemoryVerificationPort : VerificationPort {
    data class Call(val contact: String, val reference: String, val verificationId: String, val idempotencyKey: String? = null)

    // a send the code gave up on may finish on a thread of its own while the host observes: every access is under the lock
    private val lock = Any()
    private var sent = ArrayList<Call>()

    /** Every call made, in order (a copy: calls made later are not in it). */
    val calls: List<Call> get() = synchronized(lock) { ArrayList(sent) }

    override fun dispatchCode(contact: String, reference: String, idempotencyKey: String?): String = synchronized(lock) {
        // a key the provider has seen sends nothing again (the keys live in the calls, so a snapshot keeps them)
        if (idempotencyKey != null) sent.firstOrNull { it.idempotencyKey == idempotencyKey }?.let { return@synchronized it.verificationId }
        val id = "v${sent.size + 1}"
        sent.add(Call(contact, reference, id, idempotencyKey))
        id
    }

    override fun findByReference(reference: String): String? = synchronized(lock) { sent.lastOrNull { it.reference == reference }?.verificationId }

    fun snapshot(): Any = synchronized(lock) { ArrayList(sent) }
    @Suppress("UNCHECKED_CAST")
    fun restore(s: Any) { synchronized(lock) { sent = ArrayList(s as List<Call>) } }
}
