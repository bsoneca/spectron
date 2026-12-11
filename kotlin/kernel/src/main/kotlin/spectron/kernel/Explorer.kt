package spectron.kernel

// Check 1: the specification alone. The chart checks of every machine together, then a
// breadth-first exploration from the empty world (so each counterexample is a shortest
// sequence), counting every guard evaluation.

data class ChartCheck(val check: String, val ok: Boolean, val detail: String)

data class PropResult(val ok: Boolean, val ledger: List<Cmd>? = null, val detail: String? = null)

data class SpecResult(
    val program: Program,
    val worlds: Int,
    val commits: Int,
    val chart: List<ChartCheck>,
    val guardEvaluations: Long,
    val unreached: List<String>,
    val properties: Map<String, PropResult>,
    /** False when the chart checks failed and exploration was skipped. */
    val explored: Boolean,
    /** True when `bounds.depth` stopped the exploration before a fixpoint. */
    val depthLimited: Boolean,
)

class Explorer(private val program: Program) {
    fun run(): SpecResult {
        val chart = ChartChecks(program).run()
        if (!chart.all { it.ok }) {
            val props = (program.properties.map { it.name } + NO_DROPPED_TRIGGERS).associateWith { PropResult(true) }
            return SpecResult(program, 0, 0, chart, 0, emptyList(), props, false, false)
        }
        return explore(chart)
    }

    private fun explore(chart: List<ChartCheck>): SpecResult {
        val kernel = Kernel(program)
        val parent = ArrayList<Int>()
        val cmds = ArrayList<Cmd?>()
        val depths = ArrayList<Int>()
        val seen = HashSet<Pair<Long, Long>>()
        val queue = ArrayDeque<Pair<Int, World>>()
        fun add(world: World, par: Int, cmd: Cmd?) {
            if (!seen.add(world.digest())) return
            parent += par; cmds += cmd; depths += if (par < 0) 0 else depths[par] + 1
            queue += (parent.size - 1) to world
        }
        fun ledger(index: Int, last: Cmd?): List<Cmd> {
            val out = ArrayList<Cmd>()
            if (last != null) out += last
            var i = index
            while (parent[i] >= 0) { cmds[i]?.let { out += it }; i = parent[i] }
            return out.reversed()
        }

        val properties = LinkedHashMap<String, PropResult>()
        for (p in program.properties) properties[p.name] = PropResult(true)
        properties[NO_DROPPED_TRIGGERS] = PropResult(true)
        val witnesses = HashSet<String>()
        var commits = 0
        var depthLimited = false
        val limit = program.bounds.depth

        add(kernel.initialWorld(), -1, null)
        while (queue.isNotEmpty()) {
            val (index, world) = queue.removeFirst()
            if (limit != null && depths[index] >= limit) { depthLimited = true; continue }
            for (cmd in kernel.enabledCommands(world)) {
                val o = kernel.commit(world, cmd)
                if (!o.applied) continue
                commits++
                for (v in o.violations) if (properties[v.property]?.ok == true) properties[v.property] = PropResult(false, ledger(index, cmd), v.detail)
                for ((ref, st) in o.writes) witnesses += "${ref.machine}.$st"
                add(o.world, index, cmd)
            }
        }
        val unreached = program.machines.values.flatMap { m -> m.states.keys.map { "${m.name}.$it" } }.filter { it !in witnesses }
        return SpecResult(program, parent.size, commits, chart, kernel.guardEvaluations, unreached, properties, true, depthLimited)
    }
}

// ---- chart checks ------------------------------------------------------------------------

class ChartChecks(private val program: Program) {
    private val machines get() = program.machines.values

    fun run(): List<ChartCheck> = listOf(
        check("1 reachable states, targets exist") { reachable() },
        check("2 final states have no moves") { finals() },
        check("3 every (state, event) is a move or an ignore, never both") { complete() },
        check("4 names, reads and read references resolve") { names() },
        check("5 inside events have senders, inside spawns a spawner") { triggers() },
        check("6 reads are used, properties name what exists") { properties() },
    )

    private fun check(name: String, f: () -> List<String>): ChartCheck {
        val problems = f()
        return ChartCheck(name, problems.isEmpty(), if (problems.isEmpty()) "ok" else problems.joinToString("; "))
    }

