package spectron.lines

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import spectron.Code
import spectron.Host
import spectron.adapterByName
import spectron.adapterNames
import spectron.flagsOf
import spectron.stallsOf
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The capability `lines`: a host with a JaCoCo probe reports which lines of the code under test ran in each part of a command.
 * These tests run with `-javaagent:...jacocoagent.jar=includes=standin.*,output=none`, so the stand-in code is instrumented.
 */
class JacocoProbeTest {
    private val mapper = ObjectMapper()
    private val code = Code(listOf(File("kotlin/standin-cancel/src/main/kotlin"), File("kotlin/standin-signup/src/main/kotlin")))
    private val cancel = "kotlin/standin-cancel/src/main/kotlin/standin/cancel/Cancel.kt"

    /** The line of Cancel.kt that says [text]. */
    private fun lineOf(text: String): Int = File(cancel).readLines().indexOfFirst { text in it } + 1

    /** The v1 write of the transient target: `update`, with no expected status. */
    private val updateLine get() = lineOf("repository.update(order.id, OrderStatus.CANCELING)")

    private fun serve(vararg requests: String): List<JsonNode> {
        val probe = checkNotNull(JacocoProbe.connect(code)) { "no JaCoCo agent: the tests run with -javaagent:...jacocoagent.jar=includes=standin.*,output=none" }
        val out = ByteArrayOutputStream()
        val host = Host(
            adapterNames().associateWith { flagsOf(it) },
            { name, mutant -> if (mutant == null) adapterByName(name) else null },
            ByteArrayInputStream((requests.joinToString("\n") + "\n").toByteArray()), out,
            stalls = ::stallsOf, code = code, probe = probe,
        )
        assertEquals(0, host.serve())
        return out.toString(Charsets.UTF_8).lines().filter { it.isNotBlank() }.map { mapper.readTree(it) }
    }

    private val opened = arrayOf("""{"id":1,"op":"open","adapter":"cancel-v1"}""")
    private val reset = """{"id":2,"op":"reset"}"""

    private fun cmd(kind: String) = when (kind) {
        "create" -> """{"create":{"machine":"order","key":1,"input":{"shipped_at":null}}}"""
        "cancel" -> """{"send":{"machine":"order","key":1,"event":"cancel","payload":{"permanent":false,"canceled_at":0}}}"""
        "cancelPermanent" -> """{"send":{"machine":"order","key":1,"event":"cancel","payload":{"permanent":true,"canceled_at":0}}}"""
        else -> error("no such command: $kind")
    }

    private fun item(id: Int, from: String, kind: String, points: String = "\"none\"", extra: String = "") =
        """{"id":$id,"op":"steps","items":[{"from":$from,"cmd":${cmd(kind)},"variant":"","now":0,"points":$points$extra}]}"""

    /** Whether [line] of Cancel.kt is inside a range of [lines] (the `lines` of a part: ranges by file). */
    private fun ran(lines: JsonNode, line: Int): Boolean = lines[cancel]?.any { it[0].asInt() <= line && line <= it[1].asInt() } ?: false

    private fun sortedAndMerged(ranges: JsonNode) {
        var before = -1
        for (i in 0 until ranges.size()) {
            val from = ranges[i][0].asInt()
            val to = ranges[i][1].asInt()
            assertTrue(to >= from && from > before, "$ranges is not sorted and merged")
            before = to
        }
    }

    @Test fun helloDeclaresTheCapabilityLines() {
        val r = serve("""{"id":1,"op":"hello","protocol":"spectron-adapter/1"}""")[0]
        assertEquals("spectron-adapter/1.2", r["protocol"].asText())
        assertTrue(r["adapters"]["cancel-v1"]["capabilities"].any { it.asText() == "lines" }, r.toString())
    }

    @Test fun aPartReportsTheLinesTheCodeRan() {
        val r = serve(*opened, reset, item(3, "\"current\"", "create", extra = ""","keep":true"""), item(4, "2", "cancel", "\"record\"", ""","lines":true"""))
        val lines = r[3]["results"][0]["lines"]
        assertTrue(ran(lines, updateLine), "the v1 write is missing: $lines")
        val files = lines.fieldNames().asSequence().toList()
        assertTrue(files.isNotEmpty(), "no line at all: $lines")
        for (f in files) assertTrue(f in code.files, "$f is not a file of the code")
        for (f in files) sortedAndMerged(lines[f])
    }

