"""A stand-in for an order service's cancellation, in Python asyncio, written for this repository (not taken from any service).

A cancel resolves its target status from the order's status and writes it. In the v1 code (`guard_transient=False`) the transient
target `canceling` is written with `update`, which has no expected status and so can overwrite another writer's move.
The repository has two kinds of write: `cancel` writes only where the row's status is the expected one; `update` writes whatever
the row holds.

Call order of record: up to MAX_ATTEMPTS times: target_status(current) (no target: NOTHING_TO_WRITE), then persist: target
CANCELING is written with repository.update (no expected status: the defect, always "written"), any other target with
repository.cancel(expected_status=status read); not written: retry with the row it returned; after the last attempt LOST_RACE.
The use case reads the order first. Every repository method is a coroutine: that is how the code reaches the outside.
"""
from __future__ import annotations

import asyncio
import dataclasses
from datetime import datetime
from typing import Dict, Optional

PENDING, AWAITING_PAYMENT, PAYMENT_STARTED, PAYMENT_RECEIVED, PAYMENT_SETTLED, CONFIRMED = (
    "pending", "awaiting_payment", "payment_started", "payment_received", "payment_settled", "confirmed")
SHIPPED, CANCELING, CANCELED, CANCELED_AFTER_SHIPMENT, ERROR, FAILED = (
    "shipped", "canceling", "canceled", "canceled_after_shipment", "error", "failed")

WRITTEN, NOTHING_TO_WRITE, LOST_RACE = "WRITTEN", "NOTHING_TO_WRITE", "LOST_RACE"
MAX_ATTEMPTS = 2

BEFORE_SHIPMENT = [PENDING, AWAITING_PAYMENT, PAYMENT_STARTED, PAYMENT_RECEIVED, PAYMENT_SETTLED, CONFIRMED]
PERMANENT = dict([(s, CANCELED) for s in BEFORE_SHIPMENT] +
                 [(CANCELING, CANCELED), (ERROR, CANCELED), (FAILED, CANCELED), (SHIPPED, CANCELED_AFTER_SHIPMENT)])
TRANSIENT = dict([(s, CANCELING) for s in BEFORE_SHIPMENT] + [(SHIPPED, CANCELED_AFTER_SHIPMENT)])


@dataclasses.dataclass(frozen=True)
class Order:
    id: int
    status: str
    shipped_at: Optional[datetime]
    canceled_late_at: Optional[datetime] = None


@dataclasses.dataclass(frozen=True)
class SellerCancel:
    is_permanent: bool
    canceled_at: Optional[datetime]


@dataclasses.dataclass(frozen=True)
class CancelResult:
    order: Order
    written: bool


class OrderNotFoundException(Exception):
    def __init__(self):
        Exception.__init__(self, "order not found")


def target_status(order, cancel):
    """The table's target; for a shipped order only when the cancel is known to be at or after the shipment."""
    target = (PERMANENT if cancel.is_permanent else TRANSIENT).get(order.status)
    if target is None:
        return None
    if target == CANCELED_AFTER_SHIPMENT and not _is_after_shipment(order, cancel):
        return None
    return target


def _is_after_shipment(order, cancel):
    if cancel.canceled_at is None or order.shipped_at is None:
        return False
    return cancel.canceled_at >= order.shipped_at


async def _within(deadline, call):
    """The call, given up (cancelled) when it has not answered within `deadline` seconds; no deadline: waited for as long as it takes."""
    if deadline is None:
        return await call
    return await asyncio.wait_for(call, deadline)


class CancelRecorder:
    def __init__(self, repository, guard_transient, deadline=None):
        self.deadline = deadline
        self.repository = repository
        self.guard_transient = guard_transient  # False: the v1 code; True: the conditional `cancel` for CANCELING too

    async def record(self, order, cancel):
        current = order
        for _ in range(MAX_ATTEMPTS):
            target = target_status(current, cancel)
            if target is None:
                return NOTHING_TO_WRITE
            result = await self._persist(current, target, cancel)
            if result.written:
                return WRITTEN
            current = result.order
        return LOST_RACE

    async def _persist(self, order, target, cancel):
        if target == CANCELING and not self.guard_transient:
            return CancelResult(await _within(self.deadline, self.repository.update(order.id, CANCELING)), True)
        late = cancel.canceled_at if target == CANCELED_AFTER_SHIPMENT else None
        return await _within(self.deadline, self.repository.cancel(order.id, order.status, target, late))


class CancelOrderUseCase:
    def __init__(self, repository, recorder, deadline=None):
        self.deadline = deadline
        self.repository = repository
        self.recorder = recorder

    async def handle(self, order_id, cancel):
        order = await _within(self.deadline, self.repository.findById(order_id))
        if order is None:
            raise OrderNotFoundException()
        return await self.recorder.record(order, cancel)


class InMemoryOrderRepository:
    """Stand-in storage for the order table."""

    def __init__(self):
        self.rows: Dict[int, Order] = {}

    def add(self, order):
        self.rows[order.id] = order

    def snapshot(self):
        return dict(self.rows)

    def restore(self, snap):
        self.rows = dict(snap)

    async def findById(self, id):
        return self.rows.get(id)

    async def update(self, id, status):
        """Writes whatever the row holds: no expected status."""
        row = self.rows.get(id)
        if row is None:
            raise OrderNotFoundException()
        self.rows[id] = dataclasses.replace(row, status=status)
        return self.rows[id]

    async def cancel(self, id, expected_status, status, canceled_late_at=None):
        """Writes only where the row's status is `expected_status`; otherwise returns the row as it is, not written."""
        row = self.rows.get(id)
        if row is None:
            raise OrderNotFoundException()
        if row.status != expected_status:
            return CancelResult(row, False)
        self.rows[id] = dataclasses.replace(row, status=status, canceled_late_at=canceled_late_at or row.canceled_late_at)
        return CancelResult(self.rows[id], True)

    async def compareAndSet(self, id, expected, status):
        """Writes only where the row's status is still `expected`."""
        return await self.cancel(id, expected, status)


class OrderLifecycleWriter:
    """Another writer of the order's status (the payment and shipping code): it reads the row, checks the status it may move from,
    then writes. `conditional` False writes with `update` (whatever the row holds by then); True with `compareAndSet`."""

    WRITTEN, REFUSED, LOST_RACE = "WRITTEN", "REFUSED", "LOST_RACE"

    def __init__(self, repository, conditional):
        self.repository = repository
        self.conditional = conditional

    async def move(self, id, sources, to):
        read = await self.repository.findById(id)
        if read is None:
            raise OrderNotFoundException()
        if read.status not in sources:
            return self.REFUSED
        if not self.conditional:
            await self.repository.update(id, to)
            return self.WRITTEN
        result = await self.repository.compareAndSet(id, read.status, to)
        return self.WRITTEN if result.written else self.LOST_RACE


class HoppingOrderRepository:
    """The same storage behind a port that really suspends: every call yields to the event loop before it runs, as a driver
    that answers on its own schedule does. Without it a call runs and returns without the caller ever being suspended."""

    def __init__(self, inner):
        self.inner = inner

    async def findById(self, id):
        await asyncio.sleep(0)
        return await self.inner.findById(id)

    async def update(self, id, status):
        await asyncio.sleep(0)
        return await self.inner.update(id, status)

    async def cancel(self, id, expected_status, status, canceled_late_at=None):
        await asyncio.sleep(0)
        return await self.inner.cancel(id, expected_status, status, canceled_late_at)