    private fun reachable(): List<String> = machines.flatMap { m ->
        val problems = mutableListOf<String>()
        if (m.initial !in m.states) problems += "${m.name}: initial ${m.initial} is not a state"
        for (s in m.startIn ?: emptyList()) if (s !in m.states) problems += "${m.name}: startIn $s is not a state"
        for (s in m.states.values) for ((ev, ts) in s.on) for (t in ts) if (t.target !in m.states) problems += "${m.name}: ${s.name}.$ev targets ${t.target}, not a state of ${m.name}"
        // seeds: where an instance can be born (initial, and every startIn state)
        val seeds = (listOf(m.initial) + (m.startIn ?: emptyList())).filter { it in m.states }.toSet()
        val seen = seeds.toMutableSet()
        val todo = ArrayDeque(seeds)
        while (todo.isNotEmpty()) {
            val s = todo.removeFirst()
            for (ts in m.states[s]?.on?.values ?: emptyList()) for (t in ts) if (t.target in m.states && seen.add(t.target)) todo += t.target
        }
        for (s in m.states.keys) if (s !in seen) problems += "${m.name}: state $s is not reachable from ${m.initial}"
        problems
    }

    private fun finals(): List<String> = machines.flatMap { m ->
        m.states.values.filter { it.final }.flatMap { s -> s.on.keys.map { "${m.name}: final state ${s.name} has a move on $it" } }
    }

    private fun complete(): List<String> = machines.flatMap { m ->
        val problems = mutableListOf<String>()
        for (s in m.states.values.filter { !it.final }) for (e in m.events.values) {
            val moved = e.name in s.on
            val ignored = e.name in s.ignore
            // An env event is the rest of the row's life: a state with no arrow for it simply has none.
            if (!moved && !ignored && e.tier != Tier.ENV) problems += "${m.name}: ${s.name} neither moves nor ignores ${e.name}"
            if (moved && ignored) problems += "${m.name}: ${s.name} both moves and ignores ${e.name}"
        }
        problems
    }

    private fun specNames(s: Spec): List<Spec> = when (s) {
        is Spec.NotS -> listOf(s) + specNames(s.spec)
        is Spec.AllS -> listOf<Spec>(s) + s.specs.flatMap(::specNames)
        is Spec.AnyS -> listOf<Spec>(s) + s.specs.flatMap(::specNames)
        else -> listOf(s)
    }

