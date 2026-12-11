package spectron.kernel

import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.databind.node.ObjectNode
import java.nio.file.Files
import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

// Guards written as rules: the kernel's seam (a fake `Rules`) and, with the binary, the sidecar that runs the author's rules in pronto's runtime.
// The working directory is the repository root.
class RulesTest {
    private val rulesProgram = "flows/cancel-rules/cancel-rules.json"
    private val text = Files.readString(Path.of(rulesProgram))
    private val cancel = Program.load(Path.of("flows/cancel/cancel.json"))

    /** A fake: the answers it is told, and what it was asked. */
    private class Fake(val answer: (Spec.RuleS, String, Map<String, Any?>, Map<String, Any?>, Long) -> Boolean) : Rules {
        val asked = mutableListOf<String>()
        override fun verdict(rule: Spec.RuleS, event: String, fields: Map<String, Any?>, payload: Map<String, Any?>, now: Long): Boolean {
            asked += "${rule.id} on $event ${rule.fields.map { fields[it] }} ${rule.event.map { payload[it] }}"
            return answer(rule, event, fields, payload, now)
        }
        override fun reduce(step: Step.Reduce, event: String, fields: Map<String, Any?>, payload: Map<String, Any?>, now: Long): Map<String, Any?> = throw RulesError("the fake has no reducer")
    }

    private fun shipped(k: Kernel, shippedAt: Long?, cancel: Map<String, Any>): Outcome {
        val w = k.commit(k.initialWorld(), Cmd.Create("order", 1, if (shippedAt == null) emptyMap() else mapOf("shipped_at" to shippedAt), "shipped")).world
        return k.commit(w, Cmd.Send("order", 1, "cancel", cancel))
    }

    @Test fun aRuleGuardIsLoadedAsARuleWithWhatItDeclaresItReads() {
        val p = Program.parse(text, rulesProgram)
        val late = p.machine("order").guards.getValue("isLate").spec
        assertEquals(Spec.RuleS("order", "isLate", listOf("shipped_at"), listOf("canceled_at"), false), late)
        assertEquals(Spec.RuleS("order", "isPermanent", emptyList(), listOf("permanent"), false), p.machine("order").guards.getValue("isPermanent").spec)
        assertEquals("flows/cancel-rules/rules.js", p.machine("order").rules)
        assertTrue(ChartChecks(p).run().all { it.ok }, ChartChecks(p).run().filter { !it.ok }.toString())
    }

    @Test fun aProgramWithNoRulesHasNoSidecarToStart() {
        assertSame(NoRules, cancel.answers)
        assertNull(cancel.answers.stats)
        assertNull(cancel.machine("order").rules)
    }

    @Test fun theKernelTakesTheVerdictOfItsRules() {
        for (verdict in listOf(true, false)) {
            val fake = Fake { _, _, _, _, _ -> verdict }
            val o = shipped(Kernel(Program.parse(text, rulesProgram), fake), 1, mapOf("permanent" to false, "canceled_at" to 1L))
            assertEquals(verdict, o.applied)
            assertEquals(listOf("order.isLate on cancel [1] [1]"), fake.asked)
            if (verdict) assertEquals("canceled_after_shipment", o.world.rows.values.single().state)
        }
    }

    @Test fun aRuleIsHandedTheFieldsThePayloadAndTheEventItDeclares() {
        val fake = Fake { r, _, f, p, _ -> if (r.rule == "isLate") ((p["canceled_at"] as Long?) ?: -1) >= ((f["shipped_at"] as Long?) ?: Long.MAX_VALUE) else p["permanent"] == true }
        val k = Kernel(Program.parse(text, rulesProgram), fake)
        assertEquals(true, shipped(k, 1, mapOf("permanent" to false, "canceled_at" to 1L)).applied)
        assertEquals(false, shipped(k, 1, mapOf("permanent" to false, "canceled_at" to 0L)).applied)
        // an absent shipment or instant: the rule is asked with null, and answers for itself
        shipped(Kernel(Program.parse(text, rulesProgram), fake), null, mapOf("permanent" to false))
        assertEquals("order.isLate on cancel [null] [null]", fake.asked.last())
    }

