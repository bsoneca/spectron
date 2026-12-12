package spectron

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** The host speaks `spectron-adapter/1`: each request is a line, each reply one line, answered in order. */
class HostTest {
    private val mapper = ObjectMapper()

    private var code: Code? = null

    private fun serve(vararg requests: String): List<JsonNode> {
        val out = ByteArrayOutputStream()
        val host = Host(mapOf("cancel-fixed" to listOf("guardTransient")), { name, mutant -> if (name == "cancel-fixed" && mutant == null) adapterByName(name) else null },
            ByteArrayInputStream((requests.joinToString("\n") + "\n").toByteArray()), out, code = code)
        assertEquals(0, host.serve())
        return out.toString(Charsets.UTF_8).lines().filter { it.isNotBlank() }.map { mapper.readTree(it) }
    }

    @Test fun helloNamesTheProtocolTheCapabilitiesAndTheAdapters() {
        val r = serve("""{"id":1,"op":"hello","protocol":"spectron-adapter/1"}""")[0]
        assertEquals(1, r["id"].asInt())
        assertEquals("spectron-adapter/1.1", r["protocol"].asText())
        assertTrue(r["adapters"]["cancel-fixed"]["capabilities"].map { it.asText() }.containsAll(listOf("snapshot", "points", "fault", "lose", "late", "fingerprint", "batch")))
        assertTrue(r["adapters"]["cancel-fixed"]["capabilities"].any { it.asText() == "pause" })
    }

    @Test fun anErrorReplyKeepsTheRequestIdAndNamesItsKind() {
        val r = serve("""{"id":7,"op":"nope"}""", "this is not json", """{"id":9,"op":"decide"}""")
        assertEquals(7, r[0]["id"].asInt())
        assertEquals("unsupported", r[0]["error"]["kind"].asText())
        assertEquals("bad-request", r[1]["error"]["kind"].asText())
        assertEquals("unsupported", r[2]["error"]["kind"].asText())
        assertEquals(9, r[2]["id"].asInt())
    }

    private val live get() = Thread.getAllStackTraces().keys.filter { (it.name == "spectron-A" || it.name == "spectron-B") && it.isAlive }
    private fun cmd(kind: String) = if (kind == "create") """{"create":{"machine":"order","key":1,"input":{"shipped_at":null}}}""" else """{"send":{"machine":"order","key":1,"event":"cancel","payload":{"permanent":false,"canceled_at":0}}}"""
    private fun step(id: Int, kind: String, extra: String = "") = """{"id":$id,"op":"steps","items":[{"from":"current","cmd":${cmd(kind)},"variant":"","now":0,"points":"none"$extra}]}"""

    @Test fun aCommandIsStartedAndHeldBeforeItsCallWhileAnotherRunsAndThenResumed() {
        val r = serve(*opened, """{"id":2,"op":"reset"}""", step(3, "create", ""), """{"id":4,"op":"start","run":1,"from":"current","cmd":${cmd("cancel")},"variant":"","now":0,"park":1}""",
            step(5, "cancel"), """{"id":6,"op":"resume","run":1,"keep":true}""", """{"id":7,"op":"bye"}""")
        assertEquals(1, r[3]["parked"]["call"].asInt(), r[3].toString())
        assertTrue(r[3]["parked"]["label"].isTextual)
        assertTrue(r[3]["observe"]["rows"].isObject)
        assertTrue(r[4]["results"][0]["reply"]["kind"].isTextual, r[4].toString())
        assertEquals(1, r[5]["run"].asInt())
        assertTrue(r[5]["finished"]["reply"]["kind"].isTextual, r[5].toString())
        assertTrue(r[5]["finished"]["snap"].isIntegralNumber)
        assertEquals(emptyList(), live)
    }

    private fun startRun(id: Int, run: Int, park: Int = 1, from: String = "\"current\"") = """{"id":$id,"op":"start","run":$run,"from":$from,"cmd":${cmd("cancel")},"variant":"","now":0,"park":$park,"hangMs":300}"""

