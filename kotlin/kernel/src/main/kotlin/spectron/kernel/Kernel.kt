package spectron.kernel

// The kernel: a pure function from (world, command) to a commit or a refusal. It runs on the program JSON;
// a `create` may name a start state (program `startIn`); `env` sends (tier "env", a move another
// writer makes); a read may order by a field; the property kind `stays`.

sealed interface Cmd {
    data class Create(val machine: String, val key: Int, val input: Map<String, Any>, val state: String? = null) : Cmd
    data class Send(val machine: String, val key: Int, val event: String, val payload: Map<String, Any> = emptyMap()) : Cmd
    data class Env(val machine: String, val key: Int, val event: String) : Cmd
    data class Advance(val to: Long) : Cmd
}

fun Cmd.describe(): String = when (this) {
    is Cmd.Create -> "create $machine/$key $input" + (state?.let { " in $it" } ?: "")
    is Cmd.Send -> "send $machine/$key $event" + if (payload.isEmpty()) "" else " $payload"
    is Cmd.Env -> "env $machine/$key $event"
    is Cmd.Advance -> "advance the clock to $to"
}

data class Violation(val property: String, val detail: String)

/** The result of one commit. A refused command leaves `world` unchanged. `reason` is "" when applied. */
class Outcome(
    val world: World,
    val applied: Boolean,
    val reason: String = "",
    val violations: List<Violation> = emptyList(),
    val dropped: List<String> = emptyList(),
    /** Every instance a commit wrote into (inserted or moved), in order, with the state it was entered in. */
    val writes: List<Pair<Ref, String>> = emptyList(),
)

const val MAX_DELIVERIES = 16
const val NO_DROPPED_TRIGGERS = "no_dropped_triggers"

private class Refuse(val reason: String) : RuntimeException(reason, null, false, false)
private sealed interface Delivery
private data class SpawnD(val machine: MachineDef, val key: Int, val input: Map<String, Any?>, val cause: Ref?, val state: String?) : Delivery
private data class SendD(val machine: MachineDef, val key: Int, val event: EventDef, val payload: Map<String, Any?>, val cause: Ref?, val fromOutside: Boolean) : Delivery

fun norm(v: Any?): Any? = when (v) { null -> null; is Boolean -> v; is Number -> v.toLong(); else -> throw IllegalArgumentException("value $v is neither an int nor a bool") }
private fun normMap(m: Map<String, Any?>): Map<String, Any?> = m.mapValues { norm(it.value) }

class Kernel(val program: Program, private val rules: Rules = program.answers) {
    /** Every guard evaluation, refused commits included. */
    var guardEvaluations = 0L

    fun initialWorld() = World(program.now0)

    fun commit(world: World, cmd: Cmd): Outcome = try {
        Run(world).run(cmd)
    } catch (r: Refuse) {
        Outcome(world, false, r.reason)
    } catch (e: IllegalArgumentException) {
        Outcome(world, false, e.message ?: "bad command")
    }

    /**
     * One delivery of an event of any tier to an instance, as a `send` action would make it, with a refusal for an event the state does not
     * take (a table line: one arrow on its own). A refused delivery leaves the world.
     */
    fun deliver(world: World, machine: String, key: Int, event: String, payload: Map<String, Any> = emptyMap()): Outcome = try {
        Run(world).delivery(machine, key, event, payload)
    } catch (r: Refuse) {
        Outcome(world, false, r.reason)
    } catch (e: IllegalArgumentException) {
        Outcome(world, false, e.message ?: "bad command")
    }

    /** The worlds after each command of a sequence (refusals keep the world), for reports. */
    fun replay(cmds: List<Cmd>, from: World = initialWorld()): List<Pair<Outcome, World>> {
        var w = from
        return cmds.map { c -> val o = commit(w, c); w = o.world; o to w }
    }

    /** Commands enabled in a world, within bounds: creates (next unused key, in order; every start state), every outside event with every payload, env events, advances. */
    fun enabledCommands(world: World): List<Cmd> {
        val b = program.bounds
        val out = mutableListOf<Cmd>()
        for (m in program.machines.values) {
            if (m.spawnedBy == Tier.OUTSIDE) {
                val existing = world.instancesOf(m.name)
                if (existing < b.instances) {
                    val domains = m.input.map { n -> n to program.domain(n, m.context[n] ?: Ty.INT) }
                    val states: List<String?> = m.startIn ?: listOf(null)
                    for (input in product(domains)) for (s in states) out += Cmd.Create(m.name, existing + 1, input, s)
                }
            }
            for (ref in world.rows.keys) if (ref.machine == m.name) {
                for (e in m.events.values) when (e.tier) {
                    Tier.OUTSIDE -> for (payload in product(e.payload.map { (n, t) -> n to program.domain(n, t) })) out += Cmd.Send(m.name, ref.key, e.name, payload)
                    Tier.ENV -> out += Cmd.Env(m.name, ref.key, e.name)
                    Tier.INSIDE -> {}
                }
            }
        }
        for (c in b.clock) if (c > world.now) out += Cmd.Advance(c)
        return out
    }

