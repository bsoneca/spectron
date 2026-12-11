// Stand-in, written for this repository. The same cancel logic as Cancel.kt with `suspend` ports, the shape a coroutine-based service has.
// Only the standard library: no coroutines dependency. The logic is the corrected one's twin: the same calls in the same order.
package standin.cancel

import java.time.OffsetDateTime
import java.util.UUID
import kotlin.coroutines.intrinsics.COROUTINE_SUSPENDED
import kotlin.coroutines.intrinsics.suspendCoroutineUninterceptedOrReturn

interface SuspendOrderRepository {
    suspend fun findById(id: UUID): Order?
    suspend fun update(id: UUID, status: OrderStatus): Order
    suspend fun cancel(id: UUID, expectedStatus: OrderStatus, status: OrderStatus, canceledLateAt: OffsetDateTime? = null): CancelResult
}

class SuspendCancelRecorder(private val repository: SuspendOrderRepository, private val guardTransient: Boolean) {
    suspend fun record(order: Order, cancel: SellerCancel): Outcome {
        var current = order
        repeat(OrderCancelTransitions.MAX_ATTEMPTS) {
            val target = OrderCancelTransitions.targetStatus(current, cancel) ?: return Outcome.NOTHING_TO_WRITE
            val result = persist(current, target, cancel)
            if (result.written) return Outcome.WRITTEN
            current = result.order
        }
        return Outcome.LOST_RACE
    }

    private suspend fun persist(order: Order, target: OrderStatus, cancel: SellerCancel): CancelResult =
        if (target == OrderStatus.CANCELING && !guardTransient) {
            CancelResult(order = repository.update(order.id, OrderStatus.CANCELING), written = true)
        } else {
            repository.cancel(order.id, expectedStatus = order.status, status = target, canceledLateAt = if (target == OrderStatus.CANCELED_AFTER_SHIPMENT) cancel.canceledAt else null)
        }
}

class SuspendCancelOrderUseCase(private val repository: SuspendOrderRepository, private val recorder: SuspendCancelRecorder) {
    suspend fun handle(orderId: UUID, cancel: SellerCancel): Outcome {
        val order = repository.findById(orderId) ?: throw OrderNotFoundException()
        return recorder.record(order, cancel)
    }
}

/**
 * Stand-in storage behind a suspend port. With [hop], every call really suspends: it runs on a new thread, which also resumes the
 * caller (a database driver answering on its own thread). Without it, the call runs and returns on the caller's thread.
 */
class HoppingOrderRepository(private val inner: InMemoryOrderRepository, private val hop: Boolean) : SuspendOrderRepository {
    private suspend fun <T> call(block: () -> T): T {
        if (!hop) return block()
        return suspendCoroutineUninterceptedOrReturn { c ->
            Thread({ c.resumeWith(runCatching(block)) }, "spectron-hop").also { it.isDaemon = true }.start()
            COROUTINE_SUSPENDED
        }
    }

    override suspend fun findById(id: UUID): Order? = call { inner.findById(id) }
    override suspend fun update(id: UUID, status: OrderStatus): Order = call { inner.update(id, status) }
    override suspend fun cancel(id: UUID, expectedStatus: OrderStatus, status: OrderStatus, canceledLateAt: OffsetDateTime?): CancelResult = call { inner.cancel(id, expectedStatus, status, canceledLateAt) }
}
