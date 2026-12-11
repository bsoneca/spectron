package spectron

import spectron.adapters.CancelAdapter
import spectron.adapters.EnvWriter
import spectron.kernel.Cmd
import spectron.kernel.Program
import spectron.kernel.Ref
import spectron.kernel.Row
import spectron.kernel.World
import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Edge cases of the replay and of `gaps`. The working directory is the repository root. */
class EdgeCasesTest {
    private val bounds = ReplayBounds(depth = 9, prefix = 3, suffix = 2)
    private val cancel = Program.load(Path.of("flows/cancel/cancel.json"))

    /** One instance `m`: created in `opened`; `send` (outside) moves opened to sent and calls `Port.send` first. */
    private val synthetic = Program.parse("""
        {"name":"synthetic","rules":"v1","coverage":{"m":"complete"},"machines":{"m":{
          "config":{"id":"m","initial":"opened","startIn":["opened"],"states":{"opened":{"on":{"send":[{"target":"sent"}]}},"sent":{}}},
          "setup":{"types":{"key":"id","context":{"id":"int"},"spawnedBy":"outside","input":[],
            "events":{"send":{"tier":"outside","payload":{}}}},"reads":{},"guards":{},"actions":{}}}},
         "properties":{},"bounds":{"instances":1,"contacts":[],"clock":[0]}}
    """.trimIndent())

    /** How the code answers a send whose call to `Port.send` failed before it reached the outside. */
    private enum class OnFault { HONEST, APPLIED_AFTER_TAKING_BACK, APPLIED_WHERE_REFUSED }

    private class Stub(private val onFault: OnFault) : Adapter {
        private var state: String? = null
        override val name = "stub"
        override fun reset() { state = null }
        override fun snapshot(): Any = state ?: ""
        override fun restore(s: Any) { state = (s as String).ifEmpty { null } }
        override fun apply(cmd: Cmd, now: Int, variant: String, points: Points): Reply = when (cmd) {
            is Cmd.Create -> { state = cmd.state ?: "opened"; Reply.Applied }
            is Cmd.Send -> try {
                points.point("Port.send")
                if (state == "opened") { state = "sent"; Reply.Applied } else Reply.Refused("no arrow")
            } catch (e: InjectedFault) {
                when {
                    onFault == OnFault.APPLIED_AFTER_TAKING_BACK -> Reply.Applied // the claim is taken back, and the caller is still told applied
                    onFault == OnFault.APPLIED_WHERE_REFUSED && state == "sent" -> Reply.Applied // the specification refuses a second send
                    else -> Reply.Crashed("send failed")
                }
            }
            else -> Reply.Applied
        }
        override fun observe(): World = World(0, state?.let { mapOf(Ref("m", 1) to Row(it, mapOf("id" to 1L))) } ?: emptyMap())
        override fun fingerprint() = state ?: ""
    }

    private fun faults(onFault: OnFault, after: FaultRule.After) =
        Replay(synthetic, Stub(onFault), emptyMap(), bounds, faultRules = mapOf("Port.send" to FaultRule(after))).faults()

    // ---- 3
    @Test fun retryableFailsWhenTheFirstReplyIsAppliedButTheWorldIsNot() {
        assertNull(faults(OnFault.HONEST, FaultRule.After.RETRYABLE))
        val f = assertIs<FaultFailure>(faults(OnFault.APPLIED_AFTER_TAKING_BACK, FaultRule.After.RETRYABLE))
        assertTrue(f.afterReply)
        val r = Replay(synthetic, Stub(OnFault.APPLIED_AFTER_TAKING_BACK), emptyMap(), bounds, faultRules = mapOf("Port.send" to FaultRule(FaultRule.After.RETRYABLE)))
        val t = ReplayReport.text(r, "fault", "spec", r.faults())
        assertTrue("the code replied applied after the failure" in t, t)
    }

