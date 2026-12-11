package spectron

import com.fasterxml.jackson.core.JsonFactory
import com.fasterxml.jackson.core.JsonGenerator
import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import spectron.kernel.Cmd
import spectron.kernel.World
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileDescriptor
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
import java.io.InputStreamReader
import java.io.OutputStream
import java.security.MessageDigest
import kotlin.system.exitProcess

/**
 * Serves the adapters of this library over `spectron-adapter/1` (docs/adapter-protocol.md): one JSON object a line on `input`, one reply a line on `output`.
 * `adapters` maps a name to the code-mutant flags it declares; `make` builds a fresh adapter by name (and the flag to flip, or null), or null when it knows none.
 *
 * The host serves sequential replay, fault injection and interleavings (capabilities snapshot, points, fault, pause, fingerprint, batch, variants).
 * It ends when its input ends, or after `bye`, or when its parent process ends (see `exitWithParent`). `sources` names the files it is made of with their SHA-256.
 */
class Host(
    private val adapters: Map<String, List<String>>,
    private val make: (name: String, mutant: String?) -> Adapter?,
    private val input: InputStream,
    private val output: OutputStream,
    private val sources: Map<String, String> = emptyMap(),
) {
    companion object {
        const val PROTOCOL = "spectron-adapter/1"
        const val IMPLEMENTATION = "spectron-adapter-jvm 0.5.0"
        /** The most items the host takes in one `steps`. */
        const val MAX_ITEMS = 1024
        private const val INT_MAX = Int.MAX_VALUE.toLong()
        val CAPABILITIES = listOf("snapshot", "points", "fault", "pause", "fingerprint", "batch", "variants")
        /** How long a command may make no progress while the host waits for it (SPECTRON_HANG_MS, for the tests that make one hang). */
        val HANG_MS: Long = System.getenv("SPECTRON_HANG_MS")?.toLongOrNull()?.takeIf { it > 0 } ?: 2000L
        private val mapper = ObjectMapper()
        private val json = JsonFactory()

        /**
         * The process ends the moment its parent does, whatever the code under test is doing: the host is a child of the tool, and a tool that is killed leaves nothing running.
         * (On a named-pipe channel the host sees no end of input when the tool dies: the tool holds both ends.)
         */
        fun exitWithParent() {
            val parent = ProcessHandle.current().parent().orElse(null) ?: return
            parent.onExit().thenRun { Runtime.getRuntime().halt(1) }
        }
    }

    private class BadRequest(message: String, val kind: String = "bad-request") : RuntimeException(message)

    private var adapter: Adapter? = null

    /** The run that is held at an outside call (`start` replied `parked`), and the id the tool gave it. At most one. */
    private var held: HeldRun? = null
    private var heldId = -1L
    private var handles = HashMap<Long, Any>()
    private var nextHandle = 1L

    /** Runs until the input ends or `bye`; 0 when it ended in order. */
    fun serve(): Int = try { serveLines() } finally { endRun() }

    private fun serveLines(): Int {
        val reader = BufferedReader(InputStreamReader(input, Charsets.UTF_8))
        while (true) {
            val line = reader.readLine() ?: return 0
            if (line.isBlank()) continue
            var id: Long = -1
            val reply = ByteArrayOutputStream(512)
            try {
                val req = try { mapper.readTree(line) } catch (e: Exception) { throw BadRequest("not JSON: ${e.message}") }
                if (req == null || !req.isObject) throw BadRequest("a request is a JSON object")
                id = req["id"]?.takeIf { it.isIntegralNumber }?.asLong() ?: throw BadRequest("a request has an integer id")
                val op = req["op"]?.takeIf { it.isTextual }?.asText() ?: throw BadRequest("a request has an op")
                val gen = json.createGenerator(reply)
                gen.writeStartObject()
                gen.writeNumberField("id", id)
                var bye = false
                when (op) {
                    "hello" -> hello(req, gen)
                    "open" -> open(req, gen)
                    "variants" -> variants(req, gen)
                    "reset" -> { noRun("reset"); reset(gen) }
                    "steps" -> steps(req, gen)
                    "release" -> { release(req["snaps"]); gen.writeBooleanField("ok", true) }
                    "observe" -> { gen.writeFieldName("observe"); observe(gen, current().observe()) }
                    "start" -> start(req, gen)
                    "resume" -> resume(req, gen)
                    "abort" -> abort(req, gen)
                    "decide" -> throw BadRequest("this adapter does not declare the capability for $op", "unsupported")
                    "bye" -> { endRun(); gen.writeBooleanField("ok", true); bye = true }
                    else -> throw BadRequest("unknown op $op", "unsupported")
                }
                gen.writeEndObject(); gen.close()
                emit(reply)
                if (bye) return 0
            } catch (e: BadRequest) {
                emit(errorReply(id, e.kind, e.message ?: e.kind))
            } catch (e: Throwable) {
                emit(errorReply(id, "internal", "${e.javaClass.name}: ${e.message}"))
            }
        }
    }

    private fun errorReply(id: Long, kind: String, message: String): ByteArrayOutputStream {
        val b = ByteArrayOutputStream()
        val g = json.createGenerator(b)
        g.writeStartObject(); g.writeNumberField("id", id)
        g.writeObjectFieldStart("error"); g.writeStringField("kind", kind); g.writeStringField("message", message); g.writeEndObject()
        g.writeEndObject(); g.close()
        return b
    }

    private fun emit(b: ByteArrayOutputStream) {
        b.write('\n'.code)
        b.writeTo(output)
        output.flush()
    }

    private fun current(): Adapter = adapter ?: throw BadRequest("no adapter is open: send open first")

    private fun hello(req: JsonNode, g: JsonGenerator) {
        val want = req["protocol"]?.asText()
        if (want == null || want.substringBefore('/') != PROTOCOL.substringBefore('/') || want.substringAfter('/').substringBefore('.') != PROTOCOL.substringAfter('/'))
            throw BadRequest("this host speaks $PROTOCOL, the tool asked for $want")
        g.writeStringField("protocol", PROTOCOL)
        g.writeStringField("implementation", IMPLEMENTATION)
        req["program"]?.takeIf { it.isTextual }?.let { g.writeStringField("program", it.asText()) }
        g.writeObjectFieldStart("adapters")
        for ((name, mutants) in adapters) {
            g.writeObjectFieldStart(name)
            g.writeArrayFieldStart("capabilities"); CAPABILITIES.forEach { g.writeString(it) }; g.writeEndArray()
            g.writeArrayFieldStart("mutants"); mutants.forEach { g.writeString(it) }; g.writeEndArray()
            if (sources.isNotEmpty()) { g.writeObjectFieldStart("sources"); for ((f, sha) in sources) g.writeStringField(f, sha); g.writeEndObject() }
            g.writeNumberField("maxItems", MAX_ITEMS)
            g.writeEndObject()
        }
        g.writeEndObject()
    }

    private fun open(req: JsonNode, g: JsonGenerator) {
        noRun("open")
        val name = req["adapter"]?.takeIf { it.isTextual }?.asText() ?: throw BadRequest("open names an adapter")
        val mutant = req["mutant"]?.takeIf { !it.isNull }?.asText()
        val known = adapters[name] ?: throw BadRequest("no adapter $name", "not-found")
        if (mutant != null && mutant !in known) throw BadRequest("adapter $name has no mutant $mutant", "not-found")
        adapter = make(name, mutant) ?: throw BadRequest("no adapter $name", "not-found")
        handles = HashMap()
        g.writeBooleanField("ok", true)
    }

    private fun variants(req: JsonNode, g: JsonGenerator) {
        val a = current()
        g.writeArrayFieldStart("variants")
        for (c in req["cmds"] ?: throw BadRequest("variants has cmds")) {
            g.writeStartArray(); a.variants(cmd(c)).forEach { g.writeString(it) }; g.writeEndArray()
        }
        g.writeEndArray()
    }

    private fun reset(g: JsonGenerator) {
        val a = current()
        a.reset()
        val h = keep(a)
        g.writeNumberField("snap", h)
        g.writeStringField("fingerprint", a.fingerprint())
        g.writeFieldName("observe"); observe(g, a.observe())
    }

    private fun keep(a: Adapter): Long { val h = nextHandle++; handles[h] = a.snapshot(); return h }

    /** A handle the host does not hold is ignored: a release is of what the tool no longer needs. */
    private fun release(snaps: JsonNode?) { snaps?.forEach { handles.remove(it.asLong()) } }

    private fun steps(req: JsonNode, g: JsonGenerator) {
        val a = current()
        val items = req["items"] ?: throw BadRequest("steps has items")
        val run = held
        if (run != null) { sideItem(a, run, items, g); release(req["release"]); return }
        g.writeArrayFieldStart("results")
        for ((i, item) in items.withIndex()) {
            try { stepItem(a, item, g) } catch (e: BadRequest) { throw BadRequest("item $i: ${e.message}", e.kind) }
        }
        g.writeEndArray()
        release(req["release"])
    }

    /** The calls an item asked for, as they are made: their labels and, when wanted, the world just before each. */
    private class Calls(val labels: ArrayList<String> = ArrayList(), val worlds: ArrayList<World> = ArrayList())

    private fun stepItem(a: Adapter, item: JsonNode, g: JsonGenerator) {
        val from = item["from"] ?: throw BadRequest("an item has from")
        if (from.isIntegralNumber) a.restore(handles[from.asLong()] ?: throw BadRequest("no snapshot ${from.asLong()}", "not-found"))
        else if (!from.isTextual || from.asText() != "current") throw BadRequest("from is a snapshot handle or \"current\"")
        val command = cmd(item["cmd"] ?: throw BadRequest("an item has cmd"))
        val now = nowOf(item)
        val variant = item["variant"]?.asText() ?: ""
        val points = item["points"]
        val calls = Calls()
        val wantWorlds = item["observeCalls"]?.asBoolean() == true
        var failAt = 0
        var injected: String? = null
        val pts: Points = when {
            points == null || (points.isTextual && points.asText() == "none") -> Points.NONE
            points.isTextual && points.asText() == "record" -> Points { calls.labels += it; if (wantWorlds) calls.worlds += a.observe() }
            points.isObject && points["fail"]?.isIntegralNumber == true -> {
                failAt = points["fail"].asLong().takeIf { it in 1..INT_MAX }?.toInt() ?: throw BadRequest("points fail is a whole number of 1 or more")
                Points { l -> calls.labels += l; if (wantWorlds) calls.worlds += a.observe(); if (calls.labels.size == failAt) { injected = l; throw InjectedFault(l) } }
            }
            else -> throw BadRequest("points is \"none\", \"record\" or {\"fail\":k}")
        }
        val reply = try { a.apply(command, now, variant, pts) } catch (e: Throwable) { Reply.Crashed("threw ${e.javaClass.simpleName}: ${e.message}") }
        g.writeStartObject()
        g.writeFieldName("reply"); reply(g, reply)
        if (!(points == null || (points.isTextual && points.asText() == "none"))) calls(g, calls)
        injected?.let { g.writeStringField("injected", it) }
        if (item["observe"]?.asBoolean() != false) { g.writeFieldName("observe"); observe(g, a.observe()) }
        if (item["fingerprint"]?.asBoolean() == true) g.writeStringField("fingerprint", a.fingerprint())
        if (item["keep"]?.asBoolean() == true) g.writeNumberField("snap", keep(a))
        g.writeEndObject()
    }

    private fun calls(g: JsonGenerator, c: Calls) {
        g.writeArrayFieldStart("calls")
        for ((i, l) in c.labels.withIndex()) {
            g.writeStartObject(); g.writeStringField("label", l)
            if (i < c.worlds.size) { g.writeFieldName("observe"); observe(g, c.worlds[i]) }
            g.writeEndObject()
        }
        g.writeEndArray()
    }

    private fun nowOf(item: JsonNode): Int {
        val nowNode = item["now"]?.takeIf { it.isIntegralNumber } ?: throw BadRequest("an item has now, an integer")
        return nowNode.asLong().takeIf { it in 0..INT_MAX }?.toInt() ?: throw BadRequest("now is $nowNode: out of range (an instant from 0 to $INT_MAX)")
    }

    // ---- interleavings: a command held at an outside call while another runs

    private fun noRun(what: String) { if (held != null) throw BadRequest("$what while a run is held: abort or resume it first") }

    /** The run is over, by the tool's word or because the host ends: a held A leaves its port, and no thread is left. */
    private fun endRun() {
        val r = held ?: return
        held = null
        r.abort()
    }

    private fun reaction(g: JsonGenerator, r: Reply) { g.writeFieldName("reply"); reply(g, r) }

    private fun replyOf(r: Ran<Reply>): Reply = when (r) {
        is Ran.Ok -> r.value
        is Ran.Failed -> Reply.Crashed("threw ${r.error.javaClass.simpleName}: ${r.error.message}")
    }

    private fun hung(g: JsonGenerator, who: String, leaked: Boolean) {
        g.writeObjectFieldStart("hung"); g.writeStringField("who", who); g.writeNumberField("afterMs", HANG_MS); g.writeBooleanField("leaked", leaked); g.writeEndObject()
    }

    /** `start`: from a handle (or the current state), A runs until just before its `park`-th outside call and is held there; the world it leaves is observed. */
    private fun start(req: JsonNode, g: JsonGenerator) {
        val a = current()
        noRun("start")
        val id = req["run"]?.takeIf { it.isIntegralNumber }?.asLong() ?: throw BadRequest("start has run, an integer")
        val park = req["park"]?.takeIf { it.isIntegralNumber }?.asLong()?.takeIf { it in 1..INT_MAX }?.toInt() ?: throw BadRequest("park is a whole number of 1 or more")
        val from = req["from"] ?: throw BadRequest("start has from")
        if (from.isIntegralNumber) a.restore(handles[from.asLong()] ?: throw BadRequest("no snapshot ${from.asLong()}", "not-found"))
        else if (!from.isTextual || from.asText() != "current") throw BadRequest("from is a snapshot handle or \"current\"")
        val command = cmd(req["cmd"] ?: throw BadRequest("start has cmd"))
        val now = nowOf(req)
        val variant = req["variant"]?.asText() ?: ""
        val run = HeldRun(HANG_MS)
        g.writeNumberField("run", id)
        when (val s = run.start(park) { p -> a.apply(command, now, variant, p) }) {
            is HeldRun.Started.Parked -> {
                held = run; heldId = id
                g.writeObjectFieldStart("parked"); g.writeStringField("label", s.label); g.writeNumberField("call", park.toLong()); g.writeEndObject()
                g.writeFieldName("observe"); observe(g, a.observe())
            }
            is HeldRun.Started.Finished -> {
                g.writeObjectFieldStart("finished"); reaction(g, replyOf(s.result)); g.writeNumberField("calls", s.calls.toLong()); g.writeEndObject()
            }
            is HeldRun.Started.Hung -> hung(g, "A", s.leaked)
        }
    }

    /** `steps` while a run is held: one item, B, from the state A's partial run left; B runs on a thread of its own, and A makes no progress. */
    private fun sideItem(a: Adapter, run: HeldRun, items: JsonNode, g: JsonGenerator) {
        if (items.size() != 1) throw BadRequest("a steps while a run is held has exactly one item (B), not ${items.size()}")
        val item = items[0]
        if (item["from"]?.takeIf { it.isTextual }?.asText() != "current") throw BadRequest("item 0: B runs from \"current\", the state the held run left: a snapshot would drop its partial effects")
        val points = item["points"]
        if (!(points == null || (points.isTextual && points.asText() == "none"))) throw BadRequest("item 0: B runs with points \"none\" while a run is held")
        if (item["keep"]?.asBoolean() == true) throw BadRequest("item 0: the state of a held run is not kept")
        val command = cmd(item["cmd"] ?: throw BadRequest("an item has cmd"))
        val now = nowOf(item)
        val variant = item["variant"]?.asText() ?: ""
        val r = run.side { a.apply(command, now, variant, Points.NONE) }
        if (r == null) { held = null; hung(g, "B", run.lastLeaked); return }
        g.writeArrayFieldStart("results")
        g.writeStartObject()
        reaction(g, replyOf(r))
        if (item["observe"]?.asBoolean() != false) { g.writeFieldName("observe"); observe(g, a.observe()) }
        if (item["fingerprint"]?.asBoolean() == true) g.writeStringField("fingerprint", a.fingerprint())
        g.writeEndObject()
        g.writeEndArray()
    }

    private fun theRun(req: JsonNode): HeldRun {
        val id = req["run"]?.takeIf { it.isIntegralNumber }?.asLong() ?: throw BadRequest("the request has run, an integer")
        val run = held
        if (run == null || id != heldId) throw BadRequest("no run $id is held", "not-found")
        return run
    }

    /** `resume`: A continues from the call it was held before, to its end. */
    private fun resume(req: JsonNode, g: JsonGenerator) {
        val a = current()
        val run = theRun(req)
        g.writeNumberField("run", heldId)
        held = null
        when (val e = run.resume()) {
            is HeldRun.Ended.Hung -> hung(g, "A", e.leaked)
            is HeldRun.Ended.Finished -> {
                g.writeObjectFieldStart("finished")
                reaction(g, replyOf(e.result))
                if (req["observe"]?.asBoolean() != false) { g.writeFieldName("observe"); observe(g, a.observe()) }
                if (req["fingerprint"]?.asBoolean() == true) g.writeStringField("fingerprint", a.fingerprint())
                if (req["keep"]?.asBoolean() == true) g.writeNumberField("snap", keep(a))
                g.writeEndObject()
            }
        }
    }

    /** `abort`: the held A leaves its port with Cancelled: the call it was held before is never made. The code is left as the run left it: the next request is a `reset` or a `from`. */
    private fun abort(req: JsonNode, g: JsonGenerator) {
        val run = theRun(req)
        held = null
        val clean = run.abort()
        g.writeBooleanField("ok", true)
        if (!clean) g.writeBooleanField("leaked", true)
    }

    private fun reply(g: JsonGenerator, r: Reply) {
        g.writeStartObject()
        g.writeStringField("kind", r.kind())
        when (r) {
            is Reply.Refused -> g.writeStringField("why", r.why)
            is Reply.Aborted -> g.writeStringField("why", r.why)
            is Reply.Crashed -> g.writeStringField("why", r.why)
            is Reply.Applied -> {}
        }
        g.writeEndObject()
    }

    private fun scalar(g: JsonGenerator, v: Any?) {
        when (v) {
            null -> g.writeNull()
            is Boolean -> g.writeBoolean(v)
            is Number -> g.writeNumber(v.toLong())
            else -> throw IllegalStateException("a field value is an integer, a boolean or null, not ${v.javaClass.simpleName}")
        }
    }

    /** `{rows:{"order/1":{state, fields}}, outbox:[{ref, effect, payload}]}`; a null field is left out. */
    private fun observe(g: JsonGenerator, w: World) {
        g.writeStartObject()
        g.writeObjectFieldStart("rows")
        for ((ref, row) in w.rows) {
            g.writeObjectFieldStart(ref.toString())
            g.writeStringField("state", row.state)
            g.writeObjectFieldStart("fields")
            for ((k, v) in row.fields) if (v != null) { g.writeFieldName(k); scalar(g, v) }
            g.writeEndObject(); g.writeEndObject()
        }
        g.writeEndObject()
        g.writeArrayFieldStart("outbox")
        for (o in w.outbox) {
            g.writeStartObject()
            g.writeStringField("ref", o.ref.toString()); g.writeStringField("effect", o.effect)
            g.writeObjectFieldStart("payload")
            for ((k, v) in o.payload) if (v != null) { g.writeFieldName(k); scalar(g, v) }
            g.writeEndObject(); g.writeEndObject()
        }
        g.writeEndArray()
        g.writeEndObject()
    }

    private fun value(n: JsonNode): Any = when {
        n.isBoolean -> n.asBoolean()
        n.isIntegralNumber -> n.asLong()
        else -> throw BadRequest("a command value is an integer or a boolean")
    }

    private fun values(n: JsonNode?): Map<String, Any> = n?.fields()?.asSequence()?.filter { !it.value.isNull }?.associate { (k, v) -> k to value(v) } ?: emptyMap()

    /** A command as the tool writes it: `{"create":{...}}`, `{"send":{...}}`, `{"env":{...}}` or `{"advance":to}`. */
    private fun cmd(n: JsonNode): Cmd {
        n["create"]?.let { c -> return Cmd.Create(text(c, "machine"), key(c), values(c["input"]), c["state"]?.takeIf { !it.isNull }?.asText()) }
        n["send"]?.let { c -> return Cmd.Send(text(c, "machine"), key(c), text(c, "event"), values(c["payload"])) }
        n["env"]?.let { c -> return Cmd.Env(text(c, "machine"), key(c), text(c, "event")) }
        n["advance"]?.let { if (!it.isIntegralNumber) throw BadRequest("advance is an integer"); return Cmd.Advance(it.asLong()) }
        throw BadRequest("not a command: $n")
    }

    private fun text(c: JsonNode, field: String): String = c[field]?.takeIf { it.isTextual }?.asText() ?: throw BadRequest("a command has $field, text")

    private fun key(c: JsonNode): Int =
        c["key"]?.takeIf { it.isIntegralNumber && it.canConvertToInt() }?.asInt() ?: throw BadRequest("a command has key, an integer of 32 bits")
}