    private fun names(): List<String> = machines.flatMap { m ->
        val problems = mutableListOf<String>()
        if (m.key !in m.context) problems += "${m.name}: key ${m.key} is not a field"
        for (n in m.input) if (n !in m.context) problems += "${m.name}: input $n is not a field"
        for (r in m.reads.values) {
            val of = program.machines[r.of]
            if (of == null) { problems += "${m.name}.${r.name}: reads machine ${r.of}, not in the program"; continue }
            for (s in r.states) if (s !in of.states) problems += "${m.name}.${r.name}: $s is not a state of ${of.name}"
            for ((their, my) in r.match) {
                if (their !in of.context) problems += "${m.name}.${r.name}: $their is not a field of ${of.name}"
                if (my !in m.context) problems += "${m.name}.${r.name}: $my is not a field of ${m.name}"
            }
            r.within?.let { w -> if (w.field !in of.context) problems += "${m.name}.${r.name}: ${w.field} is not a field of ${of.name}" }
            r.orderBy?.let { f -> if (f !in of.context) problems += "${m.name}.${r.name}: orderBy $f is not a field of ${of.name}" else if (of.context[f] == Ty.BOOL) problems += "${m.name}.${r.name}: orderBy $f is not an int field of ${of.name}" }
        }
        for (g in m.guards.values) {
            for (r in g.reads) if (r !in m.reads) problems += "${m.name}.${g.name}: names a read $r that ${m.name} does not declare"
            for (s in specNames(g.spec)) when (s) {
                is Spec.FieldS -> if (m.context[s.field] != Ty.BOOL) problems += "${m.name}.${g.name}: field ${s.field} is not a bool of ${m.name}"
                is Spec.ExistsS -> if (s.read !in g.reads) problems += "${m.name}.${g.name}: exists ${s.read}, which the guard does not read"
                is Spec.CmpS -> for (e in listOf(s.a, s.b)) when (e) {
                    is Expr.OwnField -> if (e.name !in m.context) problems += "${m.name}.${g.name}: cmp names ${e.name}, not a field of ${m.name}"
                    is Expr.ReadField -> {
                        val read = m.reads[e.read]
                        if (e.read !in g.reads) problems += "${m.name}.${g.name}: cmp names ${e.read}.${e.field}, but the guard does not read ${e.read}"
                        else if (read != null && program.machines[read.of]?.context?.containsKey(e.field) == false) problems += "${m.name}.${g.name}: cmp names ${e.read}.${e.field}, not a field of ${read.of}"
                    }
                    else -> {}
                }
                is Spec.RuleS -> {
                    if (m.rules == null) problems += "${m.name}.${g.name}: is a rule, and ${m.name} names no rules file"
                    for (f in s.fields) if (f !in m.context) problems += "${m.name}.${g.name}: rule ${s.rule} reads ${f}, not a field of ${m.name}"
                    if (g.reads.isNotEmpty()) problems += "${m.name}.${g.name}: a rule reads nothing of other instances"
                }
                else -> {}
            }
        }
        for (g in m.guards.values) for (r in g.spec.ruleOf().let { listOfNotNull(it) }) {
            val other = m.guards.values.firstOrNull { it.name < g.name && it.spec.ruleOf()?.let { o -> o.rule == r.rule && o != r } == true }
            if (other != null) problems += "${m.name}.${g.name}: names rule ${r.rule} with other reads than ${other.name} does"
        }
        if (m.rules != null && m.guards.values.none { it.spec.ruleOf() != null } && m.actions.values.none { steps -> steps.any { it is Step.Reduce } }) problems += "${m.name}: names the rules file ${m.rules} and no guard or action is a rule"
        for ((a, steps) in m.actions) {
            val reduces = steps.filterIsInstance<Step.Reduce>()
            if (reduces.size > 1) problems += "${m.name}.$a: is more than one rule: an action's writes are one rule"
            if (reduces.isNotEmpty() && steps.any { it is Step.SetF }) problems += "${m.name}.$a: writes both as a rule and as set steps: an action's writes are one or the other"
            for (x in reduces) {
                if (m.rules == null) problems += "${m.name}.$a: is a rule, and ${m.name} names no rules file"
                for (f in x.fields) if (f !in m.context) problems += "${m.name}.$a: rule ${x.rule} reads $f, not a field of ${m.name}"
                if (x.writes.isEmpty()) problems += "${m.name}.$a: rule ${x.rule} writes no field"
                for (f in x.writes) if (f !in m.context) problems += "${m.name}.$a: rule ${x.rule} writes $f, not a field of ${m.name}"
            }
        }
        for (st in m.states.values) {
            for (e in st.ignore) if (e !in m.events) problems += "${m.name}: ${st.name} ignores $e, not an event of ${m.name}"
            for ((ev, ts) in st.on) {
                val event = m.events[ev]
                if (event == null) { problems += "${m.name}: ${st.name}.$ev is not an event of ${m.name}"; continue }
                for (t in ts) {
                    val g = t.guard?.let { gn -> m.guards[gn].also { if (it == null) problems += "${m.name}: ${st.name}.$ev names guard $gn, not a guard of ${m.name}" } }
                    if (g != null) for (s in specNames(g.spec)) {
                        if (s is Spec.EventS && s.event !in event.payload) problems += "${m.name}.${g.name}: payload ${s.event} is not carried by $ev"
                        if (s is Spec.CmpS) for (e in listOf(s.a, s.b)) if (e is Expr.EventField && e.name !in event.payload)
                            problems += "${m.name}.${g.name}: cmp names payload ${e.name}, not carried by $ev"
                        if (s is Spec.RuleS) for (f in s.event) if (f !in event.payload) problems += "${m.name}.${g.name}: rule ${s.rule} reads payload $f, not carried by $ev"
                    }
                    if (t.actions.any { a -> m.actions[a]?.any { it is Step.Reduce } == true } && t.actions.count { a -> m.actions[a]?.any { it is Step.Reduce || it is Step.SetF } == true } > 1)
                        problems += "${m.name}: ${st.name}.$ev runs an action that is a rule and another that writes fields: an event updates the context once"
                    for (a in t.actions) {
                        val steps = m.actions[a]
                        if (steps == null) { problems += "${m.name}: ${st.name}.$ev names action $a, not an action of ${m.name}"; continue }
                        for (step in steps) {
                            if (step is Step.Reduce) for (f in step.event) if (f !in event.payload) problems += "${m.name}.$a: rule ${step.rule} reads payload $f, not carried by $ev"
                            for (e in exprs(step)) when (e) {
                                is Expr.OwnField -> if (e.name !in m.context) problems += "${m.name}.$a: ${e.name} is not a field of ${m.name}"
                                is Expr.ReadField -> if (g?.reads?.contains(e.read) != true) problems += "${m.name}.$a: reads ${e.read}, which the guard of ${st.name}.$ev does not declare"
                                is Expr.EventField -> if (e.name !in event.payload) problems += "${m.name}.$a: payload ${e.name} is not carried by $ev"
                                else -> {}
                            }
                            if (step is Step.SetF && step.field !in m.context) problems += "${m.name}.$a: sets ${step.field}, not a field of ${m.name}"
                        }
                    }
                }
            }
        }
        problems.distinct()
    }

    private fun exprs(s: Step): List<Expr> = when (s) {
        is Step.SetF -> listOf(s.value)
        is Step.Reduce -> emptyList()
        is Step.Effect -> s.payload.map { it.second }
        is Step.Spawn -> listOf(s.key) + s.input.map { it.second }
        is Step.Send -> listOf(s.key)
    }

