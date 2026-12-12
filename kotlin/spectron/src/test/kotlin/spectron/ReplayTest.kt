package spectron

import spectron.adapters.CancelAdapter
import spectron.adapters.EnvWriter
import spectron.adapters.SignupAdapter
import spectron.kernel.Cmd
import spectron.kernel.Program
import standin.signup.Rules
import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

// One end-to-end test per cheap row of the verdict table. The working directory is the repository root.
class ReplayTest {
    private val bounds = ReplayBounds(depth = 99, prefix = 3, suffix = 2)
    private fun replay(adapter: Adapter, spec: String, exclude: Map<String, Set<String>> = emptyMap(), all: Boolean = false, faults: Map<String, FaultRule> = emptyMap(), reactions: List<Reaction> = emptyList(), aborts: Set<String> = emptySet(), hangMs: Long = 2000) =
        Replay(Program.load(Path.of(spec)), adapter, exclude, bounds, all, scheduler = Scheduler(hangMs), faultRules = faults, reactions = reactions, aborts = aborts)

    private val v2 = "flows/signup/v2.json"
    private val startFails = mapOf("VerificationPort.dispatchCode" to FaultRule(FaultRule.After.RETRYABLE))
    private val startLoses = mapOf("VerificationPort.dispatchCode" to FaultRule(FaultRule.After.RETRYABLE, lost = true))
    private val startLate = mapOf("VerificationPort.dispatchCode" to FaultRule(FaultRule.After.RETRYABLE, lost = true, late = true))
    private val startStalls = mapOf("VerificationPort.dispatchCode" to FaultRule(FaultRule.After.RETRYABLE, lost = true, late = true, stall = true))
    private val verifyAnswersSend = listOf(Reaction("send_code", "verify"))

    private fun text(r: Replay, mode: String, f: Failure?) = ReplayReport.text(r, mode, "spec", f)

    @Test fun cancelV1ConformsSequentially() = assertNull(replay(CancelAdapter("cancel-v1", false), "flows/cancel/cancel.json").sequential())

    @Test fun cancelFixedConformsSequentiallyAndInterleaved() {
        assertNull(replay(CancelAdapter("cancel-fixed", true), "flows/cancel/cancel.json").sequential())
        assertNull(replay(CancelAdapter("cancel-fixed", true), "flows/cancel/cancel.json").interleaved())
    }

    @Test fun cancelV1LosesACanceledOrderToCancelingWhenInterleaved() {
        val r = replay(CancelAdapter("cancel-v1", false), "flows/cancel/cancel.json", all = true)
        val f = assertIs<InterFailure>(r.interleaved())
        val t = text(r, "inter", f)
        assertEquals(PairKind.NO_SERIAL_ORDER, f.kind)
        assertTrue("order/1.state: specification canceled, code canceling" in t, t)
        assertTrue("A was parked before its 2nd outside call (OrderRepository.update)" in t, t)
        assertTrue("env order/1 to_shipped: specification refused, code applied" in t, t)
    }

    @Test fun signupV1AgainstV2FailsAtTwoCommands() {
        val r = replay(SignupAdapter("signup-v1", Rules.V1), "flows/signup/v2.json")
        val f = assertIs<SeqFailure>(r.sequential())
        assertEquals(2, f.path.size)
        assertTrue("contact_check/1.state: specification code_sent, code completed" in text(r, "seq", f))
    }

    @Test fun signupV1InterleavedSendsTwoCodesForOneRequest() {
        val r = replay(SignupAdapter("signup-v1", Rules.V1), "flows/signup/v1.json", aborts = setOf("check_contact"))
        val f = assertIs<InterFailure>(r.interleaved())
        val t = text(r, "inter", f)
        assertTrue("Difference: outbox contact_check/1 send_code: specification 1, code 2" in t, t)
        assertTrue("code replies: A aborted (DuplicateKeyException" in t, t)
        // the same give-up, not declared, is a difference of its own
        val undeclared = replay(SignupAdapter("signup-v1", Rules.V1), "flows/signup/v1.json")
        assertTrue("the command check_contact gave up" in text(undeclared, "inter", undeclared.interleaved()), "undeclared")
    }

