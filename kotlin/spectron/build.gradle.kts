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
    // the suite's rows run on the binary: SPECTRON names it, else it is dist/spectron, else the tests do not start (no row falls back quietly to the other path)
    doFirst {
        val named = System.getenv("SPECTRON")
        val built = file("../../dist/spectron")
        if (named.isNullOrBlank()) {
            if (!built.isFile) throw GradleException("the tests run the suite's rows on the spectron binary, and there is none: build it (./run.sh builds dist/spectron) or set SPECTRON to its path")
            environment("SPECTRON", built.absolutePath)
        }
    }
}
dependencies {
    api(project(":kernel"))
    api(project(":adapter-jvm"))
    testImplementation(kotlin("test"))
}

// The run classpath, one absolute path per line, so run.sh can call `java -cp` per row without a Gradle start each.
tasks.register("printClasspath") {
    val cp = sourceSets.main.get().runtimeClasspath
    dependsOn(cp)
    doLast { println("CLASSPATH=" + cp.files.joinToString(":")) }
}
