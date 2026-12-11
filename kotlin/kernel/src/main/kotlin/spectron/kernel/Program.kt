package spectron.kernel

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import java.nio.file.Files
import java.nio.file.Path

// The program as data: the JSON a flow exports (schema/program.cue, #Program), loaded into plain
// Kotlin values. Loading is tolerant of dangling names (the chart checks report them); the kernel
// is only run on a program whose chart checks pass.

class ProgramError(message: String) : RuntimeException(message)

enum class Ty { INT, BOOL, OPT_INT;
    companion object {
        fun parse(s: String) = when (s) { "int" -> INT; "bool" -> BOOL; "int?" -> OPT_INT; else -> throw ProgramError("unknown type $s") }
    }
}

enum class Tier { OUTSIDE, INSIDE, ENV;
    companion object {
        fun parse(s: String) = when (s) { "outside" -> OUTSIDE; "inside" -> INSIDE; "env" -> ENV; else -> throw ProgramError("unknown tier $s") }
    }
}

sealed interface Spec {
    data class FieldS(val field: String) : Spec
    data class EventS(val event: String) : Spec
    data class ExistsS(val read: String) : Spec
    data class NotS(val spec: Spec) : Spec
    data class AllS(val specs: List<Spec>) : Spec
    data class AnyS(val specs: List<Spec>) : Spec
    /** Compares two values as ints (`<`, `<=`, `==`, `!=`, `>=`, `>`); an absent (null) or non-int operand makes it false for every operator. */
    data class CmpS(val op: String, val a: Expr, val b: Expr) : Spec
    /**
     * A guard written as a rule of the machine's rules file, run by pronto's runtime (see Rules.kt). It is handed the instance's whole context and, of the event's payload,
     * the fields `event` it declares, and the clock when `clock` (in milliseconds). It has no comparison and no part of it the kernel can see inside.
     */
    data class RuleS(val machine: String, val rule: String, val event: List<String>, val clock: Boolean) : Spec {
        val id get() = "$machine.$rule"
    }
}

val CMP_OPS = listOf("<", "<=", "==", "!=", ">=", ">")

sealed interface Expr {
    data object Now : Expr
    data class EventField(val name: String) : Expr
    data class OwnField(val name: String) : Expr
    data class ReadField(val read: String, val field: String) : Expr
    data class Lit(val value: Any) : Expr
}

sealed interface Step {
    data class SetF(val field: String, val value: Expr) : Step
    /** An action's field writes written as a rule: the function `rule` of the machine's rules file, which gets the whole context, the declared `event` payload and `clock` and returns the new values of `writes` (see Rules.kt). */
    data class Reduce(val machine: String, val action: String, val rule: String, val event: List<String>, val clock: Boolean, val writes: List<String>) : Step {
        val id get() = "$machine.$action"
    }
    data class Effect(val name: String, val payload: List<Pair<String, Expr>>) : Step
    data class Spawn(val machine: String, val key: Expr, val input: List<Pair<String, Expr>>) : Step
    data class Send(val machine: String, val key: Expr, val event: String) : Step
}

data class Trans(val target: String, val guard: String?, val actions: List<String>)
data class StateDef(val name: String, val final: Boolean, val on: Map<String, List<Trans>>, val ignore: Set<String>)
data class Within(val field: String, val hours: Long)
data class ReadDef(val name: String, val of: String, val states: List<String>, val match: Map<String, String>, val within: Within?, val orderBy: String?)
/** A guard: its `spec` is data the kernel evaluates, or a `RuleS` (or its negation, in a mutant) pronto's runtime evaluates. */
data class GuardDef(val name: String, val reads: List<String>, val spec: Spec, val note: String)
data class EventDef(val name: String, val tier: Tier, val payload: Map<String, Ty>)