    @Test fun signupFixedConformsInterleaved() = assertNull(replay(SignupAdapter("signup-fixed", Rules.V2_FIXED), "flows/signup/v2.json").interleaved())

    @Test fun theCorrectedRulesWithoutTheClaimBeforeTheSendStillSendTwoCodes() {
        val mutant = SignupAdapter("no-claim", Rules(skipTrusted = false, reuse = false, claimBeforeSend = false))
        val r = replay(mutant, "flows/signup/v2.json")
        assertNull(r.sequential())
        assertNotNull(r.interleaved())
    }

    @Test fun anExclusionTheProgramNamesIsRefused() {
        val p = "flows/signup/v1.json"
        val e1 = assertFailsWith<ReplayError> { replay(SignupAdapter("x", Rules.V1), p, mapOf("contact_check" to setOf("created_at"))) }
        assertTrue("named by read recent_completed" in e1.message!!, e1.message)
        val e2 = assertFailsWith<ReplayError> { replay(SignupAdapter("x", Rules.V1), p, mapOf("contact_check" to setOf("contact"))) }
        assertTrue("named by action startCheck" in e2.message!!, e2.message)
        val e3 = assertFailsWith<ReplayError> { replay(SignupAdapter("x", Rules.V1), p, mapOf("contact_check" to setOf("reused_from"))) }
        assertTrue("action noteReuse" in e3.message!!, e3.message)
        assertFailsWith<ReplayError> { replay(SignupAdapter("x", Rules.V1), p, mapOf("contact_check" to setOf("nope"))) }
        assertFailsWith<ReplayError> { replay(SignupAdapter("x", Rules.V1), p, mapOf("nothing" to setOf("id"))) }
    }

    @Test fun anExclusionNoPartOfTheProgramNamesIsHonoured() {
        // the order's `id` is its key: no read, guard, action or property names it, so it may be left out of the comparison
        assertNull(replay(CancelAdapter("cancel-v1", false), "flows/cancel/cancel.json", mapOf("order" to setOf("id"))).sequential())
    }

    @Test fun anExceptionTheAdapterDoesNotDeclareIsACrashNotALegalAbort() {
        val cancel = CancelAdapter("cancel-v1", false)
        // no order 5 exists: the use case throws OrderNotFoundException, which is not Outcome.LOST_RACE
        assertIs<Reply.Crashed>(cancel.apply(Cmd.Send("order", 5, "cancel", mapOf("permanent" to true)), 0, "before", Points.NONE))
        val signup = SignupAdapter("signup-v1", Rules.V1)
        assertIs<Reply.Crashed>(signup.apply(Cmd.Send("signup", 5, "check_contact"), 0, "", Points.NONE))
        // the unique key refusing a second check is the declared give-up
        signup.apply(Cmd.Create("signup", 1, mapOf("contact" to 7L, "trusted" to false)), 0, "", Points.NONE)
        assertIs<Reply.Applied>(signup.apply(Cmd.Send("signup", 1, "check_contact"), 0, "", Points.NONE))
    }

    /** Delegates to the cancel adapter; its sends crash (when `crash`) or make a different number of outside calls each time. */
    private class Odd(private val crash: Boolean) : Adapter by CancelAdapter("odd", true) {
        private val inner = CancelAdapter("odd", true)
        private var sends = 0
        override fun reset() = inner.reset()
        override fun snapshot() = inner.snapshot()
        override fun restore(s: Any) = inner.restore(s)
        override fun observe() = inner.observe()
        override fun fingerprint() = inner.fingerprint()
        override fun variants(cmd: Cmd) = inner.variants(cmd)
        override fun apply(cmd: Cmd, now: Int, variant: String, points: Points): Reply {
            if (cmd is Cmd.Send) {
                if (crash) return Reply.Crashed("boom")
                if (sends++ == 0) points.point("Odd.call") // only the first send (the dry run) makes the call
            }
            return inner.apply(cmd, now, variant, points)
        }
    }

    @Test fun aCrashIsADifferenceSequentiallyAndInterleaved() {
        val seq = replay(Odd(crash = true), "flows/cancel/cancel.json")
        val sf = assertIs<SeqFailure>(seq.sequential())
        assertTrue("code crashed (boom)" in text(seq, "seq", sf), text(seq, "seq", sf))
        val inter = replay(Odd(crash = true), "flows/cancel/cancel.json")
        assertNotNull(inter.interleaved())
    }