    @Test fun unchangedFailsWhenTheCodeRepliesAppliedToACommandTheSpecificationRefuses() {
        assertNull(faults(OnFault.HONEST, FaultRule.After.UNCHANGED))
        val f = assertIs<FaultFailure>(faults(OnFault.APPLIED_WHERE_REFUSED, FaultRule.After.UNCHANGED))
        assertTrue(f.afterReply)
        val r = Replay(synthetic, Stub(OnFault.APPLIED_WHERE_REFUSED), emptyMap(), bounds, faultRules = mapOf("Port.send" to FaultRule(FaultRule.After.UNCHANGED)))
        val t = ReplayReport.text(r, "fault", "spec", r.faults())
        assertTrue("the specification refused the command" in t, t)
    }

    // ---- 6
    private fun cancelReplay(adapter: Adapter, faults: Map<String, FaultRule> = emptyMap(), reactions: List<Reaction> = emptyList(), aborts: Set<String> = emptySet(), all: Boolean = false) =
        Replay(cancel, adapter, emptyMap(), bounds, all = all, faultRules = faults, reactions = reactions, aborts = aborts)

    @Test fun faultsDeclaredAndNoneInjectedIsAnErrorNotAPass() {
        val r = cancelReplay(CancelAdapter("cancel-fixed", true), faults = mapOf("Nope.nothing" to FaultRule(FaultRule.After.UNCHANGED)))
        assertTrue(assertFailsWith<ReplayError> { r.faults() }.message!!.contains("no outside call was made to fail"))
    }

    @Test fun aLostAnswerOfACallWithNoObservedEffectProvesNothingAboutALostResponse() {
        // a read has no effect the adapter observes: the lost answer leaves the world the failure before the call left
        val r = cancelReplay(CancelAdapter("cancel-fixed", true), faults = mapOf("OrderRepository.findById" to FaultRule(FaultRule.After.UNCHANGED, lost = true)))
        val message = assertFailsWith<ReplayError> { r.faults() }.message!!
        assertTrue("lost responses are declared for \"OrderRepository.findById\" (check.cue faults lost)" in message && "proves nothing about a lost response" in message, message)
    }

    @Test fun aStallRuleThatIsNotTrueIsRefusedWhenTheCheckIsRead() {
        val json = { v: String -> """{"flow":"f","spec":"s","replay":{"depth":1},"faults":{"P.m":{"after":"retryable","stall":$v}},"expect":{}}""" }
        for ((raw, shown) in listOf("false" to "false", "\"retryable\"" to "retryable")) {
            val message = assertFailsWith<ReplayError> { FlowCheck.parse(json(raw)) }.message!!
            assertTrue("faults.P.m.stall: $shown is not true (a stalled call never reached the outside" in message, message)
        }
        assertEquals(true, FlowCheck.parse(json("true")).faults.getValue("P.m").stall)
    }

    @Test fun aLateEffectOfACallWithNoObservedEffectProvesNothingAboutALateEffect() {
        val r = cancelReplay(CancelAdapter("cancel-fixed", true), faults = mapOf("OrderRepository.findById" to FaultRule(FaultRule.After.UNCHANGED, late = true)))
        val message = assertFailsWith<ReplayError> { r.faults() }.message!!
        assertTrue("late effects are declared for \"OrderRepository.findById\" (check.cue faults late)" in message && "proves nothing about a late effect" in message, message)
    }

    @Test fun aLostRuleOtherThanRetryableIsRefusedWhenTheCheckIsRead() {
        val json = """{"flow":"f","spec":"s","replay":{"depth":1},"faults":{"P.m":{"after":"unchanged","lost":"unchanged"}},"expect":{}}"""
        val message = assertFailsWith<ReplayError> { FlowCheck.parse(json) }.message!!
        assertTrue("faults.P.m.lost: unchanged is not retryable (the call took effect" in message, message)
        assertEquals(true, FlowCheck.parse(json.replace("\"lost\":\"unchanged\"", "\"lost\":\"retryable\"")).faults.getValue("P.m").lost)
        val late = """{"flow":"f","spec":"s","replay":{"depth":1},"faults":{"P.m":{"after":"unchanged","late":"unchanged"}},"expect":{}}"""
        val refusal = assertFailsWith<ReplayError> { FlowCheck.parse(late) }.message!!
        assertTrue("faults.P.m.late: unchanged is not retryable (the call takes effect after the code gave up on it" in refusal, refusal)
        assertEquals(true, FlowCheck.parse(late.replace("\"late\":\"unchanged\"", "\"late\":\"retryable\"")).faults.getValue("P.m").late)
    }

