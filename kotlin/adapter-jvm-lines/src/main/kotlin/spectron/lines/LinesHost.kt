package spectron.lines

import spectron.hostMain

/** The host with the capability `lines`: the same host, with JaCoCo's agent recording which lines of the code under test ran. */
fun main() = hostMain { code -> JacocoProbe.connect(code) }