data class MachineDef(
    val name: String,
    val key: String,
    val context: Map<String, Ty>,
    val spawnedBy: Tier,
    val input: List<String>,
    val events: Map<String, EventDef>,
    val initial: String,
    val startIn: List<String>?,
    val states: Map<String, StateDef>,
    val reads: Map<String, ReadDef>,
    val guards: Map<String, GuardDef>,
    val actions: Map<String, List<Step>>,
    /** The rules file (a path as the program names it), when some guard or action is a rule. */
    val rules: String? = null,
)

data class Every(val machine: String, val state: String, val where: Spec?)

sealed interface PropDef {
    val name: String
    val note: String
    data class TracesTo(override val name: String, override val note: String, val every: Every, val machine: String, val event: String, val guard: String, val same: String) : PropDef {
        val tag get() = "$machine.$event.$guard"
    }
    data class Fresh(override val name: String, override val note: String, val every: Every, val machine: String, val event: String, val guard: String, val same: String, val withinHours: Long) : PropDef {
        val tag get() = "$machine.$event.$guard"
    }
    data class AtMost(override val name: String, override val note: String, val effect: String, val machine: String, val max: Int) : PropDef
    data class Stays(override val name: String, override val note: String, val machine: String, val states: List<String>) : PropDef
}

data class Bounds(val instances: Int, val contacts: List<Long>, val clock: List<Long>, val values: Map<String, List<Long>>, val depth: Int?, val clockMs: Long = 3_600_000L)

