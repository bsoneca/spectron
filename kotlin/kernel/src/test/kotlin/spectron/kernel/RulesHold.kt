package spectron.kernel

import java.nio.file.Path

// A kernel that starts its rules sidecar, says its pid and waits: RulesTest kills it and checks the sidecar goes with it.
fun main() {
    val p = Program.load(Path.of("flows/cancel-rules/cancel-rules.json"))
    val rule = p.machine("order").guards.getValue("isPermanent").spec as Spec.RuleS
    check(p.answers.verdict(rule, "cancel", mapOf("id" to 1L), mapOf("permanent" to true), 0))
    println("sidecar ${(p.answers as SidecarRules).sidecarPid}")
    System.out.flush()
    Thread.sleep(600_000)
}