    @Test fun flipGuardNegatesTheVerdictOfARuleAndFlipCmpDoesNotApply() {
        val p = Program.parse(text, rulesProgram)
        val ids = Mutate.all(p).map { it.id }
        assertEquals(10, ids.count { it.startsWith("flip-guard") })
        assertEquals(0, ids.count { it.startsWith("flip-cmp") })
        assertEquals(listOf("comparison mutants (flip-cmp) cannot be made for rule guards"), Mutate.notApplicable(p))
        assertEquals(emptyList(), Mutate.notApplicable(cancel))
        val flipped = Mutate.all(p).first { it.id == "flip-guard order.shipped.cancel#0 (isLate)" }.program
        assertSame(p.answers, flipped.answers)
        // the same answers, negated: with a rule that holds, the flipped guard refuses
        val fake = Fake { _, _, _, _, _ -> true }
        assertEquals(true, shipped(Kernel(p, fake), 1, mapOf("permanent" to false, "canceled_at" to 1L)).applied)
        assertEquals(false, shipped(Kernel(flipped, fake), 1, mapOf("permanent" to false, "canceled_at" to 1L)).applied)
    }

    @Test fun aRuleThatFailsNamesItsGuardAndIsNeverAVerdict() {
        val fake = Fake { _, _, _, _, _ -> throw RulesError("order.isLate: the rule threw") }
        val e = assertFailsWith<RulesError> { shipped(Kernel(Program.parse(text, rulesProgram), fake), 1, mapOf("permanent" to false, "canceled_at" to 1L)) }
        assertEquals("guard isLate of order: order.isLate: the rule threw", e.message)
    }

    @Test fun theChartChecksRefuseARuleThatTheProgramCannotRun() {
        fun problems(edit: (ObjectNode) -> Unit): String {
            val root = ObjectMapper().readTree(text) as ObjectNode
            edit(root)
            return ChartChecks(Program.parse(root.toString(), "edited")).run().filter { !it.ok }.joinToString { it.detail }
        }
        fun order(root: ObjectNode) = root["machines"]["order"] as ObjectNode
        fun isLate(root: ObjectNode) = order(root)["setup"]["guards"]["isLate"]["rule"] as ObjectNode
        assertTrue("is a rule, and order names no rules file" in problems { order(it).remove("rules") })
        assertTrue("rule isLate reads nosuch, not a field of order" in problems { isLate(it).putArray("fields").add("nosuch") })
        assertTrue("rule isLate reads payload nosuch, not carried by cancel" in problems { isLate(it).putArray("event").add("nosuch") })
        assertTrue("names the rules file flows/cancel-rules/rules.js and no guard or action is a rule" in ChartChecks(Program.parse(ObjectMapper().readTree(Files.readString(Path.of("flows/cancel/cancel.json"))).also { (it["machines"]["order"] as ObjectNode).put("rules", "flows/cancel-rules/rules.js") }.toString(), "edited")).run().filter { !it.ok }.joinToString { it.detail })
    }

    // ---- the sidecar: needs the spectron binary (SPECTRON names it, else `spectron` on the PATH), as run.sh builds it

    /** The data program and the rules program explore the same worlds with the same commits, and the cache answers what repeats. */
    @Test fun theSidecarGivesTheDataFlowsWorldsAndCountsItsQuestions() {
        val data = Explorer(cancel).run()
        val p = Program.parse(text, rulesProgram)
        val rules = Explorer(p).run()
        assertEquals(data.worlds, rules.worlds)
        assertEquals(data.commits, rules.commits)
        assertEquals(data.guardEvaluations, rules.guardEvaluations)
        assertEquals(data.properties.mapValues { it.value.ok }, rules.properties.mapValues { it.value.ok })
        val s = assertNotNull(p.answers.stats)
        assertEquals(data.guardEvaluations, s.asked)
        // isLate: 2 shipments (absent, 1) x 4 instants (absent, 0, 1, 2); isPermanent: 2 values
        assertEquals(10L, s.questions)
        (p.answers as SidecarRules).stop()
    }

    @Test fun theSameQuestionsGiveTheSameCountsOnAnotherRun() {
        fun run(): RulesStats { val p = Program.parse(text, rulesProgram); Explorer(p).run(); return p.answers.stats!!.also { (p.answers as SidecarRules).stop() } }
        assertEquals(run(), run())
    }

    /** What exploring the program with this rules file says: the error. */
    private fun failure(file: String): String {
        val p = Program.parse(text.replace("flows/cancel-rules/rules.js", "schema/testdata/rules/$file"), "edited")
        try { return assertFailsWith<RulesError> { Explorer(p).run() }.message!! } finally { (p.answers as SidecarRules).stop() }
    }

