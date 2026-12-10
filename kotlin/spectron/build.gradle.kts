// The replay (check 2): adapter interface, scheduler, linearization, CLI.
// Run from kotlin/: ./gradlew :spectron:run --args="replay ..." 
plugins {
    kotlin("jvm")
    `java-library`
    application
}
kotlin { jvmToolchain(21) }
application {
    mainClass.set("spectron.CliKt")
    applicationDefaultJvmArgs = listOf("-Xmx2g")
}
tasks.named<JavaExec>("run") { workingDir = file("../..") }
tasks.test {
    useJUnitPlatform()
    workingDir = file("../..")
    maxHeapSize = "2g"
    testLogging { events("passed", "failed"); showStandardStreams = false }
}
dependencies {
    api(project(":kernel"))
    implementation(project(":standin-signup"))
    implementation(project(":standin-cancel"))
    testImplementation(kotlin("test"))
}

// The run classpath, one absolute path per line, so run.sh can call `java -cp` per row without a Gradle start each.
tasks.register("printClasspath") {
    val cp = sourceSets.main.get().runtimeClasspath
    dependsOn(cp)
    doLast { println("CLASSPATH=" + cp.files.joinToString(":")) }
}
