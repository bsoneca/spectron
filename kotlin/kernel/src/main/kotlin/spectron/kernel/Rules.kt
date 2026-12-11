package spectron.kernel

import com.fasterxml.jackson.databind.ObjectMapper
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.nio.charset.StandardCharsets
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

// Guards, and the field writes of actions, written as pronto rules. The kernel does not evaluate a rule: it asks `Rules`, whose one implementation (`SidecarRules`) puts the question to a sidecar
// process (`spectron _rules-sidecar`, the binary: SPECTRON names it, else `spectron` on the PATH) that runs the author's rule in pronto's released runtime. An error of any kind (the sidecar ends, a rule throws, answers a
// non-boolean, or is missing from the file; a reducer returns what its contract does not allow) is a `RulesError` naming the guard or the action: never a verdict, never a no-op.

class RulesError(message: String) : RuntimeException(message)

interface Rules {
    /** Whether the rule holds when `event` reaches an instance with these fields, carrying this payload, at this time (hours); the rule reads only what `rule` declares. */
    fun verdict(rule: Spec.RuleS, event: String, fields: Map<String, Any?>, payload: Map<String, Any?>, now: Long): Boolean

    /**
     * The new value of each field the reducer `step` writes (null for an `int?` it wrote as absent), when `event` reaches an instance with these fields, carrying this payload, at this time (hours);
     * the rule reads only what `step` declares. An absent optional integer is handed as Number.MIN_SAFE_INTEGER, and written back as absent.
     */
    fun reduce(step: Step.Reduce, event: String, fields: Map<String, Any?>, payload: Map<String, Any?>, now: Long): Map<String, Any?>

    /** What was asked and what it cost; null for a program with no rule. */
    val stats: RulesStats? get() = null
}

/** The releases of pronto and omnishell a spectron binary embeds, by tag. */
data class Pins(val pronto: String, val omnishell: String) {
    companion object {
        /** The tags `ts/deno.json` imports, which are the releases the binary is built from (the working directory is the repository root). */
        fun fromRepository(): Pins {
            val file = java.nio.file.Path.of("ts/deno.json")
            val imports = try { ObjectMapper().readTree(java.nio.file.Files.readString(file))["imports"] } catch (e: java.io.IOException) { throw RulesError("cannot read $file, which names the releases the rules sidecar must embed: ${e.message}") }
            fun tag(key: String) = imports?.get(key)?.asText()?.trimEnd('/')?.substringAfterLast('/') ?: throw RulesError("$file does not import $key")
            return Pins(tag("pronto/"), tag("omnishell/"))
        }
    }
}

/** The rules of a program with no rule: there is no sidecar, and nothing asks. */
object NoRules : Rules {
    override fun verdict(rule: Spec.RuleS, event: String, fields: Map<String, Any?>, payload: Map<String, Any?>, now: Long): Boolean =
        throw RulesError("${rule.id}: the program has no rules file")

    override fun reduce(step: Step.Reduce, event: String, fields: Map<String, Any?>, payload: Map<String, Any?>, now: Long): Map<String, Any?> =
        throw RulesError("${step.id}: the program has no rules file")
}

/** What the kernel asked and what it cost: `asked` answers, `questions` of them put to the sidecar (the rest came from the cache). */
data class RulesStats(val asked: Long, val questions: Long, val reducedAsked: Long = 0, val reducedQuestions: Long = 0)

/**
 * The sidecar's rules: one `spectron _rules-sidecar` process per kernel run (started on the first question, never for a program with no rule), a JSON line each way,
 * every answer cached by (rule, the declared fields, the declared payload fields, the time when the rule reads it). The process ends when its stdin
 * closes, which is when this JVM ends, however it ends (a shutdown hook closes it too).
 *
 * A sidecar that fails (it does not answer in time, ends, sends what is not JSON, answers another question than the one asked, or refuses its
 * initialisation) is dead for good: it is never restarted, and every later question is an error, so no answer of another question can be taken for
 * this one. Each question carries an id that the reply echoes. (A rule that throws is the rule's error, not the sidecar's: it goes on.)
 * `command` replaces the sidecar's command line (for a stand-in in a test). The sidecar says which releases of pronto and omnishell it embeds in the reply to its
 * initialisation, and a sidecar whose releases are not the ones this kernel expects (`expected`: the tags `ts/deno.json` imports) is an error, never a source of verdicts.
 */