    @Test fun aRuleThatThrowsAnswersNonBooleanIsMissingReachesOrReadsOutsideItsContractIsAnErrorNamingTheGuard() {
        val throws = failure("throws.js")
        assertTrue("guard isLate of order" in throws && "the rule threw" in throws, throws)
        val nonBoolean = failure("non-boolean.js")
        assertTrue("guard isLate of order" in nonBoolean && "must return a boolean" in nonBoolean, nonBoolean)
        val missing = failure("missing.js")
        assertTrue("order.isLate" in missing && "mecha missing function isLate" in missing, missing)
        val reaches = failure("reaches.js")
        // the whole file is compiled before any rule is asked: the error is the file's, found when the first guard of it is asked
        assertTrue("guard isPermanent of order" in reaches && "schema/testdata/rules/reaches.js" in reaches && "mecha rules reach Date" in reaches, reaches)
        val undeclared = failure("undeclared-read.js")
        assertTrue("guard isPermanent of order" in undeclared && "reads canceled_at outside its contract" in undeclared, undeclared)
    }

    @Test fun aWrongRuleAtTheBoundaryIsAnotherVerdict() {
        val p = Program.parse(text.replace("flows/cancel-rules/rules.js", "schema/testdata/rules/late-gt.js"), "edited")
        val k = Kernel(p)
        // canceled_at 1 against shipped_at 1: the data flow's `>=` says late; the wrong rule's `>` says not
        assertEquals(false, shipped(k, 1, mapOf("permanent" to false, "canceled_at" to 1L)).applied)
        assertEquals(true, shipped(k, 1, mapOf("permanent" to false, "canceled_at" to 2L)).applied)
        (p.answers as SidecarRules).stop()
    }

    /** However the kernel ends, the sidecar ends with it: a kernel killed outright (no shutdown hook runs) closes its end of the pipe, which is all the sidecar waits for. */
    @Test fun theSidecarNeverOutlivesAKernelThatIsKilled() {
        val java = Path.of(System.getProperty("java.home"), "bin", "java").toString()
        val kernel = ProcessBuilder(java, "-cp", System.getProperty("java.class.path"), "spectron.kernel.RulesHoldKt").redirectErrorStream(true).start()
        val pid = try {
            kernel.inputReader().lineSequence().first { it.startsWith("sidecar ") }.removePrefix("sidecar ").trim().toLong()
        } catch (e: Throwable) { kernel.destroyForcibly(); throw e }
        val sidecar = ProcessHandle.of(pid).orElseThrow { AssertionError("the sidecar $pid is not running") }
        assertTrue(sidecar.isAlive)
        kernel.destroyForcibly().waitFor() // SIGKILL: nothing of the kernel's runs after it
        var left = 100
        while (sidecar.isAlive && left-- > 0) Thread.sleep(50)
        assertTrue(!sidecar.isAlive, "the sidecar $pid outlived the kernel that started it")
    }

    // ---- a sidecar that fails stays failed, and no answer is taken for another question's

    /** A stand-in for the sidecar (schema/testdata/sidecars/<name>.sh): it answers the `permanent` of each question and echoes its id. */
    private fun standIn(name: String) = listOf("sh", "schema/testdata/sidecars/$name.sh")

    private fun permanent(rules: Rules, p: Program, value: Boolean) =
        rules.verdict(p.machine("order").guards.getValue("isPermanent").spec as Spec.RuleS, "cancel", emptyMap(), mapOf("permanent" to value), 0)

    private fun runs(command: List<String>, ask: (SidecarRules, Program) -> Unit) {
        val p = Program.parse(text, rulesProgram)
        val rules = SidecarRules({ p }, command, { Pins("vTest", "vTest") })
        try { ask(rules, p) } finally { rules.stop() }
    }

    @Test fun aLineThatIsNotJsonBeforeTheFirstAnswerFailsTheSidecarForGood() {
        // the first question gets a stray line and then its answer: the stray line is an error, and the late answer is never taken for the next question's
        runs(standIn("stray")) { rules, p ->
            val first = assertFailsWith<RulesError> { permanent(rules, p, true) }
            assertTrue("not JSON" in first.message!!, first.message)
            for (v in listOf(false, true, false)) {
                val e = assertFailsWith<RulesError> { permanent(rules, p, v) }
                assertTrue("failed earlier" in e.message!! && "order.isPermanent" in e.message!!, e.message)
            }
            assertEquals(1L, rules.stats.questions)
        }
    }

    @Test fun anAnswerOfAnotherQuestionIsNeverTakenForThisOne() {
        runs(standIn("other-id")) { rules, p ->
            val e = assertFailsWith<RulesError> { permanent(rules, p, false) }
            assertTrue("another question" in e.message!!, e.message)
            assertFailsWith<RulesError> { permanent(rules, p, false) }
            assertFailsWith<RulesError> { permanent(rules, p, true) }
            assertEquals(1L, rules.stats.questions)
        }
    }

