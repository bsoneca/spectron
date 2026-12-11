package standin.signup

import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ContactCheckTest {
    private class World(rules: Rules) {
        var hour = 0L
        val requests = InMemorySignupRepository()
        val checks = InMemoryContactCheckRepository(hour = { hour })
        val port = InMemoryVerificationPort()
        val start = StartCheckUseCase(requests, checks, port, rules)
        val handle = HandleVerdictUseCase(checks)

        fun request(contact: String = "c-0001", skip: Boolean = false): UUID =
            UUID.randomUUID().also { requests.add(Signup(it, contact, skip)) }

        fun approve(r: UUID) {
            val c = checks.findBySignupId(r)!!
            handle.handle(c.verificationId!!, r.toString(), VerificationStatus.APPROVED)
        }
    }

    @Test fun happyPath() {
        val w = World(Rules.V1)
        val r = w.request()
        val c = w.start.execute(r)
        assertEquals(ContactCheckStatus.PENDING, c.status)
        assertEquals("v1", c.verificationId)
        w.approve(r)
        assertEquals(ContactCheckStatus.COMPLETED, w.checks.findBySignupId(r)!!.status)
    }

    @Test fun denied() {
        val w = World(Rules.V1)
        val r = w.request()
        w.start.execute(r)
        w.handle.handle("v1", r.toString(), VerificationStatus.DENIED)
        assertEquals(ContactCheckStatus.DENIED, w.checks.findBySignupId(r)!!.status)
    }

    @Test fun verdictMovesOnlyPending() {
        val w = World(Rules.V1)
        val r = w.request()
        w.start.execute(r)
        w.approve(r)
        w.handle.handle("v1", r.toString(), VerificationStatus.DENIED)
        assertEquals(ContactCheckStatus.COMPLETED, w.checks.findBySignupId(r)!!.status)
    }

    @Test fun verdictWithOtherReferenceIsDeclined() {
        val w = World(Rules.V1)
        val r = w.request()
        w.start.execute(r)
        w.handle.handle("v1", UUID.randomUUID().toString(), VerificationStatus.APPROVED)
        assertEquals(ContactCheckStatus.PENDING, w.checks.findBySignupId(r)!!.status)
    }

    @Test fun skipTrusted() {
        val w = World(Rules.V1)
        val c = w.start.execute(w.request(skip = true))
        assertEquals(ContactCheckStatus.COMPLETED, c.status)
        assertEquals(ContactCheckWhy.SKIPPED_TRUSTED, c.why)
        assertEquals(0, w.port.calls.size)
    }

    @Test fun reuseWithinWindow() {
        val w = World(Rules.V1)
        val a = w.request()
        val first = w.start.execute(a)
        w.approve(a)
        w.hour = 5
        val second = w.start.execute(w.request())
        assertEquals(ContactCheckWhy.REUSED, second.why)
        assertEquals(first.id, second.reusedFromId)
        assertEquals(1, w.port.calls.size)
    }

    @Test fun noReuseOutsideWindow() {
        val w = World(Rules.V1)
        val a = w.request()
        w.start.execute(a)
        w.approve(a)
        w.hour = 24
        val second = w.start.execute(w.request())
        assertEquals(ContactCheckWhy.VERIFICATION, second.why)
        assertEquals(2, w.port.calls.size)
    }

    @Test fun reuseOfReuseKeepsTheWindowOpen() {
        val w = World(Rules.V1)
        val a = w.request()
        w.start.execute(a)
        w.approve(a)
        w.hour = 20
        val b = w.start.execute(w.request())
        w.hour = 40
        val c = w.start.execute(w.request())
        assertEquals(ContactCheckWhy.REUSED, c.why)
        assertEquals(b.id, c.reusedFromId)
        assertEquals(1, w.port.calls.size)
    }

    @Test fun pendingCheckIsNotReusable() {
        val w = World(Rules.V1)
        w.start.execute(w.request())
        val second = w.start.execute(w.request())
        assertEquals(ContactCheckWhy.VERIFICATION, second.why)
    }

    @Test fun secondStartIsIdempotent() {
        val w = World(Rules.V1)
        val r = w.request()
        val a = w.start.execute(r)
        val b = w.start.execute(r)
        assertEquals(a, b)
        assertEquals(1, w.port.calls.size)
    }

    @Test fun unknownRequest() {
        val w = World(Rules.V1)
        assertFailsWith<SignupNotFoundException> { w.start.execute(UUID.randomUUID()) }
    }

    @Test fun v2NeverSkipsOrReuses() {
        val w = World(Rules.V2_FIXED)
        val skipper = w.request(skip = true)
        val c = w.start.execute(skipper)
        assertEquals(ContactCheckStatus.PENDING, c.status)
        assertEquals("v1", w.checks.findBySignupId(skipper)!!.verificationId)
        w.approve(skipper)
        val second = w.start.execute(w.request())
        assertEquals(ContactCheckWhy.VERIFICATION, second.why)
        assertEquals(ContactCheckStatus.PENDING, second.status)
        assertEquals(2, w.port.calls.size)
        assertNull(second.reusedFromId)
    }

    @Test fun v2SecondStartIsIdempotent() {
        val w = World(Rules.V2_FIXED)
        val r = w.request()
        val a = w.start.execute(r)
        val b = w.start.execute(r)
        assertEquals(a.id, b.id)
        assertEquals(1, w.port.calls.size)
    }

    @Test fun snapshotRestoreRoundTrips() {
        val w = World(Rules.V1)
        val s = w.checks.snapshot()
        val p = w.port.snapshot()
        w.start.execute(w.request())
        w.checks.restore(s)
        w.port.restore(p)
        assertEquals(0, w.checks.checks.size)
        assertEquals(0, w.port.calls.size)
    }

    private class FailingPort : VerificationPort {
        var failing = true
        val real = InMemoryVerificationPort()
        override fun dispatchCode(contact: String, reference: String, idempotencyKey: String?): String =
            if (failing) throw IllegalStateException("provider down") else real.dispatchCode(contact, reference, idempotencyKey)
        override fun findByReference(reference: String): String? = real.findByReference(reference)
    }

    @Test fun aFailedSendKeepsTheClaimUnlessCompensated() {
        for ((rules, kept) in listOf(Rules.V2_FIXED to 1, Rules.V2_FIXED2 to 0)) {
            val requests = InMemorySignupRepository()
            val checks = InMemoryContactCheckRepository(hour = { 0 })
            val port = FailingPort()
            val id = UUID.randomUUID().also { requests.add(Signup(it, "c-0001", false)) }
            assertFailsWith<VerificationUnavailableException> { StartCheckUseCase(requests, checks, port, rules).execute(id) }
            assertEquals(kept, checks.checks.size, "claims left with $rules")
            port.failing = false
            StartCheckUseCase(requests, checks, port, rules).execute(id)
            assertEquals(if (kept == 1) 0 else 1, port.real.calls.size, "codes sent on the retry with $rules")
        }
    }

    /** A provider that never answers until its caller gives up on it (interrupts the thread). */
    private class HangingPort : VerificationPort {
        @Volatile var interrupted = false
        override fun dispatchCode(contact: String, reference: String, idempotencyKey: String?): String {
            try { Thread.sleep(60_000) } catch (e: InterruptedException) { interrupted = true; throw e }
            return "unreachable"
        }
        override fun findByReference(reference: String): String? = null
    }

    @Test fun aSendThatDoesNotAnswerWithinItsDeadlineIsGivenUpAndTheClaimIsKeptOnlyWhenAsked() {
        for ((rules, kept) in listOf(Rules.V2_FIXED4 to 0, Rules.V2_KEEPCLAIM to 1)) {
            val requests = InMemorySignupRepository()
            val checks = InMemoryContactCheckRepository(hour = { 0 })
            val port = HangingPort()
            val id = UUID.randomUUID().also { requests.add(Signup(it, "c-0001", false)) }
            val e = assertFailsWith<VerificationUnavailableException> { StartCheckUseCase(requests, checks, port, rules).execute(id) }
            assertTrue(e.cause is SendTimedOut, "cause with $rules: ${e.cause}")
            assertEquals(kept, checks.checks.size, "claims left with $rules")
            for (i in 1..100) { if (port.interrupted) break; Thread.sleep(10) }
            assertTrue(port.interrupted, "the send was cancelled with $rules")
        }
    }

    @Test fun aVerdictBeforeTheVerificationIdIsAttachedIsKeptOnlyWhenLookedUpByReference() {
        for ((byReference, status) in listOf(false to ContactCheckStatus.PENDING, true to ContactCheckStatus.COMPLETED)) {
            val w = World(Rules.V2_FIXED)
            val r = w.request()
            val claimed = w.checks.save(ContactCheck(UUID.randomUUID(), r, "c-0001", ContactCheckStatus.PENDING, ContactCheckWhy.VERIFICATION, null, null, java.time.Instant.EPOCH))
            val id = w.port.dispatchCode("c-0001", r.toString())
            HandleVerdictUseCase(w.checks, byReference).handle(id, r.toString(), VerificationStatus.APPROVED)
            w.checks.linkCodeReference(claimed.id, id)
            assertEquals(status, w.checks.findBySignupId(r)!!.status, "byReference=$byReference")
        }
    }
}
