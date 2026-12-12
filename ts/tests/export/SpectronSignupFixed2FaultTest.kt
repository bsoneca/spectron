// A failing test exported by spectron (spectron replay --test) from a fault injection difference:
//   signup-fixed2 against signup, rules v2 (flows/signup/v2.json), fault injection; program sha256 e9032df5cdde5844f712d4916df4f386d52f2a5b02da59afb210c6d76781a6d9
//   found: outbox contact_check/1 send_code: specification 1, code 2
// It fails while the code differs from the specification on this path, and passes once it does not.
// It drives the code through its adapter (signup-fixed2), as the replay did, and makes one of its outside calls fail where the replay made it fail.
// Run, from the kotlin folder, with this file's folder as <dir>:  ./gradlew -Pspectron.exported=<dir> :adapter-jvm:exportedAsFound
// -Pspectron.exported.builds=signup-fixed2=<another build> :adapter-jvm:exportedFixed runs it on another build of the code: the bare adapter name, whole (the build drops the mutant).

package spectron.exported

import kotlin.test.Test
import spectron.Exported
import spectron.kernel.Cmd

class SpectronSignupFixed2FaultTest {
    @Test fun fault() {
        val t = Exported(spectron.adapterByName(Exported.build("signup-fixed2", null)), exclude = emptyMap())
        // 1. create signup/1 {contact=7, trusted=false}
        t.step(Cmd.Create("signup", 1, mapOf("contact" to 7L, "trusted" to false), null), 0, "", "applied")
        // send signup/1 check_contact: its VerificationPort.dispatchCode call loses its answer after it took effect.
        t.fault(Cmd.Send("signup", 1, "check_contact", mapOf()), 0, "", "lose", "VerificationPort.dispatchCode", 1, "retryable",
               "applied", """{"rows":{"contact_check/1":{"state":"code_sent","fields":{"contact":7,"created_at":0,"request":1,"trusted":false}},"signup/1":{"state":"checking","fields":{"contact":7,"id":1,"trusted":false}}},"outbox":[{"ref":"contact_check/1","effect":"send_code","payload":{"contact":7,"request":1}}]}""", """{"rows":{"signup/1":{"state":"opened","fields":{"contact":7,"id":1,"trusted":false}}},"outbox":[]}""")
    }
}