class SidecarRules(private val program: () -> Program, private val command: List<String>? = null, private val expected: () -> Pins = Pins::fromRepository) : Rules {
    private val mapper = ObjectMapper()
    private val lock = Any()
    private var process: Process? = null
    private var out: OutputStreamWriter? = null
    private val lines = LinkedBlockingQueue<String>()
    private val stderrTail = ArrayDeque<String>()
    private val cache = HashMap<String, HashMap<List<Any?>, Boolean>>()
    private var dead: String? = null
    private var seq = 0L
    private var asked = 0L
    private var questions = 0L
    private val reduces = HashMap<String, HashMap<List<Any?>, Map<String, Any?>>>()
    private var reducedAsked = 0L
    private var reducedQuestions = 0L

    override val stats get() = RulesStats(asked, questions, reducedAsked, reducedQuestions)

    /** The process id of the sidecar while it runs (for tests that check it never outlives the kernel). */
    val sidecarPid: Long? get() = process?.pid()

    override fun verdict(rule: Spec.RuleS, event: String, fields: Map<String, Any?>, payload: Map<String, Any?>, now: Long): Boolean = synchronized(lock) {
        asked++
        dead?.let { throw RulesError("${rule.id}: the rules sidecar failed earlier ($it) and is not asked again") }
        val key = ArrayList<Any?>(rule.fields.size + rule.event.size + 2)
        key += event
        for (f in rule.fields) key += fields[f]
        for (f in rule.event) key += payload[f]
        if (rule.clock) key += now
        val byRule = cache.getOrPut(rule.id) { HashMap() }
        byRule[key]?.let { return it }
        questions++
        val answer = ask(rule, event, fields, payload, now)
        byRule[key] = answer
        answer
    }

    override fun reduce(step: Step.Reduce, event: String, fields: Map<String, Any?>, payload: Map<String, Any?>, now: Long): Map<String, Any?> = synchronized(lock) {
        reducedAsked++
        dead?.let { throw RulesError("${step.id}: the rules sidecar failed earlier ($it) and is not asked again") }
        val key = ArrayList<Any?>(step.fields.size + step.event.size + 2)
        key += event
        for (f in step.fields) key += fields[f]
        for (f in step.event) key += payload[f]
        if (step.clock) key += now
        val byAction = reduces.getOrPut(step.id) { HashMap() }
        byAction[key]?.let { return it }
        reducedQuestions++
        start()
        val q = linkedMapOf<String, Any?>(
            "op" to "reduce", "machine" to step.machine, "action" to step.action, "on" to event,
            "fields" to step.fields.associateWith { fields[it] }, "event" to step.event.associateWith { payload[it] }, "now" to now,
        )
        val reply = exchange(q, 60, step.id)
        reply["error"]?.let { throw RulesError(it.asText()) }
        val w = reply["writes"] ?: throw RulesError("${step.id}: the sidecar answered neither writes nor an error: $reply")
        val written = LinkedHashMap<String, Any?>()
        for (f in step.writes) {
            val v = w[f] ?: throw RulesError("${step.id}: the sidecar's writes do not hold $f: $w")
            written[f] = when {
                v.isNull -> null
                v.isBoolean -> v.asBoolean()
                v.isIntegralNumber -> v.asLong()
                else -> throw RulesError("${step.id}: the sidecar's write of $f is neither an integer, a boolean nor absent: $v")
            }
        }
        byAction[key] = written
        written
    }

