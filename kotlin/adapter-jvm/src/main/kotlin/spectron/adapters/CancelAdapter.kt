package spectron.adapters

import spectron.Adapter
import spectron.Blocking
import spectron.Points
import spectron.Reply
import spectron.Wrap
import spectron.kernel.Cmd
import spectron.kernel.Ref
import spectron.kernel.Row
import spectron.kernel.World
import standin.cancel.CancelOrderUseCase
import standin.cancel.Order
import standin.cancel.OrderLifecycleWriter
import standin.cancel.OrderRepository
import standin.cancel.OrderStatus
import standin.cancel.HoppingOrderRepository
import standin.cancel.InMemoryOrderRepository
import standin.cancel.Outcome
import standin.cancel.SellerCancel
import standin.cancel.CancelRecorder
import standin.cancel.SuspendCancelOrderUseCase
import standin.cancel.SuspendOrderRepository
import standin.cancel.SuspendCancelRecorder
import java.time.OffsetDateTime
import java.util.UUID

/** How the other writers (the program's env events) write the status. */
enum class EnvWriter {
    /** One step, no outside call: the adapter checks the source status and writes (never preempted). */
    ATOMIC,

    /** Read, check, then `update` whatever the row holds by then: through the wrapped repository, so it can be parked and preempt. */
    READ_THEN_WRITE,

    /** Read, check, then `compareAndSet` the status it read. */
    CONDITIONAL,
}

/**
 * Order cancellation. Only constructs the use case with a wrapped repository and calls it; env moves are the other writer's write (see [EnvWriter]).
 * With [suspend] the use case is the suspend one, run to its end by [Blocking] over a repository that really suspends (every call resumes on a new thread).
 * The specification's hours are the code's instants: `base + h hours` (shipped_at of an order, canceled_at of a cancel).
 */
class CancelAdapter(
    override val name: String, private val guardTransient: Boolean, private val envWriter: EnvWriter = EnvWriter.ATOMIC,
    private val suspend: Boolean = false,
) : Adapter {
    private class Snap(val orders: Any, val keys: List<Int>)

    private val repo = InMemoryOrderRepository()
    private var keys = listOf<Int>()
    private val initial = snapshot()

    /** Hour 0 of the specification. */
    private val base = OffsetDateTime.parse("2026-01-01T12:00:00Z")
    private fun at(hours: Any?): OffsetDateTime? = (hours as Number?)?.let { base.plusHours(it.toLong()) }
    private fun hours(t: OffsetDateTime?): Long? = t?.let { java.time.Duration.between(base, it).toHours() }

    /** The other writers' arrows (the program's env events): the statuses each moves from, and to. */
    private val lifecycle = listOf("pending", "awaiting_payment", "payment_started", "payment_received", "payment_settled", "confirmed", "shipped")
    private fun env(event: String): Pair<Set<OrderStatus>, OrderStatus>? {
        val to = event.removePrefix("to_")
        val i = lifecycle.indexOf(to)
        return when {
            to == "error" -> lifecycle.map(::status).toSet() to OrderStatus.ERROR
            i > 0 -> setOf(status(lifecycle[i - 1])) to status(to)
            else -> null
        }
    }

    private fun status(s: String) = OrderStatus.valueOf(s.uppercase())
    private fun uuid(key: Int) = UUID(0, key.toLong())

    override fun reset() = restore(initial)
    override fun snapshot(): Any = Snap(repo.snapshot(), keys)
    override fun restore(s: Any) { s as Snap; repo.restore(s.orders); keys = s.keys }

    override fun apply(cmd: Cmd, now: Int, variant: String, points: Points): Reply = try {
        when (cmd) {
            is Cmd.Advance -> Reply.Applied
            is Cmd.Create -> { repo.add(Order(uuid(cmd.key), status(cmd.state ?: "pending"), at(cmd.input["shipped_at"]))); keys = keys + cmd.key; Reply.Applied }
            is Cmd.Env -> {
                val (from, to) = env(cmd.event) ?: return Reply.Refused("no such arrow")
                if (envWriter == EnvWriter.ATOMIC) {
                    if (repo.findById(uuid(cmd.key))!!.status in from) { repo.update(uuid(cmd.key), to); Reply.Applied } else Reply.Refused("not in a status the arrow moves from")
                } else {
                    when (OrderLifecycleWriter(Wrap.port(OrderRepository::class.java, repo, points), envWriter == EnvWriter.CONDITIONAL).move(uuid(cmd.key), from, to)) {
                        OrderLifecycleWriter.Move.WRITTEN -> Reply.Applied
                        OrderLifecycleWriter.Move.REFUSED -> Reply.Refused("not in a status the arrow moves from")
                        OrderLifecycleWriter.Move.LOST_RACE -> Reply.Aborted("the row changed after it was read: the conditional write lost") // the writer's legal give-up, as the cancel's LOST_RACE
                    }
                }
            }
            is Cmd.Send -> {
                val cancel = SellerCancel(cmd.payload["permanent"] == true, at(cmd.payload["canceled_at"]))
                val outcome = if (suspend) {
                    val repoP = Wrap.port(SuspendOrderRepository::class.java, HoppingOrderRepository(repo, hop = true), points)
                    Blocking.run { SuspendCancelOrderUseCase(repoP, SuspendCancelRecorder(repoP, guardTransient)).handle(uuid(cmd.key), cancel) }
                } else {
                    val repoP = Wrap.port(OrderRepository::class.java, repo, points)
                    CancelOrderUseCase(repoP, CancelRecorder(repoP, guardTransient)).handle(uuid(cmd.key), cancel)
                }
                when (outcome) {
                    Outcome.WRITTEN -> Reply.Applied
                    Outcome.NOTHING_TO_WRITE -> Reply.Refused("nothing to write")
                    Outcome.LOST_RACE -> Reply.Aborted("lost the race twice")
                }
            }
        }
    } catch (e: Exception) {
        Reply.Crashed("${e.javaClass.simpleName}: ${e.message}") // the one legal give-up is Outcome.LOST_RACE, mapped above
    }

    override fun observe(): World = World(0, keys.associate { k ->
        val d = repo.findById(uuid(k))!!
        Ref("order", k) to Row(d.status.name.lowercase(), mapOf("id" to k.toLong(), "shipped_at" to hours(d.shippedAt), "canceled_late_at" to hours(d.canceledLateAt)))
    })

    override fun fingerprint(): String = keys.joinToString(";") { k -> val d = repo.findById(uuid(k))!!; "$k:${d.status}:${d.shippedAt}:${d.canceledLateAt}" }
}
