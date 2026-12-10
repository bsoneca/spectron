package spectron.adapters

import spectron.Adapter
import spectron.Done
import spectron.Points
import spectron.Reply
import spectron.ReplayError
import spectron.Wrap
import spectron.kernel.Cmd
import spectron.kernel.Out
import spectron.kernel.Ref
import spectron.kernel.Row
import spectron.kernel.World
import standin.signup.DuplicateKeyException
import standin.signup.HandleVerdictUseCase
import standin.signup.InMemoryContactCheckRepository
import standin.signup.InMemoryVerificationPort
import standin.signup.InMemorySignupRepository
import standin.signup.ContactCheck
import standin.signup.ContactCheckRepository
import standin.signup.ContactCheckStatus
import standin.signup.VerificationPort
import standin.signup.Signup
import standin.signup.SignupRepository
import standin.signup.Rules
import standin.signup.StartCheckUseCase
import standin.signup.VerificationStatus
import java.util.UUID

/**
 * Signup contact check. Time is faked at the repository edge (the hour supplier below); `signup` is DERIVED from its
 * check, because the service never writes it. Only constructs the use cases with wrapped ports and calls them.
 */
class SignupAdapter(override val name: String, private val rules: Rules, keyTie: Boolean = false) : Adapter {
    private class Snap(val requests: Any, val checks: Any, val port: Any, val keys: List<Int>, val savedAt: Map<UUID, Long>)

    private var hour = 0L
    private val requests = InMemorySignupRepository()
    private val checks = InMemoryContactCheckRepository(hour = { hour }, tieBreakByRequestKey = if (keyTie) ::key else null)
    private val port = InMemoryVerificationPort()
    private var keys = listOf<Int>()                     // the requests this adapter created (the repository cannot list)
    private var savedAt = mapOf<UUID, Long>()            // check id -> the logical hour it was saved at (created_at)
    private val initial = snapshot()

    private fun uuid(key: Int) = UUID(0, key.toLong())
    private fun key(id: UUID) = id.leastSignificantBits.toInt()

    override fun reset() = restore(initial)
    override fun snapshot(): Any = Snap(requests.snapshot(), checks.snapshot(), port.snapshot(), keys, savedAt)
    override fun restore(s: Any) {
        s as Snap
        requests.restore(s.requests); checks.restore(s.checks); port.restore(s.port); keys = s.keys; savedAt = s.savedAt
    }

    override fun apply(cmd: Cmd, now: Int, variant: String, points: Points): Reply {
        hour = now.toLong()
        if (cmd is Cmd.Advance) return Reply.Applied
        if (cmd is Cmd.Create) {
            requests.add(Signup(uuid(cmd.key), cmd.input.getValue("contact").toString(), cmd.input["trusted"] == true))
            keys = keys + cmd.key
            return Reply.Applied
        }
        if (cmd !is Cmd.Send) return Reply.Refused("not a command of this flow")
        var saved = false
        var updated = 0
        val seen = Done { label, result, failure ->
            if (failure == null && label == "ContactCheckRepository.save") { saved = true; savedAt = savedAt + ((result as ContactCheck).id to hour) }
            if (failure == null && label == "ContactCheckRepository.setStatusIf") updated = result as Int
        }
        val requestsP = Wrap.port(SignupRepository::class.java, requests, points)
        val checksP = Wrap.port(ContactCheckRepository::class.java, checks, points, seen)
        val portP = Wrap.port(VerificationPort::class.java, port, points)
        return try {
            when (cmd.event) {
                "check_contact" -> {
                    StartCheckUseCase(requestsP, checksP, portP, rules).execute(uuid(cmd.key))
                    if (saved) Reply.Applied else Reply.Refused("the request already has a check")
                }
                "verify" -> {
                    val verificationId = port.calls.firstOrNull { it.reference == uuid(cmd.key).toString() }?.verificationId ?: "none"
                    val status = if (cmd.payload["ok"] == true) VerificationStatus.APPROVED else VerificationStatus.DENIED
                    HandleVerdictUseCase(checksP, rules.verdictByReference).handle(verificationId, uuid(cmd.key).toString(), status)
                    if (updated == 1) Reply.Applied else Reply.Refused("no pending verification")
                }
                else -> Reply.Refused("no such event")
            }
        } catch (e: DuplicateKeyException) {
            Reply.Aborted("${e.javaClass.simpleName}: ${e.message}") // the one legal give-up: the unique key refused a second check
        } catch (e: Exception) {
            Reply.Crashed("${e.javaClass.simpleName}: ${e.message}")
        }
    }

    override fun observe(): World {
        val rows = LinkedHashMap<Ref, Row>()
        val cs = checks.checks
        fun trusted(id: UUID) = requests.findById(id)!!.trusted
        for (k in keys) {
            val state = when (cs.firstOrNull { it.signupId == uuid(k) }?.status) {
                null -> "opened"; ContactCheckStatus.PENDING -> "checking"; ContactCheckStatus.COMPLETED -> "confirmed"; ContactCheckStatus.DENIED -> "refused"
            }
            rows[Ref("signup", k)] = Row(state, mapOf("id" to k.toLong(), "contact" to requests.findById(uuid(k))!!.contact.toLong(), "trusted" to trusted(uuid(k))))
        }
        for (c in cs) {
            if (Ref("contact_check", key(c.signupId)) in rows) throw ReplayError("tool error: the table holds two checks for request ${key(c.signupId)}")
            val state = when (c.status) { ContactCheckStatus.PENDING -> "code_sent"; ContactCheckStatus.COMPLETED -> "completed"; ContactCheckStatus.DENIED -> "denied" }
            rows[Ref("contact_check", key(c.signupId))] = Row(state, mapOf(
                "request" to key(c.signupId).toLong(), "contact" to c.contact.toLong(), "trusted" to trusted(c.signupId),
                "created_at" to savedAt[c.id],
                "reused_from" to c.reusedFromId?.let { r -> key(cs.first { it.id == r }.signupId).toLong() },
            ))
        }
        val outbox = port.calls.map { Out(Ref("contact_check", key(UUID.fromString(it.reference))), "send_code", mapOf("request" to key(UUID.fromString(it.reference)).toLong(), "contact" to it.contact.toLong())) }
        return World(hour, rows, outbox)
    }

    /** What observe() hides: the order the checks were saved in (the tie-break of "newest"), every verification started and which check holds which. */
    override fun fingerprint(): String {
        val cs = checks.checks
        val starts = port.calls.groupBy { it.reference }.mapValues { (_, v) -> v.map { it.verificationId } }
        fun verification(id: String?): String =
            starts.entries.firstNotNullOfOrNull { (ref, ids) -> ids.indexOf(id).takeIf { it >= 0 }?.let { "${key(UUID.fromString(ref))}#$it" } } ?: "-"
        return buildString {
            for (k in keys) append("r$k:${requests.findById(uuid(k))!!.let { "${it.contact},${it.trusted}" }};")
            for (c in cs) append("c${key(c.signupId)}:${c.status},${c.why},h${savedAt[c.id]},from${c.reusedFromId?.let { r -> key(cs.first { it.id == r }.signupId) }},v${verification(c.verificationId)};")
            for (ref in starts.keys.sorted()) append("sent${key(UUID.fromString(ref))}x${starts.getValue(ref).size};")
        }
    }
}