    @Test fun aDeclaredLabelNoCallCarriesIsAnErrorNamingItThoughAnotherWasInjected() {
        val rules = mapOf("Port.send" to FaultRule(FaultRule.After.UNCHANGED), "Port.typo" to FaultRule(FaultRule.After.UNCHANGED))
        val message = assertFailsWith<ReplayError> { Replay(synthetic, Stub(OnFault.HONEST), emptyMap(), bounds, faultRules = rules).faults() }.message!!
        assertTrue("\"Port.typo\"" in message && "\"Port.send\"" !in message && "matched exactly" in message, message)
    }

    @Test fun aSearchOfNoCommandIsAnErrorNotAPass() {
        val message = assertFailsWith<ReplayError> { Replay(synthetic, Stub(OnFault.HONEST), emptyMap(), ReplayBounds(0, 3, 2)).sequential() }.message!!
        assertTrue("no command was replayed" in message && "replay depth 0" in message, message)
    }

    @Test fun reactionsDeclaredAndNoPairRunIsAnErrorWhenTheRunConformed() {
        val none = listOf(Reaction("nothing_sends_this", "verify"))
        val conforming = cancelReplay(CancelAdapter("cancel-fixed", true), reactions = none)
        assertTrue(assertFailsWith<ReplayError> { conforming.interleaved() }.message!!.contains("no reaction pair ran"))
        // a run that stops at a difference is exempt: it never got as far as the reactions
        val differs = cancelReplay(CancelAdapter("cancel-v1", false), reactions = none)
        assertNotNull(differs.interleaved())
    }

    // ---- 5
    private val envNames = setOf("to_awaiting_payment", "to_payment_started", "to_payment_received", "to_payment_settled", "to_confirmed", "to_shipped", "to_error")
    private fun cas() = CancelAdapter("cancel-fixed-env-cas", true, EnvWriter.CONDITIONAL)

    @Test fun anAbortOfAnEnvEventIsADifferenceUnlessCheckDeclaresIt() {
        val undeclared = cancelReplay(cas(), all = true)
        val f = assertIs<InterFailure>(undeclared.interleaved())
        val t = ReplayReport.text(undeclared, "inter", "spec", f)
        assertTrue("which check.cue does not declare in `aborts`" in t, t)
        val declared = cancelReplay(cas(), aborts = envNames)
        assertNull(declared.interleaved())
        // and the report names the give-up
        assertTrue(declared.judged(Act(Cmd.Env("order", 1, "to_shipped")), Reply.Aborted("lost")).show().contains("declared give-up: check.cue aborts to_shipped"))
        // a command that gives up is judged the same way: undeclared it is a crash, declared it is a counted give-up
        val send = Act(Cmd.Send("order", 1, "cancel", emptyMap()))
        assertTrue(declared.judged(send, Reply.Aborted("lost")).show().contains("the command cancel gave up"))
        assertTrue(cancelReplay(cas(), aborts = envNames + "cancel").judged(send, Reply.Aborted("lost")).show().contains("declared give-up: check.cue aborts cancel"))
    }

    @Test fun theChecksAbortsAreRead() {
        val check = FlowCheck.load(Path.of("flows/cancel"))
        assertTrue("to_shipped" in check.aborts && check.aborts.size == 7, check.aborts.toString())
        assertEquals(setOf("check_contact"), FlowCheck.load(Path.of("flows/signup")).aborts)
    }

    // ---- 12
    @Test fun anErrorInARowIsExitTwoAsInTheCli() {
        val check = FlowCheck.load(Path.of("flows/cancel"))
        val row = check.rows.first { it.name == "seq-cancel-fixed" }
        val r = SpectronSuite.runRow(check, row, { throw AssertionError("an Error, not an Exception") })
        assertEquals(2, r.exit)
        assertTrue("an Error, not an Exception" in r.report, r.report)
    }

    @Test fun aMissingExcludeIsTheEmptySetForTheSuiteAndTheCliAlike() {
        val json = """{"flow":"f","spec":"s","replay":{"depth":3},"observe":{"order":{}},"expect":{}}"""
        assertEquals(mapOf("order" to emptySet<String>()), FlowCheck.parse(json).exclude)
    }
}