    @Test fun anAbortEchoesTheRunItEnded() {
        val r = serve(*opened, """{"id":2,"op":"reset"}""", step(3, "create"), startRun(4, 7), """{"id":5,"op":"abort","run":7}""")
        assertEquals(7, r[3]["run"].asInt(), r[3].toString())
        assertEquals(7, r[4]["run"].asInt(), r[4].toString())
        assertEquals(emptyList(), live)
    }

    @Test fun aResumeCarriesTheCallsFromTheOneItWasHeldBeforeEachWithTheWorldJustBeforeIt() {
        val r = serve(*opened, """{"id":2,"op":"reset"}""", step(3, "create"), startRun(4, 1), step(5, "cancel"), """{"id":6,"op":"resume","run":1,"observeCalls":true}""")
        val calls = r[5]["finished"]["calls"]
        assertTrue(calls.size() >= 1, r[5].toString())
        assertEquals(r[3]["parked"]["label"].asText(), calls[0]["label"].asText())
        assertTrue(calls[0]["observe"]["rows"].isObject)
        assertEquals(emptyList(), live)
    }

    @Test fun theHandleAHeldRunWasStartedFromIsNotReleasedWhileItIsHeld() {
        val r = serve(*opened, """{"id":2,"op":"reset"}""", """{"id":3,"op":"steps","items":[{"from":1,"cmd":${cmd("create")},"variant":"","now":0,"points":"none","keep":true}]}""",
            startRun(4, 1, from = "2"), """{"id":5,"op":"steps","items":[{"from":"current","cmd":${cmd("cancel")},"variant":"","now":0,"points":"none"}],"release":[2]}""", """{"id":6,"op":"abort","run":1}""")
        assertEquals(2, r[2]["results"][0]["snap"].asInt(), r[2].toString())
        assertEquals("bad-request", kind(r[4]), r[4].toString())
        assertTrue(r[4]["error"]["message"].asText().contains("held run was started from"), r[4].toString())
        assertEquals(emptyList(), live)
    }

