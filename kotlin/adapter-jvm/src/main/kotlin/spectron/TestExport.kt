package spectron

import com.fasterxml.jackson.databind.JsonNode

/**
 * The failing test's text, in the code's own language and harness: what the tool sends in a `test` request (#TestScenario, schema/adapter.cue, protocol 1.3) rendered as
 * a Kotlin test of the exported tests. The test drives the code through [Exported] and the registry `factory` names, so it fails while the code differs from the
 * specification on the path the tool sends, and passes once it does not. The tool writes it as it comes and never runs it.
 *
 * Every value is written by the literals below, and the same scenario always gives the same bytes.
 */
class TestExport(private val factory: String) {
    /** A scenario of a kind (or a fault) this generator exports no test of. */
    class Unsupported(message: String) : RuntimeException(message)

    /** A scenario that is not what the protocol says one is (a key missing, a value of another shape): the host answers it `bad-request`. */
    class Malformed(message: String) : RuntimeException(message)

    companion object {
        private val WORDS = mapOf("seq" to "a sequential", "fault" to "a fault injection", "inter" to "an interleaved")
        private val FAULTS = mapOf(
            "fail" to "fails before it reaches the outside",
            "lose" to "loses its answer after it took effect",
            "late" to "times out before it takes effect, and lands after the command",
        )
        private val writer = com.fasterxml.jackson.databind.ObjectMapper()

        /** A command as a Kotlin literal: `Cmd.Create("order", 1, mapOf(), "pending")`. Every scenario gives the same bytes: the maps are written with their keys sorted. */
        fun cmdLit(n: JsonNode): String = when {
            n.has("create") -> {
                val c = n["create"]
                "Cmd.Create(${str(c["machine"])}, ${int(c["key"])}, ${map(c["input"])}, ${if (c["state"] == null || c["state"].isNull) "null" else str(c["state"])})"
            }
            n.has("send") -> "Cmd.Send(${str(n["send"]["machine"])}, ${int(n["send"]["key"])}, ${str(n["send"]["event"])}, ${map(n["send"]["payload"])})"
            n.has("env") -> "Cmd.Env(${str(n["env"]["machine"])}, ${int(n["env"]["key"])}, ${str(n["env"]["event"])})"
            n.has("advance") -> "Cmd.Advance(${n["advance"].asLong()}L)"
            else -> throw Malformed("the scenario holds ${n}, which is not a command")
        }

        private fun map(n: JsonNode?): String {
            if (n == null || !n.isObject || n.size() == 0) return "mapOf()"
            val parts = n.fields().asSequence().filter { !it.value.isNull }.map { "${lit(it.key)} to ${value(it.value)}" }.sorted().joinToString(", ")
            return "mapOf($parts)"
        }

        private fun value(n: JsonNode): String = when {
            n.isBoolean -> n.asBoolean().toString()
            n.isIntegralNumber -> "${n.asLong()}L"
            n.isTextual -> lit(n.asText())
            else -> throw Malformed("a command value is an integer or a boolean, not $n")
        }

        /** A string as a Kotlin literal, always the same: `$` is escaped so no template reads it. A null is the empty string. */
        private fun str(n: JsonNode?): String {
            if (n == null || n.isNull) return "\"\""
            if (!n.isTextual) throw Malformed("the scenario holds $n, which is not text")
            return lit(n.asText())
        }

        private fun str(s: String): String = lit(s)

        private fun lit(text: String): String {
            val sb = StringBuilder("\"")
            for (c in text) sb.append(
                when (c) {
                    '\\' -> "\\\\"; '"' -> "\\\""; '\n' -> "\\n"; '\r' -> "\\r"; '\t' -> "\\t"; '$' -> "\\$"; else -> c.toString()
                })
            return sb.append('"').toString()
        }

        private fun int(n: JsonNode?): Int = n?.takeIf { it.isIntegralNumber }?.asInt() ?: throw Malformed("the scenario holds $n, which is not an integer")

        private val lineEnd = Regex("\\s*[\r\n\u2028\u2029\u000B\u000C\u0085]\\s*")

        /** A string on one comment line: every line terminator (\r, \n, U+2028, U+2029, U+000B, U+000C, U+0085 end a line comment) becomes one space. */
        private fun oneline(text: String): String = text.replace(lineEnd, " ")

        /** The name of a class, as the slugs give it: `cancel-v1~guardTransient` becomes `CancelV1GuardTransient`. */
        private fun camel(s: String): String = s.split(Regex("[^a-z0-9]+")).filter { it.isNotEmpty() }.joinToString("") { it.replaceFirstChar { c -> c.uppercaseChar() } }

        /** A world as the raw string of a test: its canonical JSON, with `$` written as `${'$'}` so no template reads it. */
        private fun worldLit(node: JsonNode?): String {
            val text = writer.writeValueAsString(node)
            if ("\"\"\"" in text) error("internal: a world's JSON holds a triple quote, which a raw string cannot carry")
            val raw = "\"\"\""
            return raw + text.replace("$", "\${'$'}") + raw
        }
    }

