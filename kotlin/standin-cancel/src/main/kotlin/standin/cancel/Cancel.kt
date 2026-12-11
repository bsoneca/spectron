// Stand-in use case for the order cancellation example, written for this repository (not taken from any service).
// A cancel resolves its target status from the order's status and writes it; in the v1 code (`guardTransient = false`) the
// transient target `canceling` is written with `update`, which has no expected status and so can overwrite another writer's move.
// The repository has two writes: `cancel` writes only where the row's status is the expected one; `update` writes whatever the row holds.
//
// Call order of record: loop up to MAX_ATTEMPTS: targetStatus(current) (no target -> NOTHING_TO_WRITE) ->
// persist: target CANCELING is written with orderRepository.update (no expected status: THE DEFECT, always "written"),
// any other target with orderRepository.cancel(expectedStatus = status read) -> not written: retry with the row it
// returned; after the last attempt LOST_RACE. The caller reads the order first.
package standin.cancel

import java.time.OffsetDateTime
import java.util.UUID

enum class OrderStatus {
    PENDING, AWAITING_PAYMENT, PAYMENT_STARTED, PAYMENT_RECEIVED, PAYMENT_SETTLED, CONFIRMED,
    SHIPPED, CANCELING, CANCELED, CANCELED_AFTER_SHIPMENT, ERROR, FAILED,
}

/** [canceledLateAt]: the instant of the cancel that moved a shipped order to CANCELED_AFTER_SHIPMENT. */
data class Order(val id: UUID, val status: OrderStatus, val shippedAt: OffsetDateTime?, val canceledLateAt: OffsetDateTime? = null)

data class SellerCancel(val isPermanent: Boolean, val canceledAt: OffsetDateTime?)

enum class Outcome { WRITTEN, NOTHING_TO_WRITE, LOST_RACE }

data class CancelResult(val order: Order, val written: Boolean)

class OrderNotFoundException : RuntimeException("order not found")

interface OrderRepository {
    fun findById(id: UUID): Order?

    /** Writes whatever the row holds: no expected status. */
    fun update(id: UUID, status: OrderStatus): Order

    /** Writes only where the row's status is [expectedStatus]; otherwise returns the row as it is, not written. A given [canceledLateAt] is written with the status. */
    fun cancel(id: UUID, expectedStatus: OrderStatus, status: OrderStatus, canceledLateAt: OffsetDateTime? = null): CancelResult

    /** Writes only where the row's status is still [expected] (a compare-and-set, as `cancel` is for the flow's own writes). */
    fun compareAndSet(id: UUID, expected: OrderStatus, status: OrderStatus): CancelResult
}

object OrderCancelTransitions {
    const val MAX_ATTEMPTS = 2

    val FINAL_STATUSES: Set<OrderStatus> = setOf(OrderStatus.CANCELED, OrderStatus.CANCELED_AFTER_SHIPMENT)

    private val BEFORE_SHIPMENT = listOf(
        OrderStatus.PENDING, OrderStatus.AWAITING_PAYMENT, OrderStatus.PAYMENT_STARTED,
        OrderStatus.PAYMENT_RECEIVED, OrderStatus.PAYMENT_SETTLED, OrderStatus.CONFIRMED,
    )

    val PERMANENT: Map<OrderStatus, OrderStatus> =
        BEFORE_SHIPMENT.associateWith { OrderStatus.CANCELED } +
            mapOf(
                OrderStatus.CANCELING to OrderStatus.CANCELED,
                OrderStatus.ERROR to OrderStatus.CANCELED,
                OrderStatus.FAILED to OrderStatus.CANCELED,
                OrderStatus.SHIPPED to OrderStatus.CANCELED_AFTER_SHIPMENT,
            )

    val TRANSIENT: Map<OrderStatus, OrderStatus> =
        BEFORE_SHIPMENT.associateWith { OrderStatus.CANCELING } +
            mapOf(OrderStatus.SHIPPED to OrderStatus.CANCELED_AFTER_SHIPMENT)

