// A failing test exported by spectron (spectron replay --test) from a sequential difference:
//   signup-v1 against signup, rules v2 (flows/signup/v2.json), sequential; program sha256 e9032df5cdde5844f712d4916df4f386d52f2a5b02da59afb210c6d76781a6d9
//   found: contact_check/1.state: specification code_sent, code completed (and 2 more)
// It fails while the code differs from the specification on this path, and passes once it does not.
// It drives the code through its adapter (signup-v1), as the replay did.
// Run, from the kotlin folder, with this file's folder as <dir>:  ./gradlew -Pspectron.exported=<dir> :adapter-jvm:exportedAsFound
// -Pspectron.exported.builds=signup-v1=<another build> :adapter-jvm:exportedFixed runs it on another build of the code: the bare adapter name, whole (the build drops the mutant).

package spectron.exported

import kotlin.test.Test
import spectron.Exported
import spectron.kernel.Cmd

class SpectronSignupV1SeqTest {
    @Test fun seq() {
        val t = Exported(spectron.adapterByName(Exported.build("signup-v1", null)), exclude = emptyMap())
        // 1. create signup/1 {contact=7, trusted=true}
        t.step(Cmd.Create("signup", 1, mapOf("contact" to 7L, "trusted" to true), null), 0, "", "applied")
        // 2. send signup/1 check_contact
        t.step(Cmd.Send("signup", 1, "check_contact", mapOf()), 0, "", "applied")
        t.world("""{"rows":{"contact_check/1":{"state":"code_sent","fields":{"contact":7,"created_at":0,"request":1,"trusted":true}},"signup/1":{"state":"checking","fields":{"contact":7,"id":1,"trusted":true}}},"outbox":[{"ref":"contact_check/1","effect":"send_code","payload":{"contact":7,"request":1}}]}""")
    }
}