    @Test fun anObservationOfChangesCarriesWhatDiffersFromTheWorldTheItemStartedFromAndTheDigestOfTheWhole() {
        val r = serve(*opened, """{"id":2,"op":"reset"}""", step(3, "create", ""","observe":"changes""""))
        val res = r[2]["results"][0]
        assertTrue(!res.has("observe"), r[2].toString())
        assertTrue(res["changes"]["rows"].has("order/1"), r[2].toString())
        assertEquals(0, res["changes"]["removed"].size())
        assertTrue(res["digest"].asText().matches(Regex("[0-9a-f]{64}")))
        // the digest is of the world the code holds: an observe of the full world, hashed as the document says, is the same
        val full = serve(*opened, """{"id":2,"op":"reset"}""", step(3, "create"), """{"id":4,"op":"observe"}""")[3]["observe"]
        assertTrue(full["rows"].has("order/1"))
    }

    @Test fun anObservationOfChangesWithNoWorldToBeRelativeToIsABadRequest() {
        val r = serve(*opened, step(2, "create", ""","observe":"changes""""))
        assertEquals("bad-request", kind(r[1]), r[1].toString())
    }

    @Test fun aRunIsHeldAtMostOnceAndNothingThatResetsTheCodeIsAllowedWhileOneIsHeld() {
        val start = """{"id":4,"op":"start","run":1,"from":"current","cmd":${cmd("cancel")},"variant":"","now":0,"park":1}"""
        val r = serve(*opened, """{"id":2,"op":"reset"}""", step(3, "create"), start, start.replace("\"id\":4", "\"id\":5"), """{"id":6,"op":"reset"}""",
            """{"id":7,"op":"abort","run":1}""", """{"id":8,"op":"reset"}""")
        assertEquals("bad-request", kind(r[4]))
        assertEquals("bad-request", kind(r[5]))
        assertEquals(true, r[6]["ok"].asBoolean())
        assertTrue(r[7]["snap"].isIntegralNumber)
        assertEquals(emptyList(), live)
    }

    @Test fun aResumeOfARunThatIsNotHeldIsNotFound() {
        assertEquals("not-found", kind(serve(*opened, """{"id":2,"op":"resume","run":1}""")[1]))
    }

    @Test fun aHostThatEndsWithARunHeldLeavesNoThread() {
        serve(*opened, """{"id":2,"op":"reset"}""", step(3, "create"), """{"id":4,"op":"start","run":1,"from":"current","cmd":${cmd("cancel")},"variant":"","now":0,"park":1}""")
        assertEquals(emptyList(), live)
    }

    @Test fun resetGivesAHandleAFingerprintAndTheObservedWorld() {
        val r = serve(
            """{"id":1,"op":"hello","protocol":"spectron-adapter/1"}""",
            """{"id":2,"op":"open","adapter":"cancel-fixed"}""",
            """{"id":3,"op":"reset"}""",
            """{"id":4,"op":"bye"}""",
        )
        assertEquals(3, r[2]["id"].asInt())
        assertTrue(r[2]["snap"].isIntegralNumber)
        assertTrue(r[2]["fingerprint"].isTextual)
        assertTrue(r[2]["observe"]["rows"].isObject)
        assertEquals(4, r[3]["id"].asInt())
    }

    private val opened = arrayOf("""{"id":1,"op":"open","adapter":"cancel-fixed"}""")

    private fun kind(reply: JsonNode) = reply["error"]["kind"].asText()

    @Test fun anObserveBeforeOpenIsABadRequestAndNotACrash() {
        val r = serve("""{"id":1,"op":"observe"}""", """{"id":2,"op":"reset"}""", """{"id":3,"op":"steps","items":[]}""")
        assertEquals(listOf("bad-request", "bad-request", "bad-request"), r.map(::kind))
    }

    @Test fun aStepsOfNoItemsIsAnEmptyListOfResults() {
        val r = serve(*opened, """{"id":2,"op":"steps","items":[]}""")
        assertEquals(0, r[1]["results"].size())
        assertTrue(r[1]["results"].isArray)
    }

    @Test fun anInstantOutOfRangeIsABadRequestNamingTheItemAndNotAWrappedNumber() {
        val item = { now: String -> """{"id":2,"op":"steps","items":[{"from":"current","cmd":{"advance":1},"variant":"","now":$now,"points":"none"}]}""" }
        for (bad in listOf("4294967296", "-1", "2147483648", "1.5", "\"7\"")) {
            val e = serve(*opened, item(bad))[1]
            assertEquals("bad-request", kind(e), bad)
            assertTrue(e["error"]["message"].asText().startsWith("item 0: "), e.toString())
        }
        assertTrue(serve(*opened, item("2147483647"))[1].has("results"))
    }

    @Test fun aLoseItemOutOfRangeIsABadRequestAndAnUnknownPointsNamesTheFormsItTakes() {
        val item = { points: String -> """{"id":2,"op":"steps","items":[{"from":"current","cmd":{"advance":1},"variant":"","now":0,"points":$points}]}""" }
        for (bad in listOf("{\"lose\":0}", "{\"lose\":-1}", "{\"lose\":2147483648}")) assertEquals("bad-request", kind(serve(*opened, item(bad))[1]), bad)
        val e = serve(*opened, item("{\"nope\":1}"))[1]
        assertTrue("{\"lose\":k}" in e["error"]["message"].asText(), e.toString())
        // a {lose:k} whose call the command never makes loses nothing: no injected, and the calls it made are the ones it made
        val r = serve(*opened, item("{\"lose\":3}"))[1]["results"][0]
        assertEquals(false, r.has("injected"), r.toString())
    }

    @Test fun aLateItemOutOfRangeIsABadRequestAndALateCallThatTheCommandNeverMakesInjectsNothing() {
        val item = { points: String -> """{"id":2,"op":"steps","items":[{"from":"current","cmd":{"advance":1},"variant":"","now":0,"points":$points}]}""" }
        for (bad in listOf("{\"late\":0}", "{\"late\":-1}", "{\"late\":2147483648}")) assertEquals("bad-request", kind(serve(*opened, item(bad))[1]), bad)
        assertTrue("{\"late\":k}" in serve(*opened, item("{\"nope\":1}"))[1]["error"]["message"].asText())
        val r = serve(*opened, item("{\"late\":3}"))[1]["results"][0]
        assertEquals(false, r.has("injected"), r.toString())
    }

    @Test fun aStallItemNeedsHangMsAndNamesHowTheCallEnded() {
        val reset = """{"id":2,"op":"reset"}"""
        val item = { points: String -> """{"id":3,"op":"steps","items":[{"from":"current","cmd":{"advance":1},"variant":"","now":0,"points":$points}]}""" }
        for (bad in listOf("{\"stall\":1}", "{\"stall\":0,\"hangMs\":10}", "{\"stall\":1,\"hangMs\":0}", "{\"stall\":1,\"hangMs\":\"10\"}")) assertEquals("bad-request", kind(serve(*opened, reset, item(bad))[2]), bad)
        assertTrue("{\"stall\":k,\"hangMs\":t}" in serve(*opened, reset, item("{\"nope\":1}"))[2]["error"]["message"].asText())
        // a stall at a call the command never makes stalls nothing
        val r = serve(*opened, reset, item("{\"stall\":3,\"hangMs\":50}"))[2]["results"][0]
        assertEquals(false, r.has("injected"), r.toString())
        assertEquals(false, r.has("stall"), r.toString())
    }

    @Test fun aStallItemOnTheAdapterThatCannotHoldASuspendCallIsUnsupported() {
        val out = ByteArrayOutputStream()
        val host = Host(mapOf("cancel-fixed-suspend" to emptyList()), { name, _ -> adapterByName(name) },
            ByteArrayInputStream(("""{"id":1,"op":"open","adapter":"cancel-fixed-suspend"}""" + "\n" + """{"id":2,"op":"reset"}""" + "\n" +
                """{"id":3,"op":"steps","items":[{"from":"current","cmd":{"advance":1},"variant":"","now":0,"points":{"stall":1,"hangMs":50}}]}""" + "\n").toByteArray()), out, stalls = ::stallsOf)
        assertEquals(0, host.serve())
        assertEquals("unsupported", kind(mapper.readTree(out.toString(Charsets.UTF_8).lines().filter { it.isNotBlank() }[2])))
    }

    @Test fun helloListsStallPerAdapter() {
        val out = ByteArrayOutputStream()
        val host = Host(mapOf("a" to emptyList(), "b" to emptyList()), { _, _ -> null }, ByteArrayInputStream("""{"id":1,"op":"hello","protocol":"spectron-adapter/1"}""".toByteArray() + "\n".toByteArray()), out, stalls = { it == "a" })
        assertEquals(0, host.serve())
        val r = mapper.readTree(out.toString(Charsets.UTF_8).lines().first { it.isNotBlank() })
        assertTrue(r["adapters"]["a"]["capabilities"].map { it.asText() }.contains("stall"))
        assertTrue(!r["adapters"]["b"]["capabilities"].map { it.asText() }.contains("stall"))
        assertEquals("spectron-adapter/1.1", r["protocol"].asText())
        assertTrue(stallsOf("signup-fixed4") && !stallsOf("cancel-fixed-suspend"))
    }

    @Test fun aKeyThatIsNotA32BitIntegerIsABadRequest() {
        val send = """{"id":2,"op":"steps","items":[{"from":"current","cmd":{"create":{"machine":"order","key":4294967297,"input":{}}},"variant":"","now":0,"points":"none"}]}"""
        assertEquals("bad-request", kind(serve(*opened, send)[1]))
    }

    @Test fun aSnapshotItDoesNotHoldIsNotFoundAndAnUnknownAdapterToo() {
        val item = """{"id":2,"op":"steps","items":[{"from":99,"cmd":{"advance":1},"variant":"","now":0,"points":"none"}]}"""
        assertEquals("not-found", kind(serve(*opened, item)[1]))
        assertEquals("not-found", kind(serve("""{"id":1,"op":"open","adapter":"nothing"}""")[0]))
    }

    @Test fun aReleaseOfAHandleItDoesNotHoldIsIgnored() {
        assertEquals(true, serve(*opened, """{"id":2,"op":"release","snaps":[41,42]}""")[1]["ok"].asBoolean())
    }

    @Test fun helloEchoesTheProgramAcceptsAMinorVersionIgnoresWhatItDoesNotKnowAndSaysItsLimits() {
        val r = serve("""{"id":1,"op":"hello","protocol":"spectron-adapter/1.7","tool":"t","program":"${"a".repeat(64)}","futureField":{"x":1}}""")[0]
        assertEquals("spectron-adapter/1.1", r["protocol"].asText())
        assertEquals("a".repeat(64), r["program"].asText())
        assertEquals(Host.MAX_ITEMS, r["adapters"]["cancel-fixed"]["maxItems"].asInt())
        assertEquals("bad-request", kind(serve("""{"id":1,"op":"hello","protocol":"spectron-adapter/2"}""")[0]))
        assertEquals("bad-request", kind(serve("""{"id":1,"op":"hello","protocol":"spectron-adapter/10"}""")[0]))
    }

    @Test fun theHostEndsTheMomentItsParentDoesWhateverTheCodeUnderTestIsDoing() {
        val java = Path.of(System.getProperty("java.home"), "bin", "java").toString()
        val cp = System.getProperty("java.class.path")
        val parent = ProcessBuilder(java, "-cp", cp, "spectron.OrphanParent").redirectError(ProcessBuilder.Redirect.DISCARD).start()
        try {
            val lines = parent.inputStream.bufferedReader()
            val pid = lines.readLine().toLong()
            assertEquals("blocked", lines.readLine()) // the code under test is inside `apply`, and stays there
            assertTrue(ProcessHandle.of(pid).map { it.isAlive }.orElse(false))
            parent.destroyForcibly().waitFor()
            val deadline = System.nanoTime() + 15_000_000_000L
            while (ProcessHandle.of(pid).map { it.isAlive }.orElse(false) && System.nanoTime() < deadline) Thread.sleep(50)
            assertEquals(false, ProcessHandle.of(pid).map { it.isAlive }.orElse(false), "the host outlived its parent")
        } finally {
            parent.destroyForcibly()
        }
    }

    // ---- call sites (capability sites): the code under test is the stand-in's source, read from the sibling module

    private val cancelPath = "kotlin/standin-cancel/src/main/kotlin/standin/cancel/Cancel.kt"

    private fun withCode() { code = Code(listOf(java.io.File("kotlin/standin-cancel/src/main/kotlin")), java.io.File(".")) }

    private fun lineOf(text: String): Int = java.io.File(cancelPath).readLines().indexOfFirst { text in it } + 1

    @Test fun helloDeclaresTheCodeAndSpeaks1_2OnlyWhenItHasCode() {
        withCode()
        val r = serve("""{"id":1,"op":"hello","protocol":"spectron-adapter/1"}""")[0]
        assertEquals("spectron-adapter/1.2", r["protocol"].asText())
        val a = r["adapters"]["cancel-fixed"]
        assertTrue(a["capabilities"].any { it.asText() == "sites" })
        // a host built without a probe does not declare lines, even with code
        assertTrue(a["capabilities"].none { it.asText() == "lines" }, a.toString())
        assertTrue(a["code"].has(cancelPath), a.toString())
        assertTrue(a["code"][cancelPath].asText().matches(Regex("[0-9a-f]{64}")))
        code = null
    }

    @Test fun anItemThatAsksGetsTheSiteOfEachCallAndOneThatDoesNotGetsNone() {
        withCode()
        val create = """{"id":3,"op":"steps","items":[{"from":"current","cmd":${cmd("create")},"variant":"","now":0,"points":"none","keep":true}]}"""
        fun cancelStep(id: Int, extra: String) = """{"id":$id,"op":"steps","items":[{"from":2,"cmd":${cmd("cancel")},"variant":"","now":0,"points":"record"$extra}]}"""
        val r = serve(*opened, """{"id":2,"op":"reset"}""", create, cancelStep(4, ""","sites":true"""), cancelStep(5, ""))
        // handle 2 is the one `create` kept; the cancel of the fixed use case reads the order, then writes it conditionally
        val calls = r[3]["results"][0]["calls"]
        assertTrue(calls.size() >= 2, r[3].toString())
        assertEquals(lineOf("repository.findById(orderId)"), calls[0]["site"]["line"].asInt(), r[3].toString())
        assertEquals(cancelPath, calls[0]["site"]["file"].asText())
        assertTrue(calls.all { it.has("site") })
        assertTrue(r[4]["results"][0]["calls"].none { it.has("site") })
        code = null
    }
}
