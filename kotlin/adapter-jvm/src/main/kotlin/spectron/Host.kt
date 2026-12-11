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
 * The host serves sequential replay and fault injection (capabilities snapshot, points, fault, fingerprint, batch, variants); it does not declare `pause`.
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
        val CAPABILITIES = listOf("snapshot", "points", "fault", "fingerprint", "batch", "variants")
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
    private var handles = HashMap<Long, Any>()
    private var nextHandle = 1L

    /** Runs until the input ends or `bye`; 0 when it ended in order. */
    fun serve(): Int {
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
                    "reset" -> reset(gen)
                    "steps" -> steps(req, gen)
                    "release" -> { release(req["snaps"]); gen.writeBooleanField("ok", true) }
                    "observe" -> { gen.writeFieldName("observe"); observe(gen, current().observe()) }
                    "start", "resume", "abort", "decide" -> throw BadRequest("this adapter does not declare the capability for $op", "unsupported")
                    "bye" -> { gen.writeBooleanField("ok", true); bye = true }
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
        g.writeArrayFieldStart("results")
        for ((i, item) in (req["items"] ?: throw BadRequest("steps has items")).withIndex()) {
            try { stepItem(a, item, g) } catch (e: BadRequest) { throw BadRequest("item $i: ${e.message}", e.kind) }
        }
        g.writeEndArray()
        release(req["release"])
    }

    private fun stepItem(a: Adapter, item: JsonNode, g: JsonGenerator) {
        val from = item["from"] ?: throw BadRequest("an item has from")
        if (from.isIntegralNumber) a.restore(handles[from.asLong()] ?: throw BadRequest("no snapshot ${from.asLong()}", "not-found"))
        else if (!from.isTextual || from.asText() != "current") throw BadRequest("from is a snapshot handle or \"current\"")
        val command = cmd(item["cmd"] ?: throw BadRequest("an item has cmd"))
        val nowNode = item["now"]?.takeIf { it.isIntegralNumber } ?: throw BadRequest("an item has now, an integer")
        val now = nowNode.asLong().takeIf { it in 0..INT_MAX } ?: throw BadRequest("now is $nowNode: out of range (an instant from 0 to $INT_MAX)")
        val variant = item["variant"]?.asText() ?: ""
        val points = item["points"]
        val labels = ArrayList<String>()
        var failAt = 0
        var injected: String? = null
        val pts: Points = when {
            points == null || (points.isTextual && points.asText() == "none") -> Points.NONE
            points.isTextual && points.asText() == "record" -> Points { labels += it }
            points.isObject && points["fail"]?.isIntegralNumber == true -> {
                failAt = points["fail"].asLong().takeIf { it in 1..INT_MAX }?.toInt() ?: throw BadRequest("points fail is a whole number of 1 or more")
                Points { l -> labels += l; if (labels.size == failAt) { injected = l; throw InjectedFault(l) } }
            }
            else -> throw BadRequest("points is \"none\", \"record\" or {\"fail\":k}")
        }
        val reply = try { a.apply(command, now.toInt(), variant, pts) } catch (e: Throwable) { Reply.Crashed("threw ${e.javaClass.simpleName}: ${e.message}") }
        g.writeStartObject()
        g.writeFieldName("reply"); reply(g, reply)
        if (!(points == null || (points.isTextual && points.asText() == "none"))) {
            g.writeArrayFieldStart("calls"); for (l in labels) { g.writeStartObject(); g.writeStringField("label", l); g.writeEndObject() }; g.writeEndArray()
        }
        injected?.let { g.writeStringField("injected", it) }
        if (item["observe"]?.asBoolean() != false) { g.writeFieldName("observe"); observe(g, a.observe()) }
        if (item["fingerprint"]?.asBoolean() == true) g.writeStringField("fingerprint", a.fingerprint())
        if (item["keep"]?.asBoolean() == true) g.writeNumberField("snap", keep(a))
        g.writeEndObject()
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