    @Test fun aCommandThatMakesFewerCallsThanItsDryRunIsAToolError() {
        val e = assertFailsWith<ReplayError> { replay(Odd(crash = false), "flows/cancel/cancel.json").interleaved() }
        assertTrue("fewer outside calls than in its dry run" in e.message!!, e.message)
    }

    @Test fun aVerdictBetweenTheSendAndTheAttachIsFoundByTheReactionPairOnly() {
        // without the reaction the corrected stand-in conforms (the verify is not enabled before the check exists)
        assertNull(replay(SignupAdapter("signup-fixed", Rules.V2_FIXED), v2).interleaved())
        val r = replay(SignupAdapter("signup-fixed", Rules.V2_FIXED), v2, reactions = verifyAnswersSend)
        val f = assertIs<InterFailure>(r.interleaved())
        val t = text(r, "inter", f)
        assertEquals("send_code", f.reaction)
        assertEquals(5, f.k)
        assertEquals("ContactCheckRepository.linkCodeReference", f.parkedAt)
        assertTrue("B answers A's effect send_code, so only the order A;B is serial" in t, t)
        assertTrue("serial order A;B predicts" in t && "serial order B;A predicts" !in t, t)
        assertTrue("serial order A;B predicts: A applied, B applied" in t && "! contact_check/1 denied" in t && "contact_check/1 code_sent" in t, t)
        assertTrue("Difference: B: specification applied, code refused (no pending verification)" in t, t)
        assertTrue(r.stats.reactionRuns > 0)
    }

    @Test fun reactionPairsRunOnlyAtThePointsAfterTheEffect() {
        val r = replay(SignupAdapter("signup-fixed2", Rules.V2_FIXED2), v2, reactions = verifyAnswersSend)
        assertNull(r.interleaved())
        // A = check_contact makes 5 calls and has sent the code before the 5th only: one run per reaction pair
        assertTrue(r.stats.reactionPairs > 0)
        assertEquals(r.stats.reactionPairs, r.stats.reactionRuns)
        assertTrue("; reaction pairs: ${r.stats.reactionPairs}, as ${r.stats.reactionRuns} runs" in text(r, "inter", null))
    }

    @Test fun theCorrectedSignupStandInConformsInterleavedAndUnderFaults() {
        val fixed2 = { SignupAdapter("signup-fixed2", Rules.V2_FIXED2) }
        assertNull(replay(fixed2(), v2, reactions = verifyAnswersSend).interleaved())
        assertNull(replay(fixed2(), v2, faults = startFails).faults())
        assertNull(replay(fixed2(), v2).sequential())
    }

    @Test fun aFailedSendLeavesAPendingCheckWithNoCodeInTheFirstCorrectedStandIn() {
        val r = replay(SignupAdapter("signup-fixed", Rules.V2_FIXED), v2, faults = startFails)
        val f = assertIs<FaultFailure>(r.faults())
        val t = text(r, "fault", f)
        assertTrue("(VerificationPort.dispatchCode) failed before it reached the outside (injected)" in t, t)
        assertTrue("Difference: outbox contact_check/1 send_code: specification 1, code 0" in t, t)
        assertEquals(0, f.observed.outbox.values.sum())
        assertEquals(1, f.expected.outbox.values.sum())
    }

    @Test fun aSendWhoseAnswerWasLostIsSentAgainOnRetryByTheCorrectedStandInThatTakesBackItsClaim() {
        // a failed send passes it (the claim is taken back and nothing was sent); a lost answer does not: the code was sent, and the retry sends a second
        assertNull(replay(SignupAdapter("signup-fixed2", Rules.V2_FIXED2), v2, faults = startFails).faults())
        val r = replay(SignupAdapter("signup-fixed2", Rules.V2_FIXED2), v2, faults = startLoses)
        val f = assertIs<FaultFailure>(r.faults())
        assertTrue(f.lost)
        val t = text(r, "fault", f)
        assertTrue("(VerificationPort.dispatchCode) took effect, and its answer was lost (injected)" in t, t)
        assertTrue("must hold after (check.cue faults): lost: retryable" in t, t)
        assertTrue("retry reply: applied" in t, t)
        assertTrue("Difference: outbox contact_check/1 send_code: specification 1, code 2" in t, t)
    }