    private fun ask(rule: Spec.RuleS, event: String, fields: Map<String, Any?>, payload: Map<String, Any?>, now: Long): Boolean {
        start()
        val q = linkedMapOf<String, Any?>(
            "op" to "ask", "machine" to rule.machine, "rule" to rule.rule, "on" to event,
            "fields" to rule.fields.associateWith { fields[it] }, "event" to rule.event.associateWith { payload[it] }, "now" to now,
        )
        val reply = exchange(q, 60, rule.id)
        reply["error"]?.let { throw RulesError(it.asText()) }
        val v = reply["verdict"] ?: throw RulesError("${rule.id}: the sidecar answered neither a verdict nor an error: $reply")
        if (!v.isBoolean) throw RulesError("${rule.id}: the sidecar's verdict is not a boolean: $v")
        return v.asBoolean()
    }

    /** The sidecar has failed: it ends, and nothing is asked of it again. */
    private fun fail(what: String, why: String): Nothing {
        dead = why; stop()
        throw RulesError("$what: $why")
    }

    private fun exchange(question: LinkedHashMap<String, Any?>, seconds: Long, what: String): com.fasterxml.jackson.databind.JsonNode {
        val id = ++seq
        question["id"] = id
        val text = try {
            val w = out ?: throw RulesError("$what: the rules sidecar is not running")
            w.write(mapper.writeValueAsString(question)); w.write("\n"); w.flush()
            lines.poll(seconds, TimeUnit.SECONDS)
        } catch (e: java.io.IOException) {
            fail(what, "the rules sidecar ended: ${e.message}${tail()}")
        }
        if (text == null) fail(what, "the rules sidecar did not answer in $seconds s")
        if (text == EOF) fail(what, "the rules sidecar ended without answering${tail()}")
        val reply = try { mapper.readTree(text) } catch (e: Exception) { fail(what, "the rules sidecar sent a line that is not JSON: $text") }
        val got = reply?.get("id")
        if (got == null || !got.isIntegralNumber || got.asLong() != id) fail(what, "the rules sidecar answered another question than the one asked (id $id): $text")
        return reply
    }

    private fun tail(): String {
        Thread.sleep(50) // let the drain of its stderr catch up with the end of the process
        val t = synchronized(stderrTail) { stderrTail.toList() }.filterNot { it.startsWith("SES ") || it.startsWith("  Removing") || it.startsWith("  Tolerating") }.takeLast(5)
        return if (t.isEmpty()) "" else ": " + t.joinToString(" / ")
    }

    private fun start() {
        if (process != null) return
        val p = program()
        val cmd = command?.toMutableList() ?: mutableListOf(
            System.getenv("SPECTRON")?.takeIf { it.isNotEmpty() } ?: throw RulesError("the rules sidecar is not named: SPECTRON must be the path of the spectron binary (its _rules-sidecar verb runs the rules)"),
            "_rules-sidecar",
        )
        if (command == null) System.getenv("SPECTRON_RULES_TAG")?.let { cmd += listOf("--tag", it) }
        val proc = try { ProcessBuilder(cmd).start() } catch (e: java.io.IOException) { throw RulesError("cannot start the rules sidecar (${cmd[0]}; SPECTRON names the binary): ${e.message}") }
        process = proc
        starts.incrementAndGet()
        out = OutputStreamWriter(proc.outputStream, StandardCharsets.UTF_8)
        // the readers are daemon threads: they end with the process
        Thread({
            try { BufferedReader(InputStreamReader(proc.inputStream, StandardCharsets.UTF_8)).forEachLine { lines.put(it) } } catch (_: java.io.IOException) {}
            lines.put(EOF)
        }, "spectron-rules-out").also { it.isDaemon = true }.start()
        Thread({
            try { BufferedReader(InputStreamReader(proc.errorStream, StandardCharsets.UTF_8)).forEachLine { synchronized(stderrTail) { stderrTail.addLast(it); while (stderrTail.size > 40) stderrTail.removeFirst() } } } catch (_: java.io.IOException) {}
        }, "spectron-rules-err").also { it.isDaemon = true }.start()
        Runtime.getRuntime().addShutdownHook(Thread({ stop() }, "spectron-rules-stop"))
        val reply = exchange(linkedMapOf("op" to "init", "machines" to describe(p)), 600, "rules")
        reply["error"]?.let { dead = it.asText(); stop(); throw RulesError(it.asText()) }
        val want = expected()
        val got = reply["pins"]?.let { Pins(it["pronto"]?.asText() ?: "", it["omnishell"]?.asText() ?: "") }
        if (got != want) {
            val why = "the rules sidecar (${cmd[0]}) embeds ${got?.let { "pronto ${it.pronto}, omnishell ${it.omnishell}" } ?: "no declared releases"}; this kernel needs pronto ${want.pronto}, omnishell ${want.omnishell}: SPECTRON must be the binary built from this checkout"
            dead = why; stop(); throw RulesError(why)
        }
    }

