package spectron

import java.io.File
import java.security.MessageDigest

/** A place in the code under test: a file of the declared code (relative to the host's working directory), a line, and the method the line is in. */
data class Site(val file: String, val line: Int, val function: String)

/**
 * The files of the code under test, and where an outside call was made from them. `roots` are source roots (`<root>/<package path>/<File>.kt`); every `.kt` file under one is part of the
 * code. Paths are told relative to `base` (the host's working directory) with `/`; a root outside it is not declared.
 */
class Code(roots: List<File>, base: File = File(".")) {
    /** The files, by the path the tool is told, with their SHA-256. */
    val files: Map<String, String>

    /** The package paths of the code: the directory each file of [byClass] is in, relative to its source root ("" for a file straight in a root). */
    val packages: Set<String>
    private val byClass = HashMap<String, String>()
    private val lineCounts = HashMap<String, Int>()

    init {
        val out = java.util.TreeMap<String, String>()
        val basePath = base.canonicalFile.toPath()
        for (root in roots) {
            val r = root.canonicalFile
            if (!r.isDirectory || !r.toPath().startsWith(basePath)) continue
            r.walkTopDown().filter { it.isFile && it.extension == "kt" }.sortedBy { it.path }.forEach { f ->
                val told = basePath.relativize(f.toPath()).joinToString("/")
                val bytes = f.readBytes()
                out[told] = sha256(bytes)
                lineCounts[told] = bytes.toString(Charsets.UTF_8).lineSequence().count()
                byClass[r.toPath().relativize(f.toPath()).joinToString("/")] = told
            }
        }
        files = out
        packages = byClass.keys.mapTo(LinkedHashSet()) { if (it.lastIndexOf('/') >= 0) it.substring(0, it.lastIndexOf('/')) else "" }
    }

    /** The path [files] tells a file by, from its package path and its file name (`standin/cancel`, `Cancel.kt`), or null when there is no such file. */
    fun told(packagePath: String, sourceFile: String): String? = byClass[if (packagePath.isEmpty()) sourceFile else "$packagePath/$sourceFile"]

    /** The number of lines the file [told] names has, 0 when the host does not know that file. */
    fun lineCount(told: String): Int = lineCounts[told] ?: 0

    /** The innermost frame of the calling thread that is in a file of the code: where the outside call being made now was made from. */
    fun here(): Site? = StackWalker.getInstance().walk { s ->
        s.filter { it.fileName != null && key(it) in byClass }.findFirst().map { Site(byClass.getValue(key(it)), it.lineNumber, it.methodName) }.orElse(null)
    }

    private fun key(f: StackWalker.StackFrame): String = f.className.substringBeforeLast('.', "").replace('.', '/') + "/" + f.fileName

    private fun sha256(b: ByteArray): String = MessageDigest.getInstance("SHA-256").digest(b).joinToString("") { "%02x".format(it) }
}