    @Test fun aSidecarThatAnswersItsOwnQuestionsAnswersThem() {
        runs(standIn("honest")) { rules, p ->
            assertEquals(true, permanent(rules, p, true))
            assertEquals(false, permanent(rules, p, false))
            assertEquals(true, permanent(rules, p, true))
            assertEquals(RulesStats(3, 2), rules.stats)
        }
    }

    @Test fun aSidecarThatDoesNotSayWhichReleasesItEmbedsGivesNoVerdict() {
        runs(standIn("liar")) { rules, p ->
            val e = assertFailsWith<RulesError> { permanent(rules, p, true) }
            assertTrue("no declared releases" in e.message!! && "SPECTRON" in e.message!!, e.message)
            assertTrue("failed earlier" in assertFailsWith<RulesError> { permanent(rules, p, false) }.message!!)
        }
    }

    @Test fun aSidecarBuiltFromOtherReleasesGivesNoVerdict() {
        runs(standIn("older")) { rules, p ->
            val e = assertFailsWith<RulesError> { permanent(rules, p, true) }
            assertTrue("pronto v0.0.1" in e.message!! && "needs pronto vTest" in e.message!!, e.message)
        }
    }

    @Test fun theReleasesTheKernelExpectsAreTheTagsOfTheDenoConfig() {
        val pins = Pins.fromRepository()
        assertTrue(pins.pronto.startsWith("v") && pins.omnishell.startsWith("v"), pins.toString())
    }

    @Test fun aSidecarThatEndsIsDeadAndNeverStartedAgain() {
        runs(standIn("ends")) { rules, p ->
            assertTrue("ended" in assertFailsWith<RulesError> { permanent(rules, p, true) }.message!!)
            assertTrue("failed earlier" in assertFailsWith<RulesError> { permanent(rules, p, false) }.message!!)
        }
    }

    // ---- a rule that reads the clock

    /** The rules program with its JSON edited: `file` is the rules file, `clockRule` whether isPermanent reads the clock, `clock` the program's instants, `rename` isPermanent's rule name. */
    private fun edited(file: String = "flows/cancel-rules/rules.js", clockRule: Boolean = false, clock: List<Long> = listOf(0), rename: String? = null): String {
        val root = ObjectMapper().readTree(text) as ObjectNode
        val order = root["machines"]["order"] as ObjectNode
        order.put("rules", file)
        val rule = order["setup"]["guards"]["isPermanent"]["rule"] as ObjectNode
        rule.put("clock", clockRule)
        if (rename != null) rule.put("name", rename)
        (root["bounds"]["clock"] as com.fasterxml.jackson.databind.node.ArrayNode).removeAll().also { a -> clock.forEach { a.add(it) } }
        return root.toString()
    }

    private val clockText get() = edited("schema/testdata/rules/clock.js", clockRule = true, clock = listOf(1, 3))

    @Test fun theClockEntersTheCacheKeyOfARuleThatReadsIt() {
        val p = Program.parse(clockText, "edited")
        val rule = p.machine("order").guards.getValue("isPermanent").spec as Spec.RuleS
        assertTrue(rule.clock)
        try {
            assertEquals(true, p.answers.verdict(rule, "cancel", emptyMap(), mapOf("permanent" to false), 3))
            assertEquals(false, p.answers.verdict(rule, "cancel", emptyMap(), mapOf("permanent" to false), 1))
            assertEquals(true, p.answers.verdict(rule, "cancel", emptyMap(), mapOf("permanent" to false), 3))
            assertEquals(RulesStats(3, 2), p.answers.stats)
        } finally { p.close() }
    }

    @Test fun aRuleThatReadsTheClockMakesTheTableTakeEveryInstant() {
        val p = Program.parse(clockText, "edited")
        try {
            val table = Table.build(p)
            assertEquals(setOf(1L, 3L), table.lines.map { it.now }.toSet())
        } finally { p.close() }
        // a rule that does not read it: the table is taken at the first instant only
        val q = Program.parse(edited(clock = listOf(1, 3)), "edited")
        try { assertEquals(setOf(1L), Table.build(q).lines.map { it.now }.toSet()) } finally { q.close() }
    }

    @Test fun aRuleNamedLikeTheFilesWholeStateFunctionsIsRefused() {
        val p = Program.parse(edited("schema/testdata/rules/invariant.js", rename = "invariant"), "edited")
        try {
            val e = assertFailsWith<RulesError> { Explorer(p).run() }
            assertTrue("invariant is the rules file's whole-state function, not a rule" in e.message!!, e.message)
        } finally { p.close() }
    }
}
