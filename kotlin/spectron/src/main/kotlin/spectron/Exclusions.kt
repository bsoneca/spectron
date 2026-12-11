package spectron

import spectron.kernel.Expr
import spectron.kernel.PropDef
import spectron.kernel.Program
import spectron.kernel.Spec

/** Observation exclusions are refused when the program names the field: a read, guard, action or property needs it. */
object Exclusions {
    fun refuse(program: Program, exclude: Map<String, Set<String>>) {
        val named = HashMap<String, HashMap<String, String>>()
        fun name(machine: String, field: String, why: String) { named.getOrPut(machine) { HashMap() }.putIfAbsent(field, why) }
        fun expr(machine: String, e: Expr, why: String) {
            val m = program.machines.getValue(machine)
            when (e) {
                is Expr.OwnField -> name(machine, e.name, why)
                is Expr.ReadField -> name(m.reads.getValue(e.read).of, e.field, why)
                else -> {}
            }
        }
        fun spec(machine: String, s: Spec, why: String) {
            when (s) {
                is Spec.FieldS -> name(machine, s.field, why)
                is Spec.NotS -> spec(machine, s.spec, why)
                is Spec.AllS -> s.specs.forEach { spec(machine, it, why) }
                is Spec.AnyS -> s.specs.forEach { spec(machine, it, why) }
                is Spec.CmpS -> { expr(machine, s.a, why); expr(machine, s.b, why) }
                // a rule reads the fields it declares, and only those
                is Spec.RuleS -> s.fields.forEach { name(machine, it, why) }
                else -> {}
            }
        }
        for (m in program.machines.values) {
            for (r in m.reads.values) {
                val why = "read ${r.name}"
                r.match.forEach { (their, my) -> name(r.of, their, why); name(m.name, my, why) }
                r.within?.let { name(r.of, it.field, why) }
                r.orderBy?.let { name(r.of, it, why) }
            }
            for (g in m.guards.values) spec(m.name, g.spec, "guard ${g.name}")
            for ((an, steps) in m.actions) for (s in steps) {
                val why = "action $an"
                when (s) {
                    is spectron.kernel.Step.SetF -> { name(m.name, s.field, why); expr(m.name, s.value, why) }
                    // a rule that writes fields reads the fields it declares and writes the ones it names
                    is spectron.kernel.Step.Reduce -> { s.fields.forEach { name(m.name, it, why) }; s.writes.forEach { name(m.name, it, why) } }
                    is spectron.kernel.Step.Effect -> s.payload.forEach { expr(m.name, it.second, why) }
                    is spectron.kernel.Step.Spawn -> { expr(m.name, s.key, why); s.input.forEach { (n, e) -> name(s.machine, n, why); expr(m.name, e, why) } }
                    is spectron.kernel.Step.Send -> expr(m.name, s.key, why)
                }
            }
        }
        for (p in program.properties) {
            val why = "property ${p.name}"
            when (p) {
                is PropDef.TracesTo -> { name(p.machine, p.same, why); name(p.every.machine, p.same, why); p.every.where?.let { spec(p.every.machine, it, why) } }
                is PropDef.Fresh -> { name(p.machine, p.same, why); name(p.every.machine, p.same, why); p.every.where?.let { spec(p.every.machine, it, why) } }
                else -> {}
            }
        }
        for ((machine, fields) in exclude) {
            val m = program.machines[machine] ?: throw ReplayError("observe.exclude: no machine $machine")
            for (f in fields) {
                if (f !in m.context) throw ReplayError("observe.exclude: $machine has no field $f")
                named[machine]?.get(f)?.let { throw ReplayError("observe.exclude: $machine.$f is named by $it, so it cannot be left out of the comparison") }
            }
        }
    }
}
