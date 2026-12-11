package spectron.kernel

import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

// The mutants of a program. The working directory is the repository root.
class MutateTest {
    private val cancel = Program.load(Path.of("flows/cancel/cancel.json"))
    private val v2 = Program.load(Path.of("flows/signup/v2.json"))

    private fun kinds(p: Program) = Mutate.all(p).groupingBy { it.id.substringBefore(' ') }.eachCount()

    @Test fun cancelHasTheExpectedNumberOfMutantsPerOperator() {
        // 16 flow arrows (6 states x 2, 3 x 1, shipped x 1); env arrows are never mutated; 10 of the 16 are guarded; the 3 outside targets
        // give each arrow 2 other targets; no action; isLate holds one comparison with 2 neighbours
        assertEquals(mapOf("drop-guard" to 10, "retarget" to 32, "flip-guard" to 10, "drop-action" to 1, "flip-cmp" to 2), kinds(cancel))
    }

    @Test fun v2HasTheExpectedNumberOfMutantsPerOperator() {
        // retarget: contact_ok and contact_bad swap their targets (inside), verify#0 and verify#1 theirs (outside); drop-action: 5 action names
        assertEquals(mapOf("drop-guard" to 2, "retarget" to 4, "drop-action" to 5, "flip-guard" to 2), kinds(v2))
    }

    @Test fun idsAreStableTextAndUnique() {
        val ids = Mutate.all(cancel).map { it.id }
        assertEquals(ids, Mutate.all(cancel).map { it.id })
        assertEquals(ids.size, ids.toSet().size)
        for (want in listOf("drop-guard order.shipped.cancel#0 (isLate)", "retarget order.confirmed.cancel#1 canceling->canceled", "flip-guard order.canceling.cancel#0 (isPermanent)", "flip-cmp isLate >= -> >", "flip-cmp isLate >= -> <")) {
            assertTrue(want in ids, "$want not in ${ids.take(8)} ...")
        }
        assertTrue("drop-action signup.opened.check_contact#0 startCheck" in Mutate.all(v2).map { it.id })
    }

    @Test fun envArrowsAreNeverMutated() {
        assertTrue(Mutate.all(cancel).none { "to_" in it.id }, "an env arrow was mutated")
    }

    @Test fun aMutantChangesExactlyItsArrow() {
        fun arrow(p: Program, state: String, i: Int) = p.machine("order").states.getValue(state).on.getValue("cancel")[i]
        val dropped = Mutate.all(cancel).first { it.id == "drop-guard order.shipped.cancel#0 (isLate)" }.program
        assertEquals(null, arrow(dropped, "shipped", 0).guard)
        assertEquals("canceled_after_shipment", arrow(dropped, "shipped", 0).target)
        assertEquals("isPermanent", arrow(dropped, "pending", 0).guard)
        val retargeted = Mutate.all(cancel).first { it.id == "retarget order.confirmed.cancel#1 canceling->canceled" }.program
        assertEquals("canceled", arrow(retargeted, "confirmed", 1).target)
        assertEquals("canceling", arrow(retargeted, "pending", 1).target)
    }

    @Test fun flipCmpChangesTheOperatorOfTheGuardAndNothingElse() {
        val m = Mutate.all(cancel).first { it.id == "flip-cmp isLate >= -> >" }.program
        assertEquals(">", ((m.machine("order").guards.getValue("isLate").spec) as Spec.CmpS).op)
        assertEquals(">=", ((cancel.machine("order").guards.getValue("isLate").spec) as Spec.CmpS).op)
        assertEquals(cancel.machine("order").states, m.machine("order").states)
    }

    @Test fun withInstancesCapsOnlyTheBounds() {
        val c = Mutate.withInstances(v2, 2)
        assertEquals(2, c.bounds.instances)
        assertEquals(3, v2.bounds.instances)
        assertEquals(v2.bounds.clock, c.bounds.clock)
        assertEquals(v2.machines, c.machines)
        assertTrue(Mutate.withInstances(cancel, 5) === cancel)
    }

    @Test fun everyMutantDiffersFromItsProgram() {
        for (mu in Mutate.all(v2) + Mutate.all(cancel)) assertNotEquals(true, mu.program.machines == cancel.machines || mu.program.machines == v2.machines, mu.id)
    }
}