    /** The table's target, and for a shipped order only when the cancel is known to be at or after the shipment. */
    fun targetStatus(order: Order, cancel: SellerCancel): OrderStatus? {
        val target = (if (cancel.isPermanent) PERMANENT else TRANSIENT)[order.status] ?: return null
        if (target == OrderStatus.CANCELED_AFTER_SHIPMENT && !isAfterShipment(order, cancel)) return null
        return target
    }

    private fun isAfterShipment(order: Order, cancel: SellerCancel): Boolean {
        val canceledAt = cancel.canceledAt
        val shippedAt = order.shippedAt
        if (canceledAt == null || shippedAt == null) return false
        return !canceledAt.isBefore(shippedAt)
    }
}

class CancelRecorder(
    private val repository: OrderRepository,
    /** false = the v1 code (CANCELING written with `update`); true = the conditional `cancel` for it too. */
    private val guardTransient: Boolean,
) {
    fun record(order: Order, cancel: SellerCancel): Outcome {
        var current = order
        repeat(OrderCancelTransitions.MAX_ATTEMPTS) {
            val target = OrderCancelTransitions.targetStatus(current, cancel) ?: return Outcome.NOTHING_TO_WRITE
            val result = persist(current, target, cancel)
            if (result.written) return Outcome.WRITTEN
            current = result.order
        }
        return Outcome.LOST_RACE
    }

    private fun persist(order: Order, target: OrderStatus, cancel: SellerCancel): CancelResult =
        if (target == OrderStatus.CANCELING && !guardTransient) {
            CancelResult(order = repository.update(order.id, OrderStatus.CANCELING), written = true)
        } else {
            repository.cancel(order.id, expectedStatus = order.status, status = target, canceledLateAt = if (target == OrderStatus.CANCELED_AFTER_SHIPMENT) cancel.canceledAt else null)
        }
}

class CancelOrderUseCase(
    private val repository: OrderRepository,
    private val recorder: CancelRecorder,
) {
    fun handle(orderId: UUID, cancel: SellerCancel): Outcome {
        val order = repository.findById(orderId) ?: throw OrderNotFoundException()
        return recorder.record(order, cancel)
    }
}

/** Stand-in storage for the order table. */
class InMemoryOrderRepository : OrderRepository {
    private var rows = LinkedHashMap<UUID, Order>()

    fun add(order: Order) { rows[order.id] = order }

    override fun findById(id: UUID): Order? = rows[id]

    override fun update(id: UUID, status: OrderStatus): Order {
        val row = rows[id] ?: throw OrderNotFoundException()
        return row.copy(status = status).also { rows[id] = it }
    }

    override fun cancel(id: UUID, expectedStatus: OrderStatus, status: OrderStatus, canceledLateAt: OffsetDateTime?): CancelResult {
        val row = rows[id] ?: throw OrderNotFoundException()
        if (row.status != expectedStatus) return CancelResult(row, written = false)
        return CancelResult(row.copy(status = status, canceledLateAt = canceledLateAt ?: row.canceledLateAt).also { rows[id] = it }, written = true)
    }

    override fun compareAndSet(id: UUID, expected: OrderStatus, status: OrderStatus): CancelResult = cancel(id, expected, status)

    fun snapshot(): Any = LinkedHashMap(rows)
    @Suppress("UNCHECKED_CAST")
    fun restore(s: Any) { rows = LinkedHashMap(s as Map<UUID, Order>) }
}

/**
 * Stand-in for another writer of the order's status (the payment and shipping code): it reads the row, checks the
 * status it may move from, then writes. [conditional] false writes with `update` (whatever the row holds by then);
 * true writes with `compareAndSet`, expecting the status it read.
 */
class OrderLifecycleWriter(private val repo: OrderRepository, private val conditional: Boolean) {
    /** WRITTEN; REFUSED (the row was not in a status the move starts from); LOST_RACE (the conditional write found the row changed since the read). */
    enum class Move { WRITTEN, REFUSED, LOST_RACE }

    fun move(id: UUID, from: Set<OrderStatus>, to: OrderStatus): Move {
        val read = repo.findById(id) ?: throw OrderNotFoundException()
        if (read.status !in from) return Move.REFUSED
        if (!conditional) { repo.update(id, to); return Move.WRITTEN }
        return if (repo.compareAndSet(id, expected = read.status, status = to).written) Move.WRITTEN else Move.LOST_RACE
    }
}
