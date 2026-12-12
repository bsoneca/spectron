// A failing test exported by spectron (spectron replay --test) from an interleaved difference:
//   cancel-v1 against cancel, rules v1 (flows/cancel/cancel.json), interleaved; program sha256 a9a1b286de0cd15e130707d130783a65dc4ac75fe15b168aa6794a1a59df5eaf
//   found: order/1.state: specification canceled, code canceling
// It fails while the code differs from the specification on this path, and passes once it does not.
// It drives the code through its adapter (cancel-v1), as the replay did, and holds A before its outside call with the adapter library's own pause.
// Run, from the kotlin folder, with this file's folder as <dir>:  ./gradlew -Pspectron.exported=<dir> :adapter-jvm:exportedAsFound
// -Pspectron.exported.builds=cancel-v1=<another build> :adapter-jvm:exportedFixed runs it on another build of the code: the bare adapter name, whole (the build drops the mutant).

package spectron.exported

import kotlin.test.Test
import spectron.Exported
import spectron.kernel.Cmd

class SpectronCancelV1InterTest {
    @Test fun inter() {
        val t = Exported(spectron.adapterByName(Exported.build("cancel-v1", null)), exclude = emptyMap())
        // 1. create order/1 {} in pending
        t.step(Cmd.Create("order", 1, mapOf(), "pending"), 0, "", "applied")
        // A: send order/1 cancel {permanent=false}
        // B: send order/1 cancel {permanent=true}
        // A is held before its outside call 2 (OrderRepository.update when exported), B runs, then A resumes.
        t.pair(Exported.Side(Cmd.Send("order", 1, "cancel", mapOf("permanent" to false)), "", false),
               Exported.Side(Cmd.Send("order", 1, "cancel", mapOf("permanent" to true)), "", false),
               0, 2, false, 2000,
               listOf(Exported.Outcome("A;B", "applied", "applied", """{"rows":{"order/1":{"state":"canceled","fields":{"id":1}}},"outbox":[]}"""), Exported.Outcome("B;A", "refused", "applied", """{"rows":{"order/1":{"state":"canceled","fields":{"id":1}}},"outbox":[]}""")))
    }
}