    /** What the sidecar needs of each machine that has a rules file: the file, the types, and each rule with the events it is taken on. */
    private fun describe(p: Program): Map<String, Any?> {
        val machines = linkedMapOf<String, Any?>()
        for (m in p.machines.values) {
            val file = m.rules ?: continue
            val rules = linkedMapOf<String, Any?>()
            for (g in m.guards.values) {
                val r = g.spec.ruleOf() ?: continue
                val on = m.states.values.flatMap { st -> st.on.flatMap { (ev, ts) -> if (ts.any { it.guard == g.name }) listOf(ev) else emptyList() } }.distinct()
                @Suppress("UNCHECKED_CAST")
                val merged = ((rules[r.rule] as? Map<String, Any?>)?.get("on") as? List<String> ?: emptyList()) + on
                rules[r.rule] = linkedMapOf("name" to r.rule, "fields" to r.fields, "event" to r.event, "clock" to r.clock, "on" to merged.distinct())
            }
            val reducers = linkedMapOf<String, Any?>()
            for ((a, steps) in m.actions) for (x in steps) if (x is Step.Reduce) {
                val on = m.states.values.flatMap { st -> st.on.flatMap { (ev, ts) -> if (ts.any { a in it.actions }) listOf(ev) else emptyList() } }.distinct()
                reducers[a] = linkedMapOf("name" to x.rule, "fields" to x.fields, "event" to x.event, "clock" to x.clock, "writes" to x.writes, "on" to on)
            }
            machines[m.name] = linkedMapOf(
                "file" to file,
                "context" to m.context.mapValues { (_, t) -> when (t) { Ty.INT -> "int"; Ty.BOOL -> "bool"; Ty.OPT_INT -> "int?" } },
                "events" to m.events.mapValues { (_, e) -> linkedMapOf("tier" to e.tier.name.lowercase(), "payload" to e.payload.mapValues { (_, t) -> when (t) { Ty.INT -> "int"; Ty.BOOL -> "bool"; Ty.OPT_INT -> "int?" } }) },
                "rules" to rules,
            ).also { if (reducers.isNotEmpty()) it["reducers"] = reducers }
        }
        return machines
    }

    /** Ends the sidecar: closing its stdin is what it waits for, and a process that does not end in a second is destroyed. */
    fun stop() {
        val p = synchronized(this) { val x = process; process = null; x } ?: return
        try { out?.close() } catch (_: java.io.IOException) {}
        out = null
        try { if (!p.waitFor(1, TimeUnit.SECONDS)) { p.destroy(); if (!p.waitFor(2, TimeUnit.SECONDS)) p.destroyForcibly() } } catch (_: InterruptedException) { p.destroyForcibly() }
    }

    companion object {
        private const val EOF = "\u0000end of the sidecar's output"

        /** How many sidecars this JVM has started (for tests of how many a suite starts). */
        val starts = java.util.concurrent.atomic.AtomicInteger()
    }
}

/** The rule a spec is (a guard that is a rule is a `RuleS`, or its negation: the flipped guard of a mutant). */
fun Spec.ruleOf(): Spec.RuleS? = when (this) { is Spec.RuleS -> this; is Spec.NotS -> spec.ruleOf(); else -> null }