    private fun triggers(): List<String> {
        val problems = mutableListOf<String>()
        val steps = machines.flatMap { m -> m.states.values.flatMap { st -> st.on.values.flatten().flatMap { t -> t.actions.flatMap { a -> m.actions[a] ?: emptyList() } } } }
        for (s in steps) {
            if (s is Step.Send) {
                val tm = program.machines[s.machine]
                val e = tm?.events?.get(s.event)
                if (tm == null) problems += "send targets ${s.machine}, not a machine of the program"
                else if (e == null) problems += "send ${s.machine}.${s.event}: not an event of ${s.machine}"
                else if (e.tier != Tier.INSIDE) problems += "send ${s.machine}.${s.event}: not an inside event"
            }
            if (s is Step.Spawn) {
                val tm = program.machines[s.machine]
                if (tm == null) { problems += "spawn targets ${s.machine}, not a machine of the program"; continue }
                if (tm.spawnedBy != Tier.INSIDE) problems += "spawn ${s.machine}: not an inside-spawned machine"
                val supplied = s.input.map { it.first }
                for (n in tm.input) if (tm.context[n] == Ty.INT && n !in supplied) problems += "spawn ${s.machine}: does not supply required input $n"
                for (n in supplied) if (n !in tm.input) problems += "spawn ${s.machine}: supplies $n, which is not an input of ${s.machine}"
            }
        }
        for (m in machines) {
            for (e in m.events.values) {
                if (e.tier == Tier.INSIDE && steps.none { it is Step.Send && it.machine == m.name && it.event == e.name }) problems += "${m.name}.${e.name} is inside but nothing sends it"
                if (e.tier == Tier.ENV && e.payload.isNotEmpty()) problems += "${m.name}.${e.name} is an env event and carries a payload"
            }
            if (m.spawnedBy == Tier.INSIDE && steps.none { it is Step.Spawn && it.machine == m.name }) problems += "${m.name} is spawned from inside but nothing spawns it"
        }
        return problems
    }

    private fun properties(): List<String> {
        val problems = mutableListOf<String>()
        for (m in machines) for (r in m.reads.values) if (m.guards.values.none { r.name in it.reads }) problems += "${m.name}.${r.name}: no guard uses this read"
        for (c in program.coverage.keys) if (c !in program.machines) problems += "coverage names $c, not a machine"
        fun whereFields(machine: MachineDef, s: Spec?): List<String> = when (s) {
            null -> emptyList()
            is Spec.FieldS -> if (s.field in machine.context) emptyList() else listOf("${machine.name} has no field ${s.field}")
            is Spec.NotS -> whereFields(machine, s.spec)
            is Spec.AllS -> s.specs.flatMap { whereFields(machine, it) }
            is Spec.AnyS -> s.specs.flatMap { whereFields(machine, it) }
            else -> listOf("a where clause may only name fields: $s")
        }
        for (p in program.properties) {
            fun source(machine: String, event: String, guard: String, same: String, every: Every) {
                val sm = program.machines[machine]
                if (sm == null) { problems += "${p.name}: machine $machine is not in the program"; return }
                if (event !in sm.events) problems += "${p.name}: $event is not an event of $machine"
                if (guard !in sm.guards) problems += "${p.name}: $guard is not a guard of $machine"
                if (same !in sm.context) problems += "${p.name}: $machine has no field $same"
                val em = program.machines[every.machine]
                if (em == null) { problems += "${p.name}: machine ${every.machine} is not in the program"; return }
                if (same !in em.context) problems += "${p.name}: ${em.name} has no field $same"
                if (every.state !in em.states) problems += "${p.name}: ${every.state} is not a state of ${em.name}"
                if (sm.states.values.none { st -> st.on[event]?.any { it.guard == guard } == true }) problems += "${p.name}: no move of $machine on $event uses $guard"
                problems += whereFields(em, every.where).map { "${p.name}: $it" }
            }
            when (p) {
                is PropDef.TracesTo -> source(p.machine, p.event, p.guard, p.same, p.every)
                is PropDef.Fresh -> source(p.machine, p.event, p.guard, p.same, p.every)
                is PropDef.AtMost -> {
                    val pm = program.machines[p.machine]
                    if (pm == null) problems += "${p.name}: machine ${p.machine} is not in the program"
                    else if (pm.states.values.none { st -> st.on.values.flatten().any { t -> t.actions.any { a -> pm.actions[a]?.any { it is Step.Effect && it.name == p.effect } == true } } })
                        problems += "${p.name}: no move of ${p.machine} emits ${p.effect}"
                }
                is PropDef.Stays -> {
                    val pm = program.machines[p.machine]
                    if (pm == null) problems += "${p.name}: machine ${p.machine} is not in the program"
                    else for (s in p.states) if (s !in pm.states) problems += "${p.name}: $s is not a state of ${p.machine}"
                }
            }
        }
        return problems.distinct()
    }
}
