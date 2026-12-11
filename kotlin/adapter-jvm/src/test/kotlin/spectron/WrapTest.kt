package spectron

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull

interface Calc {
    fun add(a: Int, b: Int): Int
    fun boom(): Int
    fun note(text: String)
}

class WrapTest {
    private val real = object : Calc {
        val notes = mutableListOf<String>()
        override fun add(a: Int, b: Int) = a + b
        override fun boom(): Int = throw IllegalStateException("real failure")
        override fun note(text: String) { notes += text }
    }

    @Test fun everyCallReportsItsPointBeforeTheCallAndReturnsTheRealResult() {
        val seen = mutableListOf<String>()
        val port = Wrap.port(Calc::class.java, real, Points { seen += it; assertEquals(emptyList<String>(), real.notes) })
        assertEquals(5, port.add(2, 3))
        port.note("x")
        assertEquals(listOf("Calc.add", "Calc.note"), seen)
        assertEquals(listOf("x"), real.notes)
    }

    @Test fun theUseCaseSeesTheRealExceptionNotAReflectionWrapper() {
        val port = Wrap.port(Calc::class.java, real, Points.NONE)
        assertEquals("real failure", assertFailsWith<IllegalStateException> { port.boom() }.message)
    }

    @Test fun theDoneHookSeesResultsAndFailures() {
        val seen = mutableListOf<Triple<String, Any?, String?>>()
        val port = Wrap.port(Calc::class.java, real, Points.NONE, Done { label, result, failure -> seen += Triple(label, result, failure?.message) })
        port.add(1, 1)
        assertFailsWith<IllegalStateException> { port.boom() }
        assertEquals(listOf<Triple<String, Any?, String?>>(Triple("Calc.add", 2, null), Triple("Calc.boom", null, "real failure")), seen)
    }

    @Test fun objectMethodsAreNotPoints() {
        val seen = mutableListOf<String>()
        val port = Wrap.port(Calc::class.java, real, Points { seen += it })
        port.hashCode(); port.toString(); port.equals(port)
        assertEquals(emptyList<String>(), seen)
        assertNull(seen.firstOrNull())
    }
}
