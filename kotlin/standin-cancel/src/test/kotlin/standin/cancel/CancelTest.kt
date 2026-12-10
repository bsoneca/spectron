package standin.cancel

import java.time.OffsetDateTime
import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals

class CancelTest {
    private val shipped = OffsetDateTime.parse("2026-01-10T12:00:00Z")
    private val permanent = SellerCancel(true, shipped.plusHours(1))
    private val transient = SellerCancel(false, shipped.plusHours(1))

    private fun run(from: OrderStatus, cancel: SellerCancel, guard: Boolean = false): Pair<Outcome, OrderStatus> {
        val repo = InMemoryOrderRepository()
        val id = UUID.randomUUID()
        repo.add(Order(id, from, shipped))
        val outcome = CancelOrderUseCase(repo, CancelRecorder(repo, guard)).handle(id, cancel)
        return outcome to repo.findById(id)!!.status
    }

    private val permanentRows = mapOf(
        OrderStatus.PENDING to OrderStatus.CANCELED, OrderStatus.AWAITING_PAYMENT to OrderStatus.CANCELED,
        OrderStatus.PAYMENT_STARTED to OrderStatus.CANCELED, OrderStatus.PAYMENT_RECEIVED to OrderStatus.CANCELED,
        OrderStatus.PAYMENT_SETTLED to OrderStatus.CANCELED, OrderStatus.CONFIRMED to OrderStatus.CANCELED,
        OrderStatus.CANCELING to OrderStatus.CANCELED, OrderStatus.ERROR to OrderStatus.CANCELED,
        OrderStatus.FAILED to OrderStatus.CANCELED, OrderStatus.SHIPPED to OrderStatus.CANCELED_AFTER_SHIPMENT,
    )

    private val transientRows = mapOf(
        OrderStatus.PENDING to OrderStatus.CANCELING, OrderStatus.AWAITING_PAYMENT to OrderStatus.CANCELING,
        OrderStatus.PAYMENT_STARTED to OrderStatus.CANCELING, OrderStatus.PAYMENT_RECEIVED to OrderStatus.CANCELING,
        OrderStatus.PAYMENT_SETTLED to OrderStatus.CANCELING, OrderStatus.CONFIRMED to OrderStatus.CANCELING,
        OrderStatus.SHIPPED to OrderStatus.CANCELED_AFTER_SHIPMENT,
    )

    @Test fun tablesHaveExactlyTheirRows() {
        assertEquals(permanentRows, OrderCancelTransitions.PERMANENT)
        assertEquals(transientRows, OrderCancelTransitions.TRANSIENT)
        assertEquals(2, OrderCancelTransitions.MAX_ATTEMPTS)
        assertEquals(12, OrderStatus.entries.size)
    }

    @Test fun permanentRowsAreWritten() {
        for ((from, to) in permanentRows) {
            assertEquals(Outcome.WRITTEN to to, run(from, permanent), "permanent from $from")
        }
    }

    @Test fun transientRowsAreWritten() {
        for ((from, to) in transientRows) {
            assertEquals(Outcome.WRITTEN to to, run(from, transient), "transient from $from")
            assertEquals(Outcome.WRITTEN to to, run(from, transient, guard = true), "guarded transient from $from")
        }
    }

    @Test fun rowsWithoutATransitionWriteNothing() {
        for (from in OrderStatus.entries.filter { it !in permanentRows }) {
            assertEquals(Outcome.NOTHING_TO_WRITE to from, run(from, permanent), "permanent from $from")
        }
        for (from in OrderStatus.entries.filter { it !in transientRows }) {
            assertEquals(Outcome.NOTHING_TO_WRITE to from, run(from, transient), "transient from $from")
        }
    }

