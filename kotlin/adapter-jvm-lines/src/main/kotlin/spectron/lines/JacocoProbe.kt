package spectron.lines

import org.jacoco.core.analysis.Analyzer
import org.jacoco.core.analysis.CoverageBuilder
import org.jacoco.core.data.ExecutionDataReader
import org.jacoco.core.data.ExecutionDataStore
import spectron.Code
import spectron.LineProbe
import java.io.ByteArrayInputStream
import java.io.File
import java.lang.reflect.InvocationTargetException
import java.net.URL
import java.util.BitSet
import java.util.TreeMap
import java.util.jar.JarInputStream

/**
 * The probe of the capability `lines`: JaCoCo's agent records which lines of the code under test ran, and the host asks it for each part of a command.
 *
 * The agent is reached by reflection, so it is not a compile dependency of the host. With no agent, or with an agent whose `includes=` does not name the code's packages,
 * [connect] says so on stderr and returns null, and the host declares no `lines`.
 *
 * Only lines the host knows of count: a line of a file of the declared code, from 1 to the file's length. Everything else the agent saw (the host's own reading of the
 * code, the adapters, the libraries) is left out.
 */
class JacocoProbe private constructor(private val code: Code, private val executionData: (Boolean) -> ByteArray) : LineProbe {
    companion object {
        /** The method the agent adds to every class it instruments. */
        private const val INIT = "\$jacocoInit"

        /** The probe of the declared [code], or null when the host cannot tell its lines. */
        fun connect(code: Code): JacocoProbe? {
            val data = agent()
            if (data == null) {
                System.err.println("spectron host: no JaCoCo agent (-javaagent:...jacocoagent.jar): lines are not declared")
                return null
            }
            for (pkg in code.packages) {
                val why = notInstrumented(pkg)
                if (why != null) {
                    System.err.println("spectron host: $why: lines are not declared")
                    return null
                }
            }
            if (!warm(code)) return null
            return JacocoProbe(code, data).also { it.begin() }
        }

        /**
         * Initialises the classes of the code's packages that build themselves when they are first used, and drops what that ran. A Kotlin `object`, its companion holder and an enum build themselves
         * in their first use, in a constructor `<clinit>` calls, so without this the first part to touch them would report the lines of their declarations and the next would not: the lines of a part
         * would depend on what ran before it. A class that is none of those is left alone: its first use is the code's own, and a `<clinit>` that fails is a failure of the code under test, not of the host.
         *
         * False, with the class and the error on stderr, when one of them cannot be initialised: the class is then left erroneous for the whole process (its next use is a `NoClassDefFoundError`), so the
         * host cannot say the code's lines honestly and declares none.
         */
        private fun warm(code: Code): Boolean {
            val loader = JacocoProbe::class.java.classLoader
            for (pkg in code.packages) {
                for (vm in classFiles(loader, pkg)) {
                    val name = vm.replace('/', '.')
                    val c = runCatching { Class.forName(name, false, loader) }.getOrNull() ?: continue
                    if (!buildsItself(c)) continue
                    val e = runCatching { Class.forName(name, true, loader) }.exceptionOrNull() ?: continue
                    System.err.println("spectron host: $name did not initialise (${e.message ?: e.javaClass.name}): lines are not declared")
                    return false
                }
            }
            return true
        }

        /** Whether [c] builds itself when it is first used: a Kotlin `object` (its static `INSTANCE`), a companion holder (its static `Companion`) or an enum. */
        private fun buildsItself(c: Class<*>): Boolean = c.isEnum || c.declaredFields.any { it.name == "INSTANCE" || it.name == "Companion" }

        /** The agent's `getExecutionData(reset)`, reached by reflection; null when there is no agent. */
        private fun agent(): ((Boolean) -> ByteArray)? = try {
            val rt = Class.forName("org.jacoco.agent.rt.RT")
            val instance = rt.getMethod("getAgent").invoke(null)
            val get = Class.forName("org.jacoco.agent.rt.IAgent").getMethod("getExecutionData", Boolean::class.javaPrimitiveType)
            val data: (Boolean) -> ByteArray = { reset -> get.invoke(instance, reset) as ByteArray }
            data
        } catch (e: ClassNotFoundException) {
            null
        } catch (e: IllegalStateException) {
            null
        } catch (e: InvocationTargetException) {
            if (e.targetException is IllegalStateException) null else throw e
        }

        /** Why the host cannot tell the lines of the code's [pkg], or null when the agent instruments at least one of its classes: the check is only passed by a class that is there and instrumented. */
        private fun notInstrumented(pkg: String): String? {
            val loader = JacocoProbe::class.java.classLoader
            var seen = false
            for (vm in classFiles(loader, pkg)) {
                val c = runCatching { Class.forName(vm.replace('/', '.'), false, loader) }.getOrNull() ?: continue
                if (c.isInterface) continue // an interface holds its probes in a field, not in a method
                seen = true
                if (c.declaredMethods.any { it.name == INIT }) return null
            }
            return if (seen) "the JaCoCo agent does not instrument $pkg (its includes= must name the code's packages)"
            else "no class of $pkg is on the host's classpath, so its lines cannot be checked"
        }

        /** The classes of [pkg] the class loader can see, by VM name (without `.class`), sorted; empty when it sees none. Every place the loader has that package is walked, so a class in a jar is seen beside one in a directory. */
        private fun classFiles(loader: ClassLoader, pkg: String): List<String> {
            val prefix = if (pkg.isEmpty()) "" else "$pkg/"
            return loader.getResources(pkg).toList().flatMap { classesAt(it, prefix) }.distinct().sorted()
        }

        /** The classes of [prefix] the one place [url] of the class loader holds: a directory, or a jar. */
        private fun classesAt(url: URL, prefix: String): List<String> = when (url.protocol) {
            "file" -> {
                val dir = runCatching { File(url.toURI()) }.getOrNull() ?: return emptyList()
                dir.listFiles()?.filter { it.isFile && it.extension == "class" }?.map { prefix + it.nameWithoutExtension }.orEmpty()
            }

            "jar" -> {
                val path = url.toString().substringBefore("!/").removePrefix("jar:")
                runCatching {
                    java.util.jar.JarFile(java.io.File(java.net.URI(path))).use { jf ->
                        jf.entries().asSequence()
                            .map { it.name }
                            .filter { it.startsWith(prefix) && !it.removePrefix(prefix).contains('/') && it.endsWith(".class") }
                            .map { it.removeSuffix(".class") }
                            .toList()
                    }
                }.getOrDefault(emptyList())
            }

            else -> emptyList()
        }
    }