    /**
     * The test of one scenario, as `{"file", "text"}`: `Spectron<CamelSlug><Kind>Test.kt`, one class and one test of it. A `TestExport.Unsupported` when this
     * generator exports no test of that kind.
     */
    fun render(adapter: String, mutant: String?, scenario: JsonNode): Pair<String, String> =
        try { renderChecked(adapter, mutant, scenario) }
        catch (e: NullPointerException) { throw Malformed("the scenario does not hold what a test of its kind is made of") }
        catch (e: ClassCastException) { throw Malformed("the scenario does not hold what a test of its kind is made of") }

    private fun renderChecked(adapter: String, mutant: String?, scenario: JsonNode): Pair<String, String> {
        check(scenario)
        val kind = scenario["kind"].asText()
        val slug = (adapter + (if (mutant != null) "~$mutant" else "")).lowercase().map { if (it.isLetterOrDigit()) it else '_' }.joinToString("").trim('_')
        val file = "Spectron${camel(slug)}${kind.replaceFirstChar { it.uppercaseChar() }}Test.kt"
        val extra = when (kind) {
            "seq" -> ""
            "fault" -> ", and makes one of its outside calls fail where the replay made it fail"
            else -> ", and holds A before its outside call with the adapter library's own pause"
        }
        val title = oneline(scenario["title"].asText())
        val out = mutableListOf<String>()
        out += "// A failing test exported by spectron (spectron replay --test) from ${WORDS[kind]} difference:"
        out += "//   $title; program sha256 ${oneline(scenario["program"]["sha256"].asText(""))}"
        val found = oneline(scenario["found"].asText(""))
        if (found.isNotEmpty()) out += "//   found: $found"
        out += "// It fails while the code differs from the specification on this path, and passes once it does not."
        out += "// It drives the code through its adapter (${oneline(adapter)}), as the replay did$extra."
        out += "// Run, from the kotlin folder, with this file's folder as <dir>:  ./gradlew -Pspectron.exported=<dir> :adapter-jvm:exportedAsFound"
        out += "// -Pspectron.exported.builds=${oneline(adapter)}=<another build> :adapter-jvm:exportedFixed runs it on another build of the code: the bare adapter name, whole (the build drops the mutant)."
        out += ""
        out += "package spectron.exported"
        out += ""
        out += "import kotlin.test.Test"
        out += "import spectron.Exported"
        out += "import spectron.kernel.Cmd"
        out += ""
        out += "class ${file.removeSuffix(".kt")} {"
        val exclude = scenario["exclude"]
        val excludeLit = if (exclude != null && exclude.isObject && exclude.size() > 0)
            exclude.fields().asSequence().sortedBy { it.key }.joinToString(", ") {
                "${lit(it.key)} to setOf(${it.value.map { f -> lit(f.asText()) }.sorted().joinToString(", ")})"
            }.let { "mapOf($it)" }
        else "emptyMap()"
        out += "    @Test fun ${kind}() {"
        out += "        val t = Exported(${factory}(Exported.build(${lit(adapter)}, ${if (mutant != null) lit(mutant) else "null"})), exclude = $excludeLit)"
        out += body(kind, scenario)
        out += "    }"
        out += "}"
        return file to out.joinToString("\n") + "\n"
    }

