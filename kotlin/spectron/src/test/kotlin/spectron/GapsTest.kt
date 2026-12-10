package spectron

import spectron.adapters.CancelAdapter
import spectron.kernel.Cmd
import spectron.kernel.Program
import spectron.kernel.World
import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The cancel code with a bit nobody sees: any applied env move sets it, and while it is set a permanent cancel is refused. observe() does not show
 * it and fingerprint() leaves it out, so two concrete states look the same to the replay and behave differently.
 */
private class HiddenBitCancel : Adapter {
    private val inner = CancelAdapter("cancel-fixed", guardTransient = true)
    private var hidden = false
    override val name = "cancel-fixed-hidden-bit"
    override fun reset() { inner.reset(); hidden = false }
    override fun snapshot(): Any = inner.snapshot() to hidden
    override fun restore(s: Any) { s as Pair<*, *>; inner.restore(s.first!!); hidden = s.second as Boolean }
    override fun apply(cmd: Cmd, now: Int, variant: String, points: Points): Reply {
        if (cmd is Cmd.Send && cmd.payload["permanent"] == true && hidden) return Reply.Refused("a hidden bit says no")
        return inner.apply(cmd, now, variant, points).also { if (cmd is Cmd.Env && it is Reply.Applied) hidden = true }
    }
    override fun observe(): World = inner.observe()
    override fun fingerprint(): String = inner.fingerprint() // the bit is left out
}

// The working directory is the repository root.
class GapsTest {
    private val cancel = Program.load(Path.of("flows/cancel/cancel.json"))
    private fun check() = FlowCheck.load(Path.of("flows/cancel"))
    private fun gaps() = Gaps(check(), Path.of(""), ::adapterByName).run()
    private val once by lazy { gaps() }

    @Test fun theSequentialReplayConformsToAHiddenBitAndTheFingerprintProbeFindsIt() {
        // deduplication on (world, fingerprint) keeps the state created directly (bit clear) and skips the one reached by env moves (bit set)
        assertNull(Replay(cancel, HiddenBitCancel(), emptyMap(), ReplayBounds(99, 3, 2)).sequential())
        val probe = fingerprintProbe(HiddenBitCancel(), cancel, emptyMap(), 99, 2, 2000)
        val d = probe.divergences.single()
        assertTrue(d.reach.none { it.cmd is Cmd.Env } && d.other.any { it.cmd is Cmd.Env }, "reached by $d")
        assertTrue("reply to send order/1 cancel" in d.what && "permanent=true" in d.what, d.what)
    }

    @Test fun restoreBringsBackWhatObserveAndTheFingerprintShowInTheRealAdapters() {
        // the probe cannot see what restore() misses (it only compares fingerprint() with snapshot()); this does: run a command, restore, compare
        for (name in listOf("cancel-fixed", "cancel-v1", "cancel-fixed-env-cas", "cancel-fixed-suspend")) {
            val a = adapterByName(name)
            a.reset()
            val fp = a.fingerprint(); val seen = a.observe().project(emptyMap())
            val snap = a.snapshot()
            a.apply(Cmd.Create("order", 1, mapOf("shipped_at" to 1L), "confirmed"), 0, "", Points.NONE)
            assertTrue(a.fingerprint() != fp, "$name: the command changed nothing, so the test proves nothing")
            a.restore(snap)
            assertEquals(fp, a.fingerprint(), name)
            assertEquals(seen, a.observe().project(emptyMap()), name)
        }
    }

    @Test fun theProbeStopsAtItsPairBound() {
        assertEquals(5, fingerprintProbe(adapterByName("cancel-fixed"), cancel, emptyMap(), 99, 1, 5).pairs)
    }

    @Test fun baseTildeFlagNamesAnAdapterWithThatFlagFlipped() {
        assertEquals(listOf("guardTransient", "conditionalWrite"), flagsOf("cancel-fixed-env-cas"))
        assertEquals(listOf("skipTrusted", "reuse", "claimBeforeSend", "verdictByReference", "compensateFailedSend"), flagsOf("signup-fixed2"))
        assertEquals("cancel-fixed-env-cas~guardTransient", adapterByName("cancel-fixed-env-cas~guardTransient").name)
        assertFailsWith<ReplayError> { adapterByName("cancel-fixed~claimBeforeSend") }
        assertFailsWith<ReplayError> { adapterByName("nope~reuse") }
        // flipping guardTransient of the corrected cancel is the v1 code: it loses a cancel to another writer, as cancel-v1 does
        val flipped = Replay(cancel, adapterByName("cancel-fixed~guardTransient"), emptyMap(), ReplayBounds(99, 3, 2), all = true).interleaved()
        assertNotNull(flipped)
    }