class Program(
    val name: String,
    val rules: String,
    val machines: Map<String, MachineDef>,
    val properties: List<PropDef>,
    val bounds: Bounds,
    val coverage: Map<String, String>,
    val source: String = "",
    rulesOf: Rules? = null,
) {
    /** Who answers the rule guards: the sidecar when some machine has a rules file (started on the first question), else nobody. A mutant of the program shares its answers. */
    val answers: Rules = rulesOf ?: if (machines.values.any { it.rules != null }) SidecarRules({ this }) else NoRules

    /** Ends the rules sidecar, if one was started (a program with no rule guard has none). */
    fun close() { (answers as? SidecarRules)?.stop() }

    fun machine(name: String) = machines[name] ?: error("no machine $name")
    val now0: Long get() = bounds.clock.firstOrNull() ?: 0L
    fun isComplete(machine: String) = (coverage[machine] ?: "complete") == "complete"

    /** The domain a command enumerates for an int or bool input or payload field named `name`. */
    fun domain(name: String, ty: Ty): List<Any?> = when (ty) {
        Ty.BOOL -> listOf(false, true)
        Ty.OPT_INT -> listOf(null) + (bounds.values[name] ?: bounds.contacts) // absent first: the first enumerated command leaves the field out
        else -> bounds.values[name] ?: bounds.contacts
    }

    companion object {
        private val mapper = ObjectMapper()

        fun load(path: Path): Program = parse(Files.readString(path), path.toString())

        fun parse(json: String, source: String = ""): Program {
            val root = try { mapper.readTree(json) } catch (e: Exception) { throw ProgramError("$source: not JSON" + ((e as? com.fasterxml.jackson.core.JsonProcessingException)?.location?.let { " at line ${it.lineNr} column ${it.columnNr}" } ?: "")) }
            checkRange(root, "", source)
            try { return build(root, source) } catch (e: ProgramError) { throw e } catch (e: Exception) {
                throw ProgramError("$source: not a program: ${e.javaClass.simpleName} ${e.message}")
            }
        }

        /** Every integer of a program is within ±(2^53 - 1), the range both kernels and the schema share: a number outside it is refused, by its path and as written. */
        private val LIMIT = java.math.BigInteger.valueOf(9007199254740991L)
        private fun checkRange(n: JsonNode, path: String, source: String) {
            if (n.isIntegralNumber) {
                if (n.bigIntegerValue().abs() > LIMIT) throw ProgramError("$source: $path is ${n.bigIntegerValue()}, outside the integer range of a program (-9007199254740991 to 9007199254740991)")
            } else if (n.isObject) n.fields().forEach { (k, v) -> checkRange(v, if (path.isEmpty()) k else "$path.$k", source) }
            else if (n.isArray) n.forEachIndexed { i, v -> checkRange(v, if (path.isEmpty()) "$i" else "$path.$i", source) }
        }

        private fun JsonNode.fieldList() = fields().asSequence().map { it.key to it.value }.toList()
        private fun JsonNode.strings() = map { it.asText() }
        private fun JsonNode.longs() = map { it.asLong() }

        private fun build(root: JsonNode, source: String): Program {
            val machines = LinkedHashMap<String, MachineDef>()
            for ((name, m) in root["machines"].fieldList()) machines[name] = machine(name, m)
            val props = root["properties"].fieldList().map { (n, p) -> property(n, p) }
            val b = root["bounds"]
            val values = b["values"]?.fieldList()?.associate { (k, v) -> k to v.longs() } ?: emptyMap()
            val bounds = Bounds(b["instances"].asInt(), b["contacts"]?.longs() ?: emptyList(), b["clock"]?.longs() ?: emptyList(), values, b["depth"]?.asInt(), b["clockMs"]?.asLong() ?: 3_600_000L)
            val coverage = root["coverage"]?.fieldList()?.associate { (k, v) -> k to v.asText() } ?: emptyMap()
            return Program(root["name"].asText(), root["rules"].asText(), machines, props, bounds, coverage, source)
        }

        private fun machine(name: String, m: JsonNode): MachineDef {
            val cfg = m["config"]; val setup = m["setup"]; val types = setup["types"]
            val reads = LinkedHashMap<String, ReadDef>()
            for ((rn, r) in setup["reads"].fieldList()) reads[rn] = ReadDef(
                rn, r["of"].asText(), r["states"].strings(),
                r["match"].fieldList().associate { (k, v) -> k to v.asText() },
                r["within"]?.let { Within(it["field"].asText(), it["hours"].asLong()) },
                r["orderBy"]?.asText(),
            )
            val states = LinkedHashMap<String, StateDef>()
            for ((sn, s) in cfg["states"].fieldList()) {
                val on = LinkedHashMap<String, List<Trans>>()
                s["on"]?.fieldList()?.forEach { (ev, ts) ->
                    on[ev] = ts.map { t -> Trans(t["target"].asText(), t["guard"]?.asText(), t["actions"]?.strings() ?: emptyList()) }
                }
                states[sn] = StateDef(sn, s["type"]?.asText() == "final", on, s["meta"]?.get("ignore")?.strings()?.toSet() ?: emptySet())
            }
            val readNames = reads.keys
            val guards = LinkedHashMap<String, GuardDef>()
            for ((gn, g) in setup["guards"].fieldList()) guards[gn] = GuardDef(
                gn, g["reads"]?.strings() ?: emptyList(),
                if (g.has("rule")) g["rule"].let { r -> Spec.RuleS(name, r["name"].asText(), r["event"].strings(), r["clock"].asBoolean()) } else spec(g["spec"], readNames),
                g["note"]?.asText() ?: "",
            )
            val actions = LinkedHashMap<String, List<Step>>()
            for ((an, steps) in setup["actions"].fieldList()) actions[an] = steps.flatMap { step(it, readNames, name, an) }
            val events = LinkedHashMap<String, EventDef>()
            for ((en, e) in types["events"].fieldList()) events[en] = EventDef(en, Tier.parse(e["tier"].asText()), e["payload"].fieldList().associate { (k, v) -> k to Ty.parse(v.asText()) })
            return MachineDef(
                name, types["key"].asText(), types["context"].fieldList().associate { (k, v) -> k to Ty.parse(v.asText()) },
                Tier.parse(types["spawnedBy"].asText()), types["input"].strings(), events, cfg["initial"].asText(),
                cfg["startIn"]?.strings(), states, reads, guards, actions, m["rules"]?.asText(),
            )
        }

        private fun spec(n: JsonNode, reads: Set<String> = emptySet()): Spec = when {
            n.has("field") -> Spec.FieldS(n["field"].asText())
            n.has("event") -> Spec.EventS(n["event"].asText())
            n.has("exists") -> Spec.ExistsS(n["exists"].asText())
            n.has("not") -> Spec.NotS(spec(n["not"], reads))
            n.has("all") -> Spec.AllS(n["all"].map { spec(it, reads) })
            n.has("anyOf") -> Spec.AnyS(n["anyOf"].map { spec(it, reads) })
            n.has("cmp") -> n["cmp"].let { c ->
                if (c.size() != 3 || c[0].asText() !in CMP_OPS) throw ProgramError("cmp is [op, a, b] with op one of $CMP_OPS: $c")
                Spec.CmpS(c[0].asText(), expr(c[1], reads), expr(c[2], reads))
            }
            else -> throw ProgramError("unknown spec $n")
        }

        private fun expr(n: JsonNode, reads: Set<String>): Expr = when {
            n.isIntegralNumber -> Expr.Lit(n.asLong())
            n.isBoolean -> Expr.Lit(n.asBoolean())
            n.isTextual -> {
                val s = n.asText()
                when {
                    s == "\$now" -> Expr.Now
                    s.startsWith("\$event.") -> Expr.EventField(s.removePrefix("\$event."))
                    '.' in s && s.substringBefore('.') in reads -> Expr.ReadField(s.substringBefore('.'), s.substringAfter('.'))
                    else -> Expr.OwnField(s)
                }
            }
            else -> throw ProgramError("unknown expression $n")
        }

        private fun step(n: JsonNode, reads: Set<String>, machine: String, action: String): List<Step> = when {
            n.has("reduce") -> n["reduce"].let { r -> listOf(Step.Reduce(machine, action, r["name"].asText(), r["event"].strings(), r["clock"].asBoolean(), r["writes"].strings())) }
            n.has("set") -> n["set"].fieldList().map { (f, e) -> Step.SetF(f, expr(e, reads)) }
            n.has("effect") -> listOf(Step.Effect(n["effect"].asText(), n["payload"]?.fieldList()?.map { (k, e) -> k to expr(e, reads) } ?: emptyList()))
            n.has("spawn") -> n["spawn"].let { s ->
                listOf(Step.Spawn(s["machine"].asText(), expr(s["key"], reads), s["input"]?.fieldList()?.map { (k, e) -> k to expr(e, reads) } ?: emptyList()))
            }
            n.has("send") -> n["send"].let { s -> listOf(Step.Send(s["machine"].asText(), expr(s["key"], reads), s["event"].asText())) }
            else -> throw ProgramError("unknown action step $n")
        }

        private fun every(n: JsonNode) = Every(n["machine"].asText(), n["state"].asText(), n["where"]?.let(::spec))

        private fun property(name: String, p: JsonNode): PropDef {
            val note = p["note"]?.asText() ?: ""
            return when {
                p.has("tracesTo") -> p["tracesTo"].let { t -> PropDef.TracesTo(name, note, every(p["every"]), t["machine"].asText(), t["event"].asText(), t["guard"].asText(), t["same"].asText()) }
                p.has("fresh") -> p["fresh"].let { t -> PropDef.Fresh(name, note, every(p["every"]), t["machine"].asText(), t["event"].asText(), t["guard"].asText(), t["same"].asText(), t["withinHours"].asLong()) }
                p.has("effect") -> PropDef.AtMost(name, note, p["effect"].asText(), p["machine"].asText(), p["max"].asInt())
                p.has("stays") -> PropDef.Stays(name, note, p["stays"]["machine"].asText(), p["stays"]["states"].strings())
                else -> throw ProgramError("unknown property kind in $name")
            }
        }
    }
}
