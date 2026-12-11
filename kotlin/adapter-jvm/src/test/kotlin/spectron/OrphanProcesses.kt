package spectron

import spectron.kernel.Cmd
import spectron.kernel.World
import java.io.InputStream

/** A process that starts the host of the orphan test and waits: the test kills this one, and the host must end with it. Prints the host's pid. */
object OrphanParent {
    @JvmStatic fun main(args: Array<String>) {
        val java = ProcessHandle.current().info().command().get()
        val child = ProcessBuilder(java, "-cp", System.getProperty("java.class.path"), "spectron.OrphanHost").redirectOutput(ProcessBuilder.Redirect.INHERIT).redirectError(ProcessBuilder.Redirect.DISCARD).start()
        println(child.pid())
        System.out.flush()
        child.waitFor()
    }
}

/** A host whose code under test never returns from `apply`, and whose input never ends. */
object OrphanHost {
    private class Hanging : Adapter {
        override val name = "hanging"
        override fun reset() {}
        override fun snapshot(): Any = ""
        override fun restore(s: Any) {}
        override fun apply(cmd: Cmd, now: Int, variant: String, points: Points): Reply {
            println("blocked"); System.out.flush()
            Thread.sleep(Long.MAX_VALUE)
            return Reply.Applied
        }
        override fun observe(): World = World(0, emptyMap())
        override fun fingerprint() = ""
    }

    /** Three requests, and then no more bytes and no end of input. */
    private class Requests : InputStream() {
        private val head = ("""{"id":1,"op":"open","adapter":"hanging"}""" + "\n" +
            """{"id":2,"op":"reset"}""" + "\n" +
            """{"id":3,"op":"steps","items":[{"from":"current","cmd":{"advance":1},"variant":"","now":0,"points":"none"}]}""" + "\n").toByteArray()
        private var at = 0
        override fun read(): Int {
            if (at < head.size) return head[at++].toInt()
            Thread.sleep(Long.MAX_VALUE)
            return -1
        }

        // what is there is given at once: the default read of a buffer waits for the buffer to fill
        override fun read(b: ByteArray, off: Int, len: Int): Int {
            if (at >= head.size) return read()
            val n = minOf(len, head.size - at)
            System.arraycopy(head, at, b, off, n)
            at += n
            return n
        }
    }

    @JvmStatic fun main(args: Array<String>) {
        Host.exitWithParent()
        Host(mapOf("hanging" to emptyList()), { _, _ -> Hanging() }, Requests(), java.io.ByteArrayOutputStream()).serve()
    }
}