    @Test fun twoRunsGiveTheSameText() {
        assertEquals(GapsReport.text(once), GapsReport.text(gaps()))
    }

    @Test fun theSurvivorsAreTheOnesTheCheckPins() {
        val r = once
        assertEquals(emptyList(), r.newGaps, "new gaps")
        assertEquals(emptyList(), r.closedGaps, "closed gaps")
        assertTrue(r.ok)
    }

    @Test fun aMutantIsKilledWithoutTheCodeExactlyWhenASpecOrTraceRowKillsIt() {
        val r = once
        val kind = check().rows.associate { it.name to it.check }
        // the boundary of the comparison: canceled_at 1 is at the shipment hour, which `>` would refuse; a trace row says it is allowed
        val flip = r.mutants.first { it.id == "flip-cmp isLate >= -> >" }
        assertEquals("trace-cancel-late-boundary", flip.killedBy)
        // withoutCode is derived from the killing row's kind, and a survivor is never "without the code"
        for (m in r.mutants) assertEquals(m.killedBy != null && kind[m.killedBy] in setOf("spec", "trace"), m.withoutCode, m.toString())
        // a retarget that no property forbids is told apart only by the code's replay
        assertTrue(r.mutants.any { it.killedBy != null && !it.withoutCode }, "no mutant needs the code")
    }

    // ---- edge cases
    @Test fun aChangeInACountIsNotAChangeInTheVerdict() {
        val a = "Verdict: VIOLATION: no world the specification reaches within the bounds shows these rows (9175 worlds searched)\n  no reached world shows: contact_check/2 completed {contact=7}\nDifference: B: specification applied, code refused (and 2 more)"
        val b = "Verdict: VIOLATION: no world the specification reaches within the bounds shows these rows (4000 worlds searched)\n  no reached world shows: contact_check/2 completed {contact=7}\nDifference: B: specification applied, code refused (and 5 more)"
        assertEquals(verdictLines(a), verdictLines(b))
        assertEquals(3, verdictLines(a).size)
        // but the unmatched row and the verdict word are verdicts
        assertTrue(verdictLines(a) != verdictLines(b.replace("contact_check/2 completed", "contact_check/2 denied")))
        assertTrue(verdictLines(a) != verdictLines(b.replace("VIOLATION", "reachable")))
        assertEquals(Judgement.SAME, judge(Said(1, verdictLines(a)), Said(1, verdictLines(b))))
    }

    @Test fun aRowThatExitsTwoOnAMutantHasNotDecidedAndNeverKills() {
        val ok = Said(0, listOf("Verdict: CONFORMS"))
        assertEquals(Judgement.NOT_DECIDED, judge(ok, Said(2, emptyList())))
        assertEquals(Judgement.KILLED, judge(ok, Said(1, listOf("Verdict: DIFFERS"))))
        assertEquals(Judgement.SAME, judge(Said(2, emptyList()), Said(2, emptyList())))
        // an undecided mutant makes the result fail unless it is pinned
        val r = once
        val undecided = GapsResult(r.flow, r.program, r.spec, r.rowsRun, r.rowsSkipped, r.instances,
            r.mutants + MutantVerdict("flip-guard x", null, false, undecided = "seq-cancel-v1"), r.codeBase, r.code, r.probeAdapter, r.probe)
        assertTrue(!undecided.ok)
        assertEquals(listOf("flip-guard x", "not decided flip-guard x"), undecided.newGaps)
        assertTrue("not decided (a row exited 2" in GapsReport.text(undecided))
        val pinned = GapsResult(r.flow, r.program, r.spec.copy(expect = r.spec.expect + listOf("flip-guard x", "not decided flip-guard x")), r.rowsRun, r.rowsSkipped, r.instances,
            undecided.mutants, r.codeBase, r.code, r.probeAdapter, r.probe)
        assertTrue(pinned.ok)
    }

    @Test fun everyFlagOfTheCodeBaseIsKilledByARow() {
        val r = once
        assertEquals(flagsOf("cancel-fixed-env-cas").map { "cancel-fixed-env-cas~$it" }, r.code.map { it.id })
        assertTrue(r.code.all { it.killedBy != null }, r.code.toString())
    }
}