    @Test fun aSendKeyedByItsRequestIsNotSentAgainAfterALostAnswer() {
        val r = replay(SignupAdapter("signup-fixed3", Rules.V2_FIXED3), v2, faults = startLoses)
        assertNull(r.faults())
        assertTrue(r.stats.lost > 0 && r.stats.lostTold.contains("VerificationPort.dispatchCode"))
        val t = text(r, "fault", null)
        assertTrue("faults injected: ${r.stats.faults}; lost responses injected: ${r.stats.lost}; retries: ${r.stats.retries}\n" in t, t)
    }

    @Test fun aCodeThatLooksUpAFailedSendKeepsALostAnswerButNotASendStillInFlight() {
        val lookup = { SignupAdapter("signup-lookup", Rules.V2_LOOKUP) }
        assertNull(replay(lookup(), v2, faults = startFails).faults())
        assertNull(replay(lookup(), v2, faults = startLoses).faults()) // the look-up finds the code that was sent
        val r = replay(lookup(), v2, faults = startLate)
        val f = assertIs<FaultFailure>(r.faults())
        assertTrue(f.late && !f.lost)
        val t = text(r, "fault", f)
        assertTrue("(VerificationPort.dispatchCode) timed out before it took effect, and took effect after the command (injected)" in t, t)
        assertTrue("must hold after (check.cue faults): late: retryable" in t, t)
        assertTrue("retry reply: applied" in t, t)
        assertTrue("Difference: outbox contact_check/1 send_code: specification 1, code 2" in t, t)
    }

    @Test fun aSendKeyedByItsRequestConformsUnderALostAnswerAndALateEffect() {
        val r = replay(SignupAdapter("signup-fixed3", Rules.V2_FIXED3), v2, faults = startLate)
        assertNull(r.faults())
        assertTrue(r.stats.late > 0 && r.stats.lateTold.contains("VerificationPort.dispatchCode") && r.stats.lost > 0)
        val t = text(r, "fault", null)
        assertTrue("faults injected: ${r.stats.faults}; lost responses injected: ${r.stats.lost}; late effects injected: ${r.stats.late}; retries: ${r.stats.retries}\n" in t, t)
    }

    @Test fun aSendWithNoDeadlineOfItsOwnIsAStallAndEveryOtherFaultConforms() {
        val fixed3 = { SignupAdapter("signup-fixed3", Rules.V2_FIXED3) }
        assertNull(replay(fixed3(), v2, faults = startLate).faults()) // fail, lose and late conform
        val r = replay(fixed3(), v2, faults = startStalls, hangMs = 200)
        val f = assertIs<FaultFailure>(r.faults())
        assertEquals("hung", f.stall)
        val t = text(r, "fault", f)
        assertTrue("(VerificationPort.dispatchCode) never answered (injected: the call stalled)" in t, t)
        assertTrue("STALL: the code did not give up on the call within 200 ms (--hang-ms)" in t, t)
        assertTrue("must hold (check.cue faults): stall (the code gives up on a call that never answers by a deadline of its own)" in t, t)
        assertTrue("code reply" !in t && "Difference" !in t, t)
    }

    @Test fun aSendDeadlineThatKeepsTheClaimLeavesAPendingCheckWithNoCode() {
        val r = replay(SignupAdapter("signup-keepclaim", Rules.V2_KEEPCLAIM), v2, faults = startStalls, hangMs = 500)
        val f = assertIs<FaultFailure>(r.faults())
        assertEquals("cancelled", f.stall)
        val t = text(r, "fault", f)
        assertTrue("never answered (injected: the call stalled), and the code gave up on it by its own deadline: it cancelled the call" in t, t)
        assertTrue("must hold after (check.cue faults): stall, then retryable" in t, t)
        assertTrue("retry reply: refused (the request already has a check)" in t, t)
        assertTrue("Difference: outbox contact_check/1 send_code: specification 1, code 0" in t, t)
    }

