package spectron

/** Which lines of the code under test ran (capability `lines`): the host cuts a command into parts and asks for each part's lines. */
interface LineProbe {
    /** Starts a part: what ran before is dropped. */
    fun begin()

    /** Ends a part: {path as `code` tells it: inclusive ranges, sorted, merged}, files sorted. The next part starts empty. */
    fun end(): Map<String, List<IntArray>>

    /** Runs the host's own reading of the code's state; its lines do not count in the part. */
    fun <T> aside(block: () -> T): T
}