    /** Enough of the scenario to render it: a key that is not there is a bad request, not a test of nothing. */
    private fun check(scenario: JsonNode?) {
        if (scenario == null || !scenario.isObject) throw Malformed("a scenario is an object")
        val kind = scenario["kind"]?.asText()
        if (kind !in WORDS) throw Unsupported("this generator exports no test of that kind")
        for (name in listOf("kind", "title", "found", "program", "exclude", "steps"))
            if (!scenario.has(name)) throw Malformed("the scenario has no $name")
        val obj = { v: JsonNode? -> v != null && v.isObject }
        val steps = scenario["steps"]
        if (steps == null || !steps.isArray || steps.any { !obj(it) || !obj(it["cmd"]) })
            throw Malformed("the scenario's steps are commands, each with its instant and the reply of the specification")
        if (!obj(scenario["program"])) throw Malformed("the scenario's program is a path and a sha-256")
        if (!obj(scenario["exclude"])) throw Malformed("the scenario's exclude is an object")
        val has = { v: JsonNode?, names: List<String> -> obj(v) && names.all { v!!.has(it) } }
        if (kind == "seq" && !obj(scenario["world"])) throw Malformed("a sequential scenario holds the specification's world after its last step")
        if (kind == "fault") {
            val f = scenario["fault"]
            if (!has(f, listOf("cmd", "how", "label", "occurrence", "rule", "spec", "before")) || !obj(f!!["cmd"]) || !obj(f["spec"]) || !obj(f["before"]))
                throw Malformed("a fault scenario holds the fault: its command, how the call was made to fail, the label and its occurrence, the rule, and the worlds")
        }
        if (kind == "inter") {
            val p = scenario["pair"]
            if (!has(p, listOf("a", "b", "park", "label", "causal", "hangMs", "outcomes")) || !p!!["outcomes"].isArray || !has(p["a"], listOf("cmd")) || !has(p["b"], listOf("cmd"))
                || p["outcomes"].any { !obj(it) })
                throw Malformed("an interleaved scenario holds the pair: its two sides, the call A is held before, and the outcomes")
        }
    }

    private fun body(kind: String, scenario: JsonNode): List<String> = when (kind) {
        "seq" -> steps(scenario) + listOf("        t.world(${worldLit(scenario["world"])})")
        "fault" -> fault(scenario)
        else -> inter(scenario)
    }

    /** The path, each command as a step of the test: what the specification answered it with is what the test expects. */
    private fun steps(scenario: JsonNode): List<String> = scenario["steps"].mapIndexed { i, s ->
        listOf(
            "        // ${i + 1}. ${oneline(s["text"].asText(""))}",
            "        t.step(${cmdLit(s["cmd"])}, ${s["now"]?.asInt() ?: 0}, ${str(s["variant"]?.asText("") ?: "")}, ${str(s["reply"]?.asText("applied") ?: "applied")})",
        )
    }.flatten()

    private fun fault(scenario: JsonNode): List<String> {
        val f = scenario["fault"]
        val how = f["how"].asText()
        if (how !in FAULTS) throw Unsupported("this generator exports no test of that kind of fault")
        val out = steps(scenario).toMutableList()
        out += "        // ${oneline(f["text"].asText(""))}: its ${oneline(f["label"].asText())} call ${FAULTS[how]}."
        out += "        t.fault(${cmdLit(f["cmd"])}, ${f["now"]?.asInt() ?: 0}, ${str(f["variant"]?.asText("") ?: "")}, ${str(how)}, ${str(f["label"].asText())}, ${f["occurrence"].asInt()}, ${str(f["rule"].asText())},"
        out += "               ${str(f["spec"]["reply"].asText("applied") ?: "applied")}, ${worldLit(f["spec"]["world"])}, ${worldLit(f["before"])})"
        return out
    }

    private fun inter(scenario: JsonNode): List<String> {
        val p = scenario["pair"]
        val out = steps(scenario).toMutableList()
        out += "        // A: ${oneline(p["a"]["text"].asText(""))}"
        out += "        // B: ${oneline(p["b"]["text"].asText(""))}"
        out += "        // A is held before its outside call ${p["park"].asInt()} (${oneline(p["label"].asText(""))} when exported), B runs, then A resumes."
        out += "        t.pair(Exported.Side(${cmdLit(p["a"]["cmd"])}, ${str(p["a"]["variant"].asText("") ?: "")}, ${p["a"]["mayAbort"].asBoolean(false)}),"
        out += "               Exported.Side(${cmdLit(p["b"]["cmd"])}, ${str(p["b"]["variant"].asText("") ?: "")}, ${p["b"]["mayAbort"].asBoolean(false)}),"
        out += "               ${p["now"]?.asInt() ?: 0}, ${p["park"].asInt()}, ${p["causal"].asBoolean(false)}, ${p["hangMs"]?.asLong() ?: 2000L},"
        out += "               listOf(" + p["outcomes"].joinToString(", ") {
            "Exported.Outcome(${str(it["name"].asText(""))}, ${str(it["a"].asText(""))}, ${str(it["b"].asText(""))}, ${worldLit(it["world"])})"
        } + "))"
        return out
    }
}