    /** A code whose own deadline cancels the stalled call and makes it again, and that call succeeds: the command takes effect whole and the reply is applied. */
    private class Retrying(private val inner: SignupAdapter) : Adapter by inner {
        override fun apply(cmd: Cmd, now: Int, variant: String, points: Points): Reply {
            if (points !is StallAt) return inner.apply(cmd, now, variant, points)
            val labels = ArrayList<String>()
            val snap = inner.snapshot()
            inner.apply(cmd, now, variant) { labels += it }
            inner.restore(snap)
            // hold the k-th call in a thread of its own, and cancel it as the code's deadline does
            val held = Thread { try { for (l in labels) points.point(l) } catch (e: StallCancelled) { } }
            held.start()
            while (points.stalled == null && held.isAlive) Thread.sleep(1)
            held.interrupt()
            held.join()
            return inner.apply(cmd, now, variant, Points.NONE)
        }
    }

    @Test fun aDeadlineThatRetriesTheStalledCallAndSucceedsConformsAndIsNotRetriedAgain() {
        val rule = mapOf("VerificationPort.dispatchCode" to FaultRule(FaultRule.After.RETRYABLE, stall = true))
        val r = replay(Retrying(SignupAdapter("signup-fixed3", Rules.V2_FIXED3)), v2, faults = rule, hangMs = 500)
        assertNull(r.faults())
        assertTrue(r.stats.stalls > 0)
    }

    @Test fun aSendDeadlineThatTakesTheClaimBackConformsAndTheStallsAreCountedApart() {
        val r = replay(SignupAdapter("signup-fixed4", Rules.V2_FIXED4), v2, faults = startStalls, hangMs = 500)
        assertNull(r.faults())
        assertTrue(r.stats.stalls > 0 && r.stats.stallPass)
        val t = text(r, "fault", null)
        assertTrue("; stalls injected: ${r.stats.stalls}; retries: ${r.stats.retries}\n" in t, t)
        // the stall pass does not count the states again: the pass before it counts what a run without stalls counts
        val without = replay(SignupAdapter("signup-fixed4", Rules.V2_FIXED4), v2, faults = startLate)
        assertNull(without.faults())
        assertEquals(without.stats.states, r.stats.states)
    }

    @Test fun aCodeThatDiffersBeforeTheStallPassIsReportedAsItWasWithoutStalls() {
        val a = replay(SignupAdapter("signup-fixed2", Rules.V2_FIXED2), v2, faults = startStalls)
        val b = replay(SignupAdapter("signup-fixed2", Rules.V2_FIXED2), v2, faults = startLate)
        val fa = assertIs<FaultFailure>(a.faults())
        val fb = assertIs<FaultFailure>(b.faults())
        assertEquals(text(a, "fault", fa), text(b, "fault", fb))
        assertEquals(0, a.stats.stalls)
    }

    @Test fun theV1CodeThatSendsBeforeItSavesIsSafeWhenTheSendFailsAndNotWhenItsAnswerIsLost() {
        val v1 = { SignupAdapter("signup-v1-keytie", Rules.V1, keyTie = true) }
        assertNull(replay(v1(), "flows/signup/v1.json", faults = startFails).faults())
        val r = replay(v1(), "flows/signup/v1.json", faults = startLoses)
        val f = assertIs<FaultFailure>(r.faults())
        assertTrue("Difference: outbox contact_check/1 send_code: specification 1, code 2" in text(r, "fault", f))
    }

    @Test fun theCountLineIsTheOldOneWhenNoLostAnswerIsDeclared() {
        val r = replay(SignupAdapter("signup-fixed2", Rules.V2_FIXED2), v2, faults = startFails)
        assertNull(r.faults())
        assertTrue("; faults injected: ${r.stats.faults}; retries: ${r.stats.retries}\n" in text(r, "fault", null) && "lost responses" !in text(r, "fault", null) && "late effects" !in text(r, "fault", null))
    }

    @Test fun theV1CodeSurvivesAFailedSend() {
        assertNull(replay(SignupAdapter("signup-v1-keytie", Rules.V1, keyTie = true), "flows/signup/v1.json", faults = startFails).faults())
    }

    @Test fun anUnchangedRuleFlagsAWorldTheFailureLeftBehind() {
        val unchanged = mapOf("VerificationPort.dispatchCode" to FaultRule(FaultRule.After.UNCHANGED))
        assertIs<FaultFailure>(replay(SignupAdapter("signup-fixed", Rules.V2_FIXED), v2, faults = unchanged).faults())
        assertNull(replay(SignupAdapter("signup-fixed2", Rules.V2_FIXED2), v2, faults = unchanged).faults())
    }

    @Test fun anEnvWriterThatReadsThenWritesBreaksCancelFinalAtTheMidpoint() {
        val r = replay(CancelAdapter("cancel-fixed-env-rw", true, EnvWriter.READ_THEN_WRITE), "flows/cancel/cancel.json", all = true)
        assertNotNull(r.interleaved())
        assertTrue("cancel_final: order/1 left canceled for shipped" in r.distinct.keys, r.distinct.toString())
        assertTrue(r.distinct.keys.any { it.startsWith("order/1.state: specification canceled_after_shipment, code shipped") }, r.distinct.toString())
    }

    @Test fun anEnvWriterThatWritesConditionallyConforms() {
        // the writer's lost race is a declared give-up (check.cue aborts); undeclared it is a difference (EdgeCasesTest)
        val declared = setOf("to_awaiting_payment", "to_payment_started", "to_payment_received", "to_payment_settled", "to_confirmed", "to_shipped", "to_error")
        assertNull(Replay(Program.load(Path.of("flows/cancel/cancel.json")), CancelAdapter("cancel-fixed-env-cas", true, EnvWriter.CONDITIONAL), emptyMap(), bounds, aborts = declared).interleaved())
    }

    @Test fun theCancelRowsKeepTheirCountLineWhenNoReactionsAreDeclared() {
        val r = replay(CancelAdapter("cancel-fixed", true), "flows/cancel/cancel.json")
        assertNull(r.interleaved())
        val t = text(r, "inter", null)
        assertTrue("product states visited: 27 in the prefix search + 14 in suffixes; commands replayed: 684; pairs run: 3120, as 4980 pair x point runs (none pruned); A steps with no outside call: 206\n" in t, t)
    }

    @Test fun aDeclaredGiveUpIsCountedAndOneThatNeverHappensIsNamed() {
        val declared = setOf("to_awaiting_payment", "to_payment_started", "to_payment_received", "to_payment_settled", "to_confirmed", "to_shipped", "to_error")
        val r = Replay(Program.load(Path.of("flows/cancel/cancel.json")), CancelAdapter("cancel-fixed-env-cas", true, EnvWriter.CONDITIONAL), emptyMap(), bounds, aborts = declared)
        assertNull(r.interleaved())
        val t = text(r, "inter", null)
        val line = t.lines().first { it.startsWith("declared give-ups (check.cue aborts): ") }
        assertTrue(line.contains("to_shipped x") && line.contains("to_error x") && "never seen" !in line, line)
    }

    @Test fun declaredGiveUpsThatNeverHappenAreReported() {
        val r = Replay(Program.load(Path.of("flows/cancel/cancel.json")), CancelAdapter("cancel-fixed", true), emptyMap(), bounds, aborts = setOf("to_error", "to_shipped"))
        assertNull(r.interleaved())
        assertTrue("declared give-ups (check.cue aborts): none happened in this run (declared: to_error, to_shipped)\n" in text(r, "inter", null))
    }

    @Test fun anInterleavedRunWithNoPairAndNoPreemptionPointProvesNothingAndIsAnError() {
        // depth 0: no command is enabled to be A, so no pair is made
        val r = Replay(Program.load(Path.of("flows/cancel/cancel.json")), CancelAdapter("cancel-fixed", true), emptyMap(), ReplayBounds(depth = 99, prefix = 0, suffix = 2))
        val e = kotlin.test.assertFailsWith<ReplayError> { r.interleaved() }
        assertTrue(e.message!!.startsWith("no pair was interleaved: no command within the prefix depth 0 makes an outside call to stop at ("), e.message)
        assertTrue(e.message!!.endsWith("so there is no pair and no preemption point, and the row proves nothing"), e.message)
    }
}