    @Test fun afterShipmentRule() {
        val late = SellerCancel(false, shipped.plusSeconds(1))
        val atTheInstant = SellerCancel(false, shipped)
        val early = SellerCancel(false, shipped.minusSeconds(1))
        val unknown = SellerCancel(false, null)
        assertEquals(Outcome.WRITTEN to OrderStatus.CANCELED_AFTER_SHIPMENT, run(OrderStatus.SHIPPED, late))
        assertEquals(Outcome.WRITTEN to OrderStatus.CANCELED_AFTER_SHIPMENT, run(OrderStatus.SHIPPED, atTheInstant))
        assertEquals(Outcome.NOTHING_TO_WRITE to OrderStatus.SHIPPED, run(OrderStatus.SHIPPED, early))
        assertEquals(Outcome.NOTHING_TO_WRITE to OrderStatus.SHIPPED, run(OrderStatus.SHIPPED, unknown))
        assertEquals(Outcome.NOTHING_TO_WRITE to OrderStatus.SHIPPED, run(OrderStatus.SHIPPED, SellerCancel(true, null)))
    }

    @Test fun canceledStaysUnderAPermanentCancel() {
        for (s in OrderCancelTransitions.FINAL_STATUSES) {
            assertEquals(Outcome.NOTHING_TO_WRITE to s, run(s, permanent), "permanent over $s")
            assertEquals(Outcome.NOTHING_TO_WRITE to s, run(s, transient), "transient over $s")
        }
    }

    @Test fun conditionalWriteLosingTheRaceRetriesWithTheFreshRow() {
        val repo = InMemoryOrderRepository()
        val id = UUID.randomUUID()
        val stale = Order(id, OrderStatus.PENDING, shipped)
        repo.add(stale.copy(status = OrderStatus.ERROR))
        val recorder = CancelRecorder(repo, guardTransient = false)
        assertEquals(Outcome.WRITTEN, recorder.record(stale, permanent))
        assertEquals(OrderStatus.CANCELED, repo.findById(id)!!.status)
    }

    @Test fun snapshotRestoreRoundTrips() {
        val repo = InMemoryOrderRepository()
        val id = UUID.randomUUID()
        repo.add(Order(id, OrderStatus.PENDING, null))
        val s = repo.snapshot()
        repo.update(id, OrderStatus.FAILED)
        repo.restore(s)
        assertEquals(OrderStatus.PENDING, repo.findById(id)!!.status)
    }

    private fun writer(conditional: Boolean, overtakenBy: OrderStatus?): Pair<OrderLifecycleWriter.Move, OrderStatus> {
        val inner = InMemoryOrderRepository()
        val id = UUID.randomUUID()
        inner.add(Order(id, OrderStatus.CONFIRMED, shipped))
        // another writer lands between the read and the write
        val racing = object : OrderRepository by inner {
            override fun findById(id: UUID): Order? = inner.findById(id).also { if (overtakenBy != null) inner.update(id, overtakenBy) }
        }
        val moved = OrderLifecycleWriter(racing, conditional).move(id, setOf(OrderStatus.CONFIRMED), OrderStatus.SHIPPED)
        return moved to inner.findById(id)!!.status
    }

    @Test fun theLifecycleWriterWritesWhateverTheRowHoldsUnlessConditional() {
        assertEquals(OrderLifecycleWriter.Move.WRITTEN to OrderStatus.SHIPPED, writer(conditional = false, overtakenBy = null))
        assertEquals(OrderLifecycleWriter.Move.WRITTEN to OrderStatus.SHIPPED, writer(conditional = true, overtakenBy = null))
        assertEquals(OrderLifecycleWriter.Move.WRITTEN to OrderStatus.SHIPPED, writer(conditional = false, overtakenBy = OrderStatus.CANCELED)) // overwrites the canceled order
        assertEquals(OrderLifecycleWriter.Move.LOST_RACE to OrderStatus.CANCELED, writer(conditional = true, overtakenBy = OrderStatus.CANCELED))
    }

    @Test fun theLifecycleWriterDoesNotMoveARowOutsideItsSourceStatuses() {
        val repo = InMemoryOrderRepository()
        val id = UUID.randomUUID()
        repo.add(Order(id, OrderStatus.CANCELED, shipped))
        assertEquals(OrderLifecycleWriter.Move.REFUSED, OrderLifecycleWriter(repo, false).move(id, setOf(OrderStatus.CONFIRMED), OrderStatus.SHIPPED))
        assertEquals(OrderStatus.CANCELED, repo.findById(id)!!.status)
    }
}