    @Test fun theSameItemTwiceFromTheSameHandleGivesTheSameLines() {
        val r = serve(*opened, reset, item(3, "\"current\"", "create", extra = ""","keep":true"""),
            item(4, "2", "cancel", extra = ""","lines":true"""), item(5, "2", "cancel", extra = ""","lines":true"""))
        val a = r[3]["results"][0]["lines"]
        val b = r[4]["results"][0]["lines"]
        assertTrue(a.size() > 0, a.toString())
        assertEquals(a.toString(), b.toString())
    }

    @Test fun theHostsOwnReadingOfTheCodeIsAside() {
        // the same item twice from the same handle, once with observeCalls (the host reads the world before each call, through the probe's aside) and once without: the part's lines must be the same
        val partLines = { observeCalls: Boolean ->
            serve(*opened, reset, item(3, "\"current\"", "create", extra = ""","keep":true"""),
                item(4, "2", "cancel", "\"record\"", ""","lines":true,"keep":true""" + if (observeCalls) ""","observeCalls":true""" else ""))[3]["results"][0]["lines"]
        }
        val with = partLines(true)
        val without = partLines(false)
        assertTrue(ran(with, updateLine), "the v1 write is missing: $with")
        assertTrue(ran(without, updateLine), "the v1 write is missing: $without")
        assertEquals(with.toString(), without.toString(), "the host's own reading of the code leaked into the part: $without, beside $with")
    }

    @Test fun aHeldRunReportsTheLinesOfEachOfItsParts() {
        val r = serve(
            *opened, reset, item(3, "\"current\"", "create", extra = ""","keep":true"""),
            """{"id":4,"op":"start","run":1,"from":2,"cmd":${cmd("cancel")},"variant":"","now":0,"park":2,"lines":true}""",
            """{"id":5,"op":"steps","items":[{"from":"current","cmd":${cmd("cancelPermanent")},"variant":"","now":0,"points":"none","lines":true}]}""",
            """{"id":6,"op":"resume","run":1,"lines":true}""",
        )
        val parked = r[3]["parked"]
        assertTrue(parked.isObject, "A did not park: ${r[3]}")
        assertTrue(!ran(parked["lines"], updateLine), "A had not reached the write yet: $parked")
        assertTrue(r[4]["results"][0]["lines"].size() > 0, r[4].toString())
        assertTrue(ran(r[5]["finished"]["lines"], updateLine), r[5].toString())
    }

    private val suspendFile = "kotlin/standin-cancel/src/main/kotlin/standin/cancel/SuspendCancel.kt"

    @Test fun aBlockedBLeavesTheLinesOfTheResumeOut() {
        val r = serve(
            """{"id":1,"op":"open","adapter":"cancel-fixed-locked"}""", reset, item(3, "\"current\"", "create", extra = ""","keep":true"""),
            """{"id":4,"op":"start","run":1,"from":2,"cmd":${cmd("cancel")},"variant":"","now":0,"park":1,"hangMs":300,"lines":true}""",
            """{"id":5,"op":"steps","items":[{"from":"current","cmd":${cmd("cancelPermanent")},"variant":"","now":0,"points":"none","lines":true}]}""",
            """{"id":6,"op":"resume","run":1,"lines":true}""",
        )
        assertTrue(r[3].has("parked"), r[3].toString())
        assertTrue(r[4].has("blocked"), "B was not blocked: ${r[4]}")
        val finished = r[5]["finished"]
        assertTrue(finished != null && !finished.has("lines"), "the lines of a part that two commands ran in are not reported: ${r[5]}")
        assertTrue(finished["b"] != null && !finished["b"].has("lines"), "the lines of a blocked B are not reported: ${r[5]}")
    }

    @Test fun aSuspendCommandThatResumesOnAnotherThreadStillReportsItsLines() {
        val r = serve(
            """{"id":1,"op":"open","adapter":"cancel-fixed-suspend"}""", reset, item(3, "\"current\"", "create", extra = ""","keep":true"""),
            """{"id":4,"op":"start","run":1,"from":2,"cmd":${cmd("cancel")},"variant":"","now":0,"park":1,"lines":true}""",
            """{"id":5,"op":"resume","run":1,"lines":true}""",
        )
        assertTrue(r[3].has("parked"), r[3].toString())
        val lines = r[4]["finished"]["lines"]
        val persist = File(suspendFile).readLines().indexOfFirst { "repository.cancel(order.id" in it } + 1
        val ranges = lines[suspendFile]
        assertTrue(ranges != null && ranges.any { it[0].asInt() <= persist && persist <= it[1].asInt() }, "the line of the call that ran on spectron-hop is missing: $lines")
    }
}