    /** Which lines ran, by the path [Code.told] tells a file by: every part since the last [begin]. */
    private val acc = TreeMap<String, BitSet>()

    /** The class files the host loaded, by VM name: read once, for the class ids the agent recorded. */
    private val bytes = HashMap<String, ByteArray?>()

    @Synchronized
    override fun begin() {
        drain(false)
        acc.clear()
    }

    @Synchronized
    override fun end(): Map<String, List<IntArray>> {
        drain(true)
        val out = TreeMap<String, List<IntArray>>()
        for ((f, bits) in acc) out[f] = ranges(bits)
        acc.clear()
        return out
    }

    @Synchronized
    override fun <T> aside(block: () -> T): T {
        drain(true)
        try {
            return block()
        } finally {
            drain(false)
        }
    }

    /** Takes what the agent holds: with [keep] the lines it holds are added to [acc], without it they are dropped. Either way the agent starts empty again. */
    private fun drain(keep: Boolean) {
        val raw = executionData(true)
        if (!keep || raw == null) return
        val store = ExecutionDataStore()
        val reader = ExecutionDataReader(ByteArrayInputStream(raw))
        reader.setSessionInfoVisitor { }
        reader.setExecutionDataVisitor(store)
        while (reader.read()) { /* to the end of the stream */ }
        val builder = CoverageBuilder()
        val analyzer = Analyzer(store, builder)
        for (d in store.contents) {
            if (!d.hasHits()) continue
            val classBytes = bytesOf(d.name) ?: continue
            analyzer.analyzeClass(classBytes, d.name)
        }
        for (c in builder.classes) {
            val source = c.sourceFileName ?: continue // a class compiled without debug info names no file
            val told = code.told(c.packageName, source) ?: continue
            val last = code.lineCount(told)
            for (m in c.methods) {
                if (m.name == "<clinit>" || m.firstLine < 0) continue
                val bits = acc.getOrPut(told) { BitSet() }
                for (n in m.firstLine..m.lastLine) if (n in 1..last && m.getLine(n).instructionCounter.coveredCount > 0) bits.set(n)
            }
        }
    }

    /** The class file the host loaded [vm] from: the original bytes, so their class id is the one the agent recorded. */
    private fun bytesOf(vm: String): ByteArray? = bytes.getOrPut(vm) {
        runCatching { JacocoProbe::class.java.classLoader.getResourceAsStream("$vm.class")?.readBytes() }.getOrNull()
    }

    /** The set bits as inclusive `[from, to]` ranges, sorted and merged. */
    private fun ranges(bits: BitSet): List<IntArray> {
        val out = ArrayList<IntArray>()
        var from = -1
        var to = -1
        var n = bits.nextSetBit(0)
        while (n >= 0) {
            if (from < 0) from = n else if (n != to + 1) { out += intArrayOf(from, to); from = n }
            to = n
            n = bits.nextSetBit(n + 1)
        }
        if (from >= 0) out += intArrayOf(from, to)
        return out
    }
}