    /** Every combination of the domains; a null value (an absent `int?`) leaves its key out of the map. */
    fun product(domains: List<Pair<String, List<Any?>>>): List<Map<String, Any>> =
        domains.fold(listOf(emptyMap())) { acc, (name, values) -> acc.flatMap { m -> values.map { v -> if (v == null) m else m + (name to v) } } }

    private inner class Run(private val start: World) {
        val rows = LinkedHashMap(start.rows)
        val entered = LinkedHashMap(start.ghost.entered)
        val evidence = LinkedHashMap(start.ghost.evidence)
        val outboxNew = mutableListOf<Out>()
        val dropped = mutableListOf<String>()
        val touched = LinkedHashMap<Ref, String>() // refs written in this commit -> the state they are in now
        val moved = LinkedHashMap<Ref, String>()   // refs that moved: first state before this commit
        val writes = mutableListOf<Pair<Ref, String>>()
        val created = HashSet<Ref>()
        val now = start.now

        fun run(cmd: Cmd): Outcome {
            val queue = ArrayDeque<Delivery>()
            when (cmd) {
                is Cmd.Advance -> {
                    if (cmd.to <= now) throw Refuse("advance to ${cmd.to} is not after now=$now")
                    return Outcome(start.copy(now = cmd.to), true)
                }
                is Cmd.Create -> {
                    val m = machine(cmd.machine)
                    if (m.spawnedBy != Tier.OUTSIDE) throw Refuse("${m.name} is spawned from inside")
                    for (n in cmd.input.keys) if (n !in m.input) throw Refuse("$n is not an input of ${m.name}")
                    if (cmd.state != null && (m.startIn == null || cmd.state !in m.startIn)) throw Refuse("${m.name} cannot start in ${cmd.state}")
                    queue += SpawnD(m, cmd.key, normMap(cmd.input), null, cmd.state)
                }
                is Cmd.Send -> {
                    val m = machine(cmd.machine)
                    val e = m.events[cmd.event] ?: throw Refuse("${m.name} has no event ${cmd.event}")
                    if (e.tier != Tier.OUTSIDE) throw Refuse("${m.name}.${e.name} is not an outside event")
                    queue += SendD(m, cmd.key, e, normMap(cmd.payload), null, true)
                }
                is Cmd.Env -> {
                    val m = machine(cmd.machine)
                    val e = m.events[cmd.event] ?: throw Refuse("${m.name} has no event ${cmd.event}")
                    if (e.tier != Tier.ENV) throw Refuse("${m.name}.${e.name} is not an env event")
                    queue += SendD(m, cmd.key, e, emptyMap(), null, true)
                }
            }
            return drain(queue)
        }

        fun delivery(machineName: String, key: Int, event: String, payload: Map<String, Any>): Outcome {
            val m = machine(machineName)
            val e = m.events[event] ?: throw Refuse("${m.name} has no event $event")
            return drain(ArrayDeque(listOf<Delivery>(SendD(m, key, e, normMap(payload), null, true))))
        }

        private fun drain(queue: ArrayDeque<Delivery>): Outcome {
            var deliveries = 0
            while (queue.isNotEmpty()) {
                if (++deliveries > MAX_DELIVERIES) throw Refuse("trigger cycle: more than $MAX_DELIVERIES deliveries")
                when (val d = queue.removeFirst()) {
                    is SpawnD -> spawn(d)
                    is SendD -> send(d, queue)
                }
            }
            val world = World(now, rows, start.outbox + outboxNew, Ghost(entered, evidence))
            return Outcome(world, true, "", violations(), dropped.toList(), writes.toList())
        }

        fun machine(name: String) = program.machines[name] ?: throw Refuse("no machine $name")
        fun evidenceOf(ref: Ref?): Set<Evid> = ref?.let { evidence[it] } ?: emptySet()

        fun spawn(d: SpawnD) {
            val ref = Ref(d.machine.name, d.key)
            if (ref in rows) throw Refuse("$ref already exists")
            val fields = LinkedHashMap<String, Any?>()
            for ((name, ty) in d.machine.context) {
                fields[name] = when {
                    name == d.machine.key -> d.key.toLong()
                    name in d.input -> d.input[name]
                    ty == Ty.BOOL -> false
                    ty == Ty.OPT_INT -> null
                    else -> throw Refuse("${d.machine.name}.$name is a required int that is neither the key nor an input")
                }
            }
            val state = d.state ?: d.machine.initial
            rows[ref] = Row(state, fields)
            entered[ref] = now
            evidence[ref] = evidenceOf(d.cause)
            touched[ref] = state
            created += ref
            writes += ref to state
        }

        fun send(d: SendD, queue: ArrayDeque<Delivery>) {
            val ref = Ref(d.machine.name, d.key)
            val inst = rows[ref] ?: throw Refuse("no instance $ref")
            val state = d.machine.states.getValue(inst.state)
            var taken: Trans? = null
            var gRows: Map<String, List<Pair<Ref, Row>>> = emptyMap()
            if (!state.final && d.event.name !in state.ignore) {
                for (t in state.on[d.event.name] ?: emptyList()) {
                    val g = t.guard?.let { d.machine.guards.getValue(it) }
                    if (g == null) { taken = t; break }
                    val rr = g.reads.associateWith { query(d.machine.reads.getValue(it), ref, inst.fields) }
                    guardEvaluations++
                    val holds = try { eval(g.spec, d.event.name, inst.fields, d.payload, rr) } catch (e: RulesError) { throw RulesError("guard ${g.name} of ${d.machine.name}: ${e.message}") }
                    if (holds) { taken = t; gRows = rr; break }
                }
            }
            if (taken == null) {
                val why = "${inst.state} ignores ${d.event.name}"
                if (d.fromOutside) throw Refuse(why)
                dropped += "dropped trigger: $ref $why"
                return
            }
            val fields = LinkedHashMap(inst.fields)
            fun value(e: Expr): Any? = operand(e, fields, d.payload, gRows)
            for (a in taken.actions) for (step in d.machine.actions.getValue(a)) when (step) {
                is Step.SetF -> fields[step.field] = value(step.value)
                is Step.Reduce -> {
                    val written = try { rules.reduce(step, d.event.name, fields, d.payload, now) } catch (e: RulesError) { throw RulesError("action $a of ${d.machine.name}: ${e.message}") }
                    for ((f, v) in written) fields[f] = v
                }
                is Step.Effect -> outboxNew += Out(ref, step.name, step.payload.associate { (n, e) -> n to value(e) })
                is Step.Spawn -> queue += SpawnD(machine(step.machine), key(value(step.key)), step.input.associate { (n, e) -> n to value(e) }, ref, null)
                is Step.Send -> {
                    val tm = machine(step.machine)
                    queue += SendD(tm, key(value(step.key)), tm.events.getValue(step.event), emptyMap(), ref, false)
                }
            }
            var ev = (evidence[ref] ?: emptySet()) + evidenceOf(d.cause) + gRows.values.flatten().flatMap { evidence[it.first] ?: emptySet() }
            for (p in program.properties) {
                val (tag, same) = when (p) { is PropDef.TracesTo -> p.tag to p.same; is PropDef.Fresh -> p.tag to p.same; else -> continue }
                if (tag == "${d.machine.name}.${d.event.name}.${taken.guard}") ev = ev + Evid(tag, ref, fields[same], now)
            }
            rows[ref] = Row(taken.target, fields)
            entered[ref] = now
            evidence[ref] = ev
            if (ref !in created) moved.putIfAbsent(ref, inst.state)
            touched[ref] = taken.target
            writes += ref to taken.target
        }

        fun key(v: Any?): Int = (v as? Long)?.takeIf { it in Int.MIN_VALUE..Int.MAX_VALUE }?.toInt() ?: throw Refuse("key $v is not an int")

        /** The read, against the rows as this commit has written them so far. */
        fun query(read: ReadDef, self: Ref, mine: Map<String, Any?>): List<Pair<Ref, Row>> =
            rows.entries.filter { (r, i) -> r != self && r.machine == read.of && matches(read, i, mine) }
                .map { it.key to it.value }
                .sortedWith(
                    if (read.orderBy == null) compareByDescending { it.first.key }
                    else compareByDescending<Pair<Ref, Row>> { (it.second.fields[read.orderBy] as? Long) ?: Long.MIN_VALUE }.thenByDescending { it.first.key },
                )

        fun matches(read: ReadDef, row: Row, mine: Map<String, Any?>): Boolean {
            if (row.state !in read.states) return false
            for ((their, my) in read.match) {
                val a = row.fields[their]; val b = mine[my]
                if (a == null || b == null || a != b) return false
            }
            read.within?.let { w ->
                val at = row.fields[w.field] as? Long ?: return false
                if (at + w.hours <= now) return false
            }
            return true
        }

        fun operand(e: Expr, fields: Map<String, Any?>, payload: Map<String, Any?>, rr: Map<String, List<Pair<Ref, Row>>>): Any? = when (e) {
            is Expr.Now -> now
            is Expr.EventField -> payload[e.name]
            is Expr.OwnField -> fields[e.name]
            is Expr.ReadField -> (rr[e.read] ?: error("read ${e.read} is not one of the guard's reads")).firstOrNull()?.second?.fields?.get(e.field)
            is Expr.Lit -> e.value
        }

        fun eval(s: Spec, event: String?, fields: Map<String, Any?>, payload: Map<String, Any?>, rr: Map<String, List<Pair<Ref, Row>>>): Boolean = when (s) {
            is Spec.CmpS -> {
                val a = operand(s.a, fields, payload, rr); val b = operand(s.b, fields, payload, rr)
                if (a !is Long || b !is Long) false else when (s.op) {
                    "<" -> a < b; "<=" -> a <= b; "==" -> a == b; "!=" -> a != b; ">=" -> a >= b; ">" -> a > b
                    else -> throw IllegalStateException("cmp operator ${s.op}")
                }
            }
            is Spec.FieldS -> fields[s.field] == true
            is Spec.EventS -> payload[s.event] == true
            is Spec.ExistsS -> rr[s.read].orEmpty().isNotEmpty()
            is Spec.NotS -> !eval(s.spec, event, fields, payload, rr)
            is Spec.AllS -> s.specs.all { eval(it, event, fields, payload, rr) }
            is Spec.AnyS -> s.specs.any { eval(it, event, fields, payload, rr) }
            is Spec.RuleS -> rules.verdict(s, event ?: throw IllegalStateException("a rule is asked on an event"), fields, payload, now)
        }

        fun violations(): List<Violation> {
            val out = mutableListOf<Violation>()
            for (p in program.properties) when (p) {
                is PropDef.TracesTo -> for (ref in enteredInto(p.every)) {
                    val r = rows.getValue(ref)
                    if ((evidence[ref] ?: emptySet()).none { it.source == p.tag && it.same == r.fields[p.same] })
                        out += Violation(p.name, "$ref entered ${p.every.state} with no ${p.tag} evidence for ${p.same}=${r.fields[p.same]}")
                }
                is PropDef.Fresh -> for (ref in enteredInto(p.every)) {
                    val r = rows.getValue(ref)
                    val newest = (evidence[ref] ?: emptySet()).filter { it.source == p.tag && it.same == r.fields[p.same] }.maxByOrNull { it.at } ?: continue
                    if (now - newest.at >= p.withinHours)
                        out += Violation(p.name, "$ref entered ${p.every.state} at $now on a proof from ${newest.from} at ${newest.at}: ${now - newest.at}h old, limit ${p.withinHours}h")
                }
                is PropDef.AtMost -> for (ref in outboxNew.filter { it.effect == p.effect && it.ref.machine == p.machine }.map { it.ref }.distinct()) {
                    val n = (start.outbox + outboxNew).count { it.ref == ref && it.effect == p.effect }
                    if (n > p.max) out += Violation(p.name, "$ref emitted $n ${p.effect}, limit ${p.max}")
                }
                is PropDef.Stays -> for ((ref, before) in moved) {
                    val after = rows.getValue(ref).state
                    if (ref.machine == p.machine && before in p.states && after != before)
                        out += Violation(p.name, "$ref left $before for $after")
                }
            }
            if (dropped.isNotEmpty()) out += Violation(NO_DROPPED_TRIGGERS, dropped.first())
            return out
        }

        fun enteredInto(e: Every): List<Ref> = touched.keys.filter { ref ->
            val r = rows[ref] ?: return@filter false
            ref.machine == e.machine && r.state == e.state && (e.where == null || eval(e.where, null, r.fields, emptyMap(), emptyMap()))
        }
    }
}
