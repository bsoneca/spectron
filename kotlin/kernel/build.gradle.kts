// The specification kernel: reads the program JSON, runs commits, explores worlds (check 1), checks traces (check 3).
// Run from kotlin/: ./gradlew :kernel:run --args="spec flows/cancel/cancel.json" 
plugins {
    kotlin("jvm")
    `java-library`
    application
}
kotlin { jvmToolchain(21) }
application {
    mainClass.set("spectron.kernel.MainKt")
    applicationDefaultJvmArgs = listOf("-Xmx2g")
}
tasks.named<JavaExec>("run") { workingDir = file("../..") }
tasks.test {
    useJUnitPlatform()
    workingDir = file("../..")
    maxHeapSize = "3g"
    testLogging { events("passed", "failed"); showStandardStreams = false }
}
dependencies {
    api("com.fasterxml.jackson.core:jackson-databind:2.18.2")
    testImplementation(kotlin("test"))
}