/**
 * The JVM adapter host: `java -jar spectron-host.jar`. It talks on the two named pipes the tool names in SPECTRON_ADAPTER_REQUESTS and SPECTRON_ADAPTER_REPLIES, or, where those are
 * not set, on stdin and stdout. Nothing but protocol lines goes on the channel: System.out is redirected to stderr.
 */
fun main() {
    val requests = System.getenv("SPECTRON_ADAPTER_REQUESTS")
    val replies = System.getenv("SPECTRON_ADAPTER_REPLIES")
    val input: InputStream = if (requests != null) FileInputStream(requests) else System.`in`
    val protocol: OutputStream = if (replies != null) FileOutputStream(replies) else FileOutputStream(FileDescriptor.out)
    System.setOut(System.err)
    Host.exitWithParent()
    val names = adapterNames().associateWith { flagsOf(it) }
    val host = Host(names, { name, mutant -> adapterByName(if (mutant == null) name else "$name~$mutant") }, input, protocol, ownSources())
    exitProcess(host.serve())
}

/** The jar the host runs from, by name, with its SHA-256 (nothing when it runs from a directory of classes). */
private fun ownSources(): Map<String, String> {
    val file = runCatching { File(Host::class.java.protectionDomain.codeSource.location.toURI()) }.getOrNull() ?: return emptyMap()
    if (!file.isFile) return emptyMap()
    val digest = MessageDigest.getInstance("SHA-256")
    file.inputStream().use { s -> val buf = ByteArray(1 shl 16); while (true) { val n = s.read(buf); if (n < 0) break; digest.update(buf, 0, n) } }
    return mapOf(file.name to digest.digest().joinToString("") { "%02x".format(it) })
}
