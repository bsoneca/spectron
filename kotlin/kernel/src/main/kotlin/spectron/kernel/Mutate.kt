package spectron.kernel

// Mutants of a program, for the self-check by mutation (`gaps`): small, deliberate breaks of the specification's flow-tier arrows,
// each a whole Program the rows can be run against. A row that cannot tell a mutant from the program has a gap.
//
// Only arrows of tier outside and inside are mutated: env arrows are assumptions about other writers, not the flow's own rules, and
// properties are what the rows judge by. Ids are stable text (the order of the program's own machines, states, events and arrows), so
// a flow can pin the ones that survive.

data class Mutant(val id: String, val program: Program)

object Mutate {
    /** The neighbours of a comparison operator: its boundary twin (the same side, strict or not) and its opposite side. */
    val NEIGHBOURS: Map<String, List<String>> = mapOf(
        "<" to listOf("<=", ">="), "<=" to listOf("<", ">"), ">" to listOf(">=", "<="), ">=" to listOf(">", "<"),
        "==" to listOf("!="), "!=" to listOf("=="),
    )

    /** The program with at most `n` instances per machine (a copy: the bounds are all that changes). */
    fun withInstances(p: Program, n: Int): Program =
        if (p.bounds.instances <= n) p else Program(p.name, p.rules, p.machines, p.properties, p.bounds.copy(instances = n), p.coverage, p.source, p.answers)

    private class At(val machine: MachineDef, val state: StateDef, val event: String, val index: Int, val trans: Trans) {
        val label get() = "${machine.name}.${state.name}.$event#$index"
    }

    private fun flowArrows(p: Program): List<At> = buildList {
        for (m in p.machines.values) for (s in m.states.values) for ((ev, ts) in s.on) {
            val tier = m.events[ev]?.tier ?: continue
            if (tier == Tier.ENV) continue
            ts.forEachIndexed { i, t -> add(At(m, s, ev, i, t)) }
        }
    }

    private fun Program.with(machine: MachineDef) =
        Program(name, rules, machines.mapValues { (n, m) -> if (n == machine.name) machine else m }, properties, bounds, coverage, source, answers)

    private fun Program.replacing(at: At, t: Trans, guards: Map<String, GuardDef>? = null): Program {
        val m = at.machine
        val on = at.state.on.mapValues { (ev, ts) -> if (ev == at.event) ts.mapIndexed { i, x -> if (i == at.index) t else x } else ts }
        val states = m.states.mapValues { (n, s) -> if (n == at.state.name) s.copy(on = on) else s }
        return with(m.copy(states = states, guards = guards ?: m.guards))
    }

    private fun cmps(s: Spec): List<Spec.CmpS> = when (s) {
        is Spec.CmpS -> listOf(s)
        is Spec.NotS -> cmps(s.spec)
        is Spec.AllS -> s.specs.flatMap(::cmps)
        is Spec.AnyS -> s.specs.flatMap(::cmps)
        else -> emptyList()
    }

    /** The spec with its `n`-th comparison (pre-order) given the operator `op`. */
    private fun withOp(s: Spec, n: Int, op: String): Spec {
        var i = 0
        fun go(x: Spec): Spec = when (x) {
            is Spec.CmpS -> if (i++ == n) x.copy(op = op) else x
            is Spec.NotS -> Spec.NotS(go(x.spec))
            is Spec.AllS -> Spec.AllS(x.specs.map(::go))
            is Spec.AnyS -> Spec.AnyS(x.specs.map(::go))
            else -> x
        }
        return go(s)
    }

    /**
     * The mutations that do not apply: a comparison cannot be flipped in a guard written as a rule (pronto's runtime evaluates it; the kernel cannot see
     * inside), and nothing inside a rule that writes fields can be mutated either. Each is said once when a flow-tier arrow uses one, with no count: not
     * a survivor and not a kill, as no mutant exists. (Dropping the rule action from its arrow is a mutant like any other: `drop-action`.)
     */
    fun notApplicable(p: Program): List<String> {
        val arrows = flowArrows(p)
        val ruledGuard = arrows.any { a -> a.trans.guard?.let { a.machine.guards[it]?.spec?.ruleOf() } != null }
        val ruledAction = arrows.any { a -> a.trans.actions.any { act -> a.machine.actions[act].orEmpty().any { it is Step.Reduce } } }
        return listOfNotNull(
            "comparison mutants (flip-cmp) cannot be made for rule guards".takeIf { ruledGuard },
            "mutants inside a rule that writes fields cannot be made for rule actions".takeIf { ruledAction },
        )
    }

    /** Every mutant of `p`, in a stable order: per flow-tier arrow drop-guard, retarget, drop-action, flip-guard; then flip-cmp per guard. */
    fun all(p: Program): List<Mutant> {
        val out = ArrayList<Mutant>()
        val arrows = flowArrows(p)
        for (at in arrows) {
            val t = at.trans
            if (t.guard != null) out += Mutant("drop-guard ${at.label} (${t.guard})", p.replacing(at, t.copy(guard = null)))
            val tier = at.machine.events.getValue(at.event).tier
            val targets = arrows.filter { it.machine === at.machine && at.machine.events.getValue(it.event).tier == tier }.map { it.trans.target }.distinct()
            for (to in targets) if (to != t.target) out += Mutant("retarget ${at.label} ${t.target}->$to", p.replacing(at, t.copy(target = to)))
            t.actions.forEachIndexed { j, a -> out += Mutant("drop-action ${at.label} $a", p.replacing(at, t.copy(actions = t.actions.filterIndexed { k, _ -> k != j }))) }
            if (t.guard != null) {
                val g = at.machine.guards[t.guard]
                if (g != null) {
                    val flipped = "${g.name}~not"
                    val guards = at.machine.guards + (flipped to GuardDef(flipped, g.reads, Spec.NotS(g.spec), "not (${g.note})"))
                    out += Mutant("flip-guard ${at.label} (${t.guard})", p.replacing(at, t.copy(guard = flipped), guards))
                }
            }
        }
        // a comparison of a guard that a flow-tier arrow uses: each operator to its neighbours
        val used = arrows.mapNotNull { a -> a.trans.guard?.let { a.machine to it } }.distinct()
        for ((m, gn) in used) {
            val g = m.guards[gn] ?: continue
            val found = cmps(g.spec)
            val name = if (p.machines.values.count { gn in it.guards } > 1) "${m.name}.$gn" else gn
            found.forEachIndexed { n, c ->
                for (op in NEIGHBOURS.getValue(c.op)) {
                    val id = "flip-cmp $name${if (found.size > 1) "#$n" else ""} ${c.op} -> $op"
                    out += Mutant(id, p.with(m.copy(guards = m.guards + (gn to g.copy(spec = withOp(g.spec, n, op))))))
                }
            }
        }
        return out
    }
}
