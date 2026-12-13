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
 * The host serves sequential replay, fault injection and interleavings (capabilities snapshot, points, fault, lose, late, stall for the adapters that can hold a call, pause, fingerprint, batch, variants).
 * It ends when its input ends, or after `bye`, or when its parent process ends (see `exitWithParent`). `sources` names the files it is made of with their SHA-256.
 */
class Host(
    private val adapters: Map<String, List<String>>,
    private val make: (name: String, mutant: String?) -> Adapter?,
    private val input: InputStream,
    private val output: OutputStream,
    private val sources: Map<String, String> = emptyMap(),
    /** Whether the adapter of a name can hold an outside call unanswered (capability `stall`); a suspend use case cannot. */
    private val stalls: (String) -> Boolean = { true },
    /** The files of the code under test (`-Dspectron.code`): with them the host declares `code` and `sites`, and names where each outside call was made. */
    private val code: Code? = null,
    /** The probe of which lines of the code under test ran (capability `lines`): with it and `code` the host declares `lines` and reports each part's lines. */
    private val probe: LineProbe? = null,
    /** The failing-test writer: with it the host declares `test` and serves the op `test` (protocol 1.3). */
    private val exporter: TestExport? = null,
) {
    companion object {
        /** What a hello may ask for (any minor of it: `spectron-adapter/1`, `/1.1`, ...). */
        const val PROTOCOL = "spectron-adapter/1"
        /** What this host replies: 1.1 adds the capabilities `lose`, `late` and `stall` and the items `{lose:k}`, `{late:k}` and `{stall:k,hangMs:t}`; 1.2 adds `code`, `sites` and the call's `site`; 1.3 adds the capability `test` and the op `test` (and covers 1.2). */
        const val REPLY_PROTOCOL = "spectron-adapter/1.1"
        const val REPLY_PROTOCOL_SITES = "spectron-adapter/1.2"
        const val REPLY_PROTOCOL_TEST = "spectron-adapter/1.3"
        const val IMPLEMENTATION = "spectron-adapter-jvm 0.5.0"
        /** The most items the host takes in one `steps`. */
        const val MAX_ITEMS = 1024
        private const val INT_MAX = Int.MAX_VALUE.toLong()
        /** `-Dspectron.changes=false` leaves out the capability `changes`: the tool is then sent the whole world each time (the fallback, and what the measurements compare with). */
        val CAPABILITIES = listOf("snapshot", "points", "fault", "lose", "late", "pause", "fingerprint", "batch", "variants") + if (System.getProperty("spectron.changes") == "false") emptyList() else listOf("changes")
        /** How long a command may make no progress while the host waits for it (SPECTRON_HANG_MS, for the tests that make one hang). */
        val HANG_MS: Long = System.getenv("SPECTRON_HANG_MS")?.toLongOrNull()?.takeIf { it > 0 } ?: 2000L
        private val mapper = ObjectMapper()
        private val json = JsonFactory()

        /**
         * The process ends the moment its parent does, whatever the code under test is doing: the host is a child of the tool, and a tool that is killed leaves nothing running.
         * (On a named-pipe channel the host sees no end of input when the tool dies: the tool holds both ends.)
         */
        fun exitWithParent() {
            // SPECTRON_ADAPTER_PARENT is the tool's own pid: read at once it still names a tool that was killed before this point, where the current parent is already init.
            val hint = System.getenv("SPECTRON_ADAPTER_PARENT")?.toLongOrNull()
            val parent = (if (hint != null) ProcessHandle.of(hint).orElse(null) else ProcessHandle.current().parent().orElse(null))
            if (parent == null || !parent.isAlive) { if (hint != null) Runtime.getRuntime().halt(1) else return }
            parent.onExit().thenRun { Runtime.getRuntime().halt(1) }
        }
    }

    private class BadRequest(message: String, val kind: String = "bad-request") : RuntimeException(message)

    private var adapter: Adapter? = null
    private var openName = ""

    /** The run that is held at an outside call (`start` replied `parked`), and the id the tool gave it. At most one. */
    private var held: HeldRun? = null
    private var heldId = -1L
    private var heldWait = HANG_MS
    /** The handle the held run was started from: it is not released while the run is held. */
    private var heldFrom: Long? = null
    /** Whether the held run was started with lines: B's item and the resume report lines only for such a run. */
    private var heldLines = false
    /** The world the code showed after the last item (null when it is not known), and the world each kept handle showed: what an observation of changes is relative to. */
    private var lastObs: World? = null
    private var handleObs = HashMap<Long, World>()
    private var handles = HashMap<Long, Any>()
    private var nextHandle = 1L

    /** Runs until the input ends or `bye`; 0 when it ended in order. */
    fun serve(): Int = try { serveLines() } finally { endRun() }

    private fun serveLines(): Int {
        val reader = BufferedReader(InputStreamReader(input, Charsets.UTF_8))
        while (true) {
            val line = reader.readLine() ?: return 0
            if (line.isBlank()) continue
            var id: Long? = null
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
                    "release" -> { release(req["snaps"] ?: throw BadRequest("release has snaps, a list")); gen.writeBooleanField("ok", true) }
                    "observe" -> { val w = current().observe(); if (held == null) lastObs = w; gen.writeFieldName("observe"); observe(gen, w) }
                    "start" -> start(req, gen)
                    "resume" -> resume(req, gen)
                    "abort" -> abort(req, gen)
                    "test" -> if (exporter == null) throw BadRequest("this adapter does not declare the capability for $op", "unsupported") else { noRun("test"); test(req, gen) }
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

    /** `id` is null for a line that is no request with an integer id: the reply cannot name a request, and says so. */
    private fun errorReply(id: Long?, kind: String, message: String): ByteArrayOutputStream {
        val b = ByteArrayOutputStream()
        val g = json.createGenerator(b)
        g.writeStartObject()
        if (id == null) g.writeNullField("id") else g.writeNumberField("id", id)
        g.writeObjectFieldStart("error"); g.writeStringField("kind", kind); g.writeStringField("message", message); g.writeEndObject()
        g.writeEndObject(); g.close()
        return b
    }

    private fun emit(b: ByteArrayOutputStream) {
        b.write('\n'.code)
        b.writeTo(output)
        output.flush()
    }

    private val hasSites: Boolean get() = code != null && code.files.isNotEmpty()
    val hasLines: Boolean get() = hasSites && probe != null

    /** Where the call being made now was made from, when the request asks for it and the host declares sites. */
    private fun siteWanted(req: JsonNode): (() -> Site?)? = if (hasSites && req["sites"]?.asBoolean() == true) ({ code!!.here() }) else null

    private fun current(): Adapter = adapter ?: throw BadRequest("no adapter is open: send open first")

    private fun hello(req: JsonNode, g: JsonGenerator) {
        val want = req["protocol"]?.asText()
        if (want == null || want.substringBefore('/') != PROTOCOL.substringBefore('/') || want.substringAfter('/').substringBefore('.') != PROTOCOL.substringAfter('/'))
            throw BadRequest("this host speaks $PROTOCOL, the tool asked for $want")
        val protocol = if (exporter != null) REPLY_PROTOCOL_TEST else if (hasSites) REPLY_PROTOCOL_SITES else REPLY_PROTOCOL
        g.writeStringField("protocol", protocol)
        g.writeStringField("implementation", IMPLEMENTATION)
        req["program"]?.takeIf { it.isTextual }?.let { g.writeStringField("program", it.asText()) }
        g.writeObjectFieldStart("adapters")
        for ((name, mutants) in adapters) {
            g.writeObjectFieldStart(name)
            g.writeArrayFieldStart("capabilities"); CAPABILITIES.forEach { g.writeString(it) }; if (stalls(name)) g.writeString("stall"); if (hasSites) g.writeString("sites"); if (hasLines) g.writeString("lines"); if (exporter != null) g.writeString("test"); g.writeEndArray()
            g.writeArrayFieldStart("mutants"); mutants.forEach { g.writeString(it) }; g.writeEndArray()
            if (sources.isNotEmpty()) { g.writeObjectFieldStart("sources"); for ((f, sha) in sources) g.writeStringField(f, sha); g.writeEndObject() }
            g.writeNumberField("maxItems", MAX_ITEMS)
            if (hasSites) { g.writeObjectFieldStart("code"); for ((f, sha) in code!!.files) g.writeStringField(f, sha); g.writeEndObject() }
            g.writeEndObject()
        }
        g.writeEndObject()
    }

    /** `test`: the text of a failing test of one difference the tool found, in the code's own language and harness (capability `test`, protocol 1.3). */
    private fun test(req: JsonNode, g: JsonGenerator) {
        val name = req["adapter"]?.takeIf { it.isTextual }?.asText() ?: throw BadRequest("test names an adapter")
        val known = adapters[name] ?: throw BadRequest("no adapter $name", "not-found")
        val mutant = req["mutant"]?.takeIf { !it.isNull }?.asText()
        if (mutant != null && mutant !in known) throw BadRequest("adapter $name has no mutant $mutant", "not-found")
        val (file, text) = try { exporter!!.render(name, mutant, req["scenario"] ?: throw BadRequest("test has scenario")) } catch (e: TestExport.Unsupported) { throw BadRequest(e.message ?: "unsupported", "unsupported") } catch (e: TestExport.Malformed) { throw BadRequest(e.message ?: "the scenario is malformed") }
        g.writeObjectFieldStart("test"); g.writeStringField("file", file); g.writeStringField("text", text); g.writeEndObject()
    }

    private fun open(req: JsonNode, g: JsonGenerator) {
        noRun("open")
        val name = req["adapter"]?.takeIf { it.isTextual }?.asText() ?: throw BadRequest("open names an adapter")
        val mutant = req["mutant"]?.takeIf { !it.isNull }?.asText()
        val known = adapters[name] ?: throw BadRequest("no adapter $name", "not-found")
        if (mutant != null && mutant !in known) throw BadRequest("adapter $name has no mutant $mutant", "not-found")
        adapter = make(name, mutant) ?: throw BadRequest("no adapter $name", "not-found")
        openName = name
        handles = HashMap(); handleObs = HashMap(); lastObs = null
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
        val w = a.observe()
        handleObs[h] = w; lastObs = w
        g.writeFieldName("observe"); observe(g, w)
    }

    private fun keep(a: Adapter): Long { val h = nextHandle++; handles[h] = a.snapshot(); return h }

    /** A handle the host does not hold is ignored: a release is of a handle the tool does not need; the handle a held run was started from is not released. */
    private fun release(snaps: JsonNode?) {
        if (snaps != null && !snaps.isArray) throw BadRequest("snaps is a list of handles")
        snaps?.forEach {
            val h = it.asLong()
            if (held != null && h == heldFrom) throw BadRequest("the handle $h is the one the held run was started from: it is not released while the run is held")
            handles.remove(h); handleObs.remove(h)
        }
    }

    private fun steps(req: JsonNode, g: JsonGenerator) {
        val a = current()
        val items = req["items"]?.takeIf { it.isArray } ?: throw BadRequest("steps has items, a list")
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
    private class Calls(val labels: ArrayList<String> = ArrayList(), val worlds: ArrayList<World> = ArrayList(), val sites: ArrayList<Site?> = ArrayList())

    private fun stepItem(a: Adapter, item: JsonNode, g: JsonGenerator) {
        val from = item["from"] ?: throw BadRequest("an item has from")
        val base: World?
        if (from.isIntegralNumber) { a.restore(handles[from.asLong()] ?: throw BadRequest("no snapshot ${from.asLong()}", "not-found")); base = handleObs[from.asLong()] }
        else if (!from.isTextual || from.asText() != "current") throw BadRequest("from is a snapshot handle or \"current\"")
        else base = lastObs
        val lines = hasLines && item["lines"]?.asBoolean() == true
        if (lines) probe!!.begin()
        val command = cmd(item["cmd"] ?: throw BadRequest("an item has cmd"))
        val now = nowOf(item)
        val variant = item["variant"]?.asText() ?: ""
        val points = item["points"]
        val obsMode = item["observe"]
        val wantChanges = obsMode != null && obsMode.isTextual && obsMode.asText() == "changes"
        if (obsMode != null && !wantChanges && !obsMode.isBoolean) throw BadRequest("observe is false, absent or \"changes\"")
        if (wantChanges && base == null) throw BadRequest("observe \"changes\" is relative to the state the item starts from, and the host does not know the world it showed")
        val calls = Calls()
        val wantWorlds = item["observeCalls"]?.asBoolean() == true
        val site = siteWanted(item)
        /** A call is recorded: its label, the world before it when asked, and where it was made from when asked. */
        fun record(l: String) { calls.labels += l; if (wantWorlds) calls.worlds += if (lines) probe!!.aside { a.observe() } else a.observe(); if (site != null) calls.sites += site() }
        var failAt = 0
        var injected: String? = null
        val pts: Points = when {
            points == null || (points.isTextual && points.asText() == "none") -> Points.NONE
            points.isTextual && points.asText() == "record" -> Points { record(it) }
            points.isObject && points["fail"]?.isIntegralNumber == true -> {
                failAt = points["fail"].asLong().takeIf { it in 1..INT_MAX }?.toInt() ?: throw BadRequest("points fail is a whole number of 1 or more")
                Points { l -> record(l); if (calls.labels.size == failAt) { injected = l; throw InjectedFault(l) } }
            }
            points.isObject && points["lose"]?.isIntegralNumber == true -> {
                val loseAt = points["lose"].asLong().takeIf { it in 1..INT_MAX }?.toInt() ?: throw BadRequest("points lose is a whole number of 1 or more")
                LoseAt(loseAt) { l -> if (calls.labels.size < loseAt) record(l) }
            }
            points.isObject && points["late"]?.isIntegralNumber == true -> {
                val lateAt = points["late"].asLong().takeIf { it in 1..INT_MAX }?.toInt() ?: throw BadRequest("points late is a whole number of 1 or more")
                LateAt(lateAt) { l -> if (calls.labels.size < lateAt) record(l) }
            }
            points.isObject && points["stall"]?.isIntegralNumber == true -> {
                if (!stalls(openName)) throw BadRequest("points stall: this adapter does not declare stall", "unsupported")
                val stallAt = points["stall"].asLong().takeIf { it in 1..INT_MAX }?.toInt() ?: throw BadRequest("points stall is a whole number of 1 or more")
                val bound = points["hangMs"]?.takeIf { it.isIntegralNumber }?.asLong()?.takeIf { it >= 1 } ?: throw BadRequest("points stall carries hangMs, a whole number of 1 or more")
                StallAt(stallAt, bound) { l -> if (calls.labels.size < stallAt) { calls.labels += l; if (wantWorlds) calls.worlds += if (lines) probe!!.aside { a.observe() } else a.observe() } }
            }
            else -> throw BadRequest("points is \"none\", \"record\", {\"fail\":k}, {\"lose\":k}, {\"late\":k} or {\"stall\":k,\"hangMs\":t}")
        }
        val reply = try { a.apply(command, now, variant, pts) } catch (e: Throwable) { Reply.Crashed("threw ${e.javaClass.simpleName}: ${e.message}") }
        // a late call is made now: after the command, before anything is observed
        (pts as? LateAt)?.land()
        // a stalled call still held is ended now (the command returned without cancelling it), and its thread waited for
        (pts as? StallAt)?.end()
        val ranLines = if (lines) probe!!.end() else null
        (pts as? StallAt)?.takeIf { it.refused }?.let { throw BadRequest("${it.stalled}: a suspend call cannot be stalled by this adapter (it cannot see a coroutine's cancellation)", "unsupported") }
        g.writeStartObject()
        g.writeFieldName("reply"); reply(g, reply)
        if (!(points == null || (points.isTextual && points.asText() == "none"))) calls(g, calls)
        ranLines?.let { writeLines(g, it) }
        (pts as? LoseAt)?.lost?.let { injected = it }
        (pts as? LateAt)?.late?.let { injected = it }
        (pts as? StallAt)?.stalled?.let { injected = it }
        injected?.let { g.writeStringField("injected", it) }
        (pts as? StallAt)?.takeIf { it.stalled != null }?.let { g.writeStringField("stall", (it.ended ?: StallAt.Ended.HUNG).name.lowercase()); if (it.leaked) g.writeBooleanField("leaked", true) }
        var seen: World? = null
        if (wantChanges) { val w = a.observe(); seen = w; changes(g, base!!, w); g.writeStringField("digest", Canon.digest(w)) }
        else if (!(obsMode != null && obsMode.isBoolean && !obsMode.asBoolean())) { val w = a.observe(); seen = w; g.writeFieldName("observe"); observe(g, w) }
        if (item["fingerprint"]?.asBoolean() == true) g.writeStringField("fingerprint", a.fingerprint())
        if (item["keep"]?.asBoolean() == true) { val h = keep(a); g.writeNumberField("snap", h); if (seen != null) handleObs[h] = seen }
        lastObs = seen
        g.writeEndObject()
    }

    /** `changes`: what differs from `base` in `w`: the rows added or changed (in full), the refs removed, the outbox entries added and removed (a multiset). */
    private fun changes(g: JsonGenerator, base: World, w: World) {
        g.writeObjectFieldStart("changes")
        g.writeObjectFieldStart("rows")
        for ((ref, row) in w.rows) if (base.rows[ref].let { it != row && (it == null || Canon.rowText(ref, it) != Canon.rowText(ref, row)) }) {
            g.writeObjectFieldStart(ref.toString()); g.writeStringField("state", row.state)
            g.writeObjectFieldStart("fields"); for ((k, v) in row.fields) if (v != null) { g.writeFieldName(k); scalar(g, v) }; g.writeEndObject(); g.writeEndObject()
        }
        g.writeEndObject()
        g.writeArrayFieldStart("removed"); for (ref in base.rows.keys) if (ref !in w.rows) g.writeString(ref.toString()); g.writeEndArray()
        if (base.outbox == w.outbox) { g.writeArrayFieldStart("outboxAdded"); g.writeEndArray(); g.writeArrayFieldStart("outboxRemoved"); g.writeEndArray(); g.writeEndObject(); return }
        val before = base.outbox.groupBy { Canon.outText(it) }.mapValues { it.value.size }.toMutableMap()
        val added = ArrayList<spectron.kernel.Out>()
        for (o in w.outbox) { val t = Canon.outText(o); val n = before[t] ?: 0; if (n > 0) before[t] = n - 1 else added += o }
        g.writeArrayFieldStart("outboxAdded"); for (o in added) outEntry(g, o); g.writeEndArray()
        g.writeArrayFieldStart("outboxRemoved")
        for (o in base.outbox) { val t = Canon.outText(o); val n = before[t] ?: 0; if (n > 0) { before[t] = n - 1; outEntry(g, o) } }
        g.writeEndArray()
        g.writeEndObject()
    }

    private fun outEntry(g: JsonGenerator, o: spectron.kernel.Out) {
        g.writeStartObject(); g.writeStringField("ref", o.ref.toString()); g.writeStringField("effect", o.effect)
        g.writeObjectFieldStart("payload"); for ((k, v) in o.payload) if (v != null) { g.writeFieldName(k); scalar(g, v) }; g.writeEndObject(); g.writeEndObject()
    }

    private fun calls(g: JsonGenerator, c: Calls) {
        g.writeArrayFieldStart("calls")
        for ((i, l) in c.labels.withIndex()) {
            g.writeStartObject(); g.writeStringField("label", l)
            if (i < c.worlds.size) { g.writeFieldName("observe"); observe(g, c.worlds[i]) }
            if (i < c.sites.size) c.sites[i]?.let { site(g, it) }
            g.writeEndObject()
        }
        g.writeEndArray()
    }

    private fun site(g: JsonGenerator, s: Site) {
        g.writeObjectFieldStart("site"); g.writeStringField("file", s.file); g.writeNumberField("line", s.line); g.writeStringField("function", s.function); g.writeEndObject()
    }

    /** The lines a part ran: files sorted, each with its inclusive `[from, to]` ranges, as the probe gave them. */
    private fun writeLines(g: JsonGenerator, ran: Map<String, List<IntArray>>) {
        g.writeObjectFieldStart("lines")
        for ((f, ranges) in ran.toSortedMap()) {
            g.writeArrayFieldStart(f)
            for (r in ranges) { g.writeStartArray(); g.writeNumber(r[0].toLong()); g.writeNumber(r[1].toLong()); g.writeEndArray() }
            g.writeEndArray()
        }
        g.writeEndObject()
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
        held = null; heldLines = false
        r.abort()
    }

    private fun reaction(g: JsonGenerator, r: Reply) { g.writeFieldName("reply"); reply(g, r) }

    private fun replyOf(r: Ran<Reply>): Reply = when (r) {
        is Ran.Ok -> r.value
        is Ran.Failed -> Reply.Crashed("threw ${r.error.javaClass.simpleName}: ${r.error.message}")
    }

    private fun hung(g: JsonGenerator, who: String, leaked: Boolean) {
        g.writeObjectFieldStart("hung"); g.writeStringField("who", who); g.writeNumberField("afterMs", heldWait); g.writeBooleanField("leaked", leaked); g.writeEndObject()
    }

    /** `start`: from a handle (or the current state), A runs until just before its `park`-th outside call and is held there; the world it holds there is observed on A's own thread. */
    private fun start(req: JsonNode, g: JsonGenerator) {
        val a = current()
        noRun("start")
        val id = req["run"]?.takeIf { it.isIntegralNumber }?.asLong() ?: throw BadRequest("start has run, an integer")
        val park = req["park"]?.takeIf { it.isIntegralNumber }?.asLong()?.takeIf { it in 1..INT_MAX }?.toInt() ?: throw BadRequest("park is a whole number of 1 or more")
        val wait = req["hangMs"]?.let { n -> n.takeIf { it.isIntegralNumber }?.asLong()?.takeIf { it >= 1 } ?: throw BadRequest("hangMs is a whole number of milliseconds, 1 or more") } ?: HANG_MS
        val from = req["from"] ?: throw BadRequest("start has from")
        var fromHandle: Long? = null
        if (from.isIntegralNumber) { fromHandle = from.asLong(); a.restore(handles[fromHandle] ?: throw BadRequest("no snapshot $fromHandle", "not-found")) }
        else if (!from.isTextual || from.asText() != "current") throw BadRequest("from is a snapshot handle or \"current\"")
        val command = cmd(req["cmd"] ?: throw BadRequest("start has cmd"))
        val now = nowOf(req)
        val variant = req["variant"]?.asText() ?: ""
        val lines = hasLines && req["lines"]?.asBoolean() == true
        val observeA: () -> World = if (lines) ({ probe!!.aside { a.observe() } }) else ({ a.observe() })
        val run = HeldRun(wait, observeA, if (hasSites) ({ code!!.here() }) else null)
        heldWait = wait
        lastObs = null
        g.writeNumberField("run", id)
        if (lines) probe!!.begin()
        when (val s = run.start(park) { p -> a.apply(command, now, variant, p) }) {
            is HeldRun.Started.Parked -> {
                held = run; heldId = id; heldFrom = fromHandle; heldLines = lines
                val ran = if (lines) probe!!.end() else null
                g.writeObjectFieldStart("parked"); g.writeStringField("label", s.label); g.writeNumberField("call", park.toLong()); ran?.let { writeLines(g, it) }; g.writeEndObject()
                g.writeFieldName("observe"); observe(g, s.world)
            }
            is HeldRun.Started.Finished -> {
                val ran = if (lines) probe!!.end() else null
                g.writeObjectFieldStart("finished"); reaction(g, replyOf(s.result)); g.writeNumberField("calls", s.calls.toLong()); ran?.let { writeLines(g, it) }; g.writeEndObject()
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
        if (item["observe"]?.takeIf { it.isTextual } != null) throw BadRequest("item 0: B's world is observed in full while a run is held")
        val command = cmd(item["cmd"] ?: throw BadRequest("an item has cmd"))
        val now = nowOf(item)
        val variant = item["variant"]?.asText() ?: ""
        val lines = heldLines && item["lines"]?.asBoolean() == true
        if (lines) probe!!.begin()
        when (val r = run.side { a.apply(command, now, variant, Points.NONE) }) {
            is HeldRun.Side.Blocked -> { g.writeObjectFieldStart("blocked"); g.writeNumberField("afterMs", heldWait); g.writeEndObject(); return }
            is HeldRun.Side.Done -> {
                g.writeArrayFieldStart("results")
                g.writeStartObject()
                reaction(g, replyOf(r.result))
                if (lines) writeLines(g, probe!!.end())
                if (item["observe"]?.asBoolean() != false) { g.writeFieldName("observe"); observe(g, a.observe()) }
                if (item["fingerprint"]?.asBoolean() == true) g.writeStringField("fingerprint", a.fingerprint())
                g.writeEndObject()
                g.writeEndArray()
            }
        }
    }

    private fun theRun(req: JsonNode): HeldRun {
        val id = req["run"]?.takeIf { it.isIntegralNumber }?.asLong() ?: throw BadRequest("the request has run, an integer")
        val run = held
        if (run == null || id != heldId) throw BadRequest("no run $id is held", "not-found")
        return run
    }

    /** `resume`: A continues from the call it was held before, to its end (and B, when it was blocked, ends after it). */
    private fun resume(req: JsonNode, g: JsonGenerator) {
        val a = current()
        val run = theRun(req)
        req["observe"]?.let { if (!it.isBoolean) throw BadRequest("resume's observe is false or absent: the world after a held run is observed in full") }
        g.writeNumberField("run", heldId)
        val lines = heldLines && req["lines"]?.asBoolean() == true
        if (lines) probe!!.begin()
        held = null; heldFrom = null; heldLines = false
        when (val e = run.resume()) {
            is HeldRun.Ended.Hung -> hung(g, e.who, e.leaked)
            is HeldRun.Ended.Finished -> {
                g.writeObjectFieldStart("finished")
                reaction(g, replyOf(e.result))
                // a blocked B ends with A, the two running at once: the lines of this part cannot be told apart and are left out
                if (lines) { if (e.b == null) writeLines(g, probe!!.end()) else probe!!.begin() }
                val w = a.observe()
                if (req["observe"]?.asBoolean() != false) { g.writeFieldName("observe"); observe(g, w) }
                if (req["fingerprint"]?.asBoolean() == true) g.writeStringField("fingerprint", a.fingerprint())
                if (req["keep"]?.asBoolean() == true) { val h = keep(a); g.writeNumberField("snap", h); handleObs[h] = w }
                if (req["observeCalls"]?.asBoolean() == true) {
                    g.writeArrayFieldStart("calls")
                    val wantSites = hasSites && req["sites"]?.asBoolean() == true
                    for ((label, world, at) in e.calls) {
                        g.writeStartObject(); g.writeStringField("label", label); g.writeFieldName("observe"); observe(g, world)
                        if (wantSites && at != null) site(g, at)
                        g.writeEndObject()
                    }
                    g.writeEndArray()
                }
                if (e.b != null) { g.writeObjectFieldStart("b"); reaction(g, replyOf(e.b)); if (req["observe"]?.asBoolean() != false) { g.writeFieldName("observe"); observe(g, w) }; g.writeEndObject() }
                g.writeEndObject()
            }
        }
    }

    /** `abort`: the held A leaves its port with Cancelled: the call it was held before is never made. The code is left as the run left it: the next request is a `reset` or a `from`. */
    private fun abort(req: JsonNode, g: JsonGenerator) {
        current()
        val run = theRun(req)
        g.writeNumberField("run", heldId)
        held = null; heldFrom = null; heldLines = false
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
fun main() = hostMain(null)

/** The host's start; the lines host (kotlin/adapter-jvm-lines) passes how to make a probe for the declared code. */
fun hostMain(lines: ((Code) -> LineProbe?)?) {
    val requests = System.getenv("SPECTRON_ADAPTER_REQUESTS")
    val replies = System.getenv("SPECTRON_ADAPTER_REPLIES")
    val input: InputStream = if (requests != null) FileInputStream(requests) else System.`in`
    val protocol: OutputStream = if (replies != null) FileOutputStream(replies) else FileOutputStream(FileDescriptor.out)
    System.setOut(System.err)
    Host.exitWithParent()
    val names = adapterNames().associateWith { flagsOf(it) }
    val code = ownCode()
    val host = Host(names, { name, mutant -> adapterByName(if (mutant == null) name else "$name~$mutant") }, input, protocol, ownSources(), ::stallsOf, code, code?.let { lines?.invoke(it) }, TestExport("spectron.adapterByName"))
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

/** The files of the code under test, named by `-Dspectron.code=<source root>:<source root>` (paths relative to the working directory): what the host declares as `code`. */
private fun ownCode(): Code? {
    val roots = System.getProperty("spectron.code")?.split(File.pathSeparatorChar)?.filter { it.isNotEmpty() }?.map { File(it) } ?: return null
    return Code(roots).takeIf { it.files.isNotEmpty() }
}
