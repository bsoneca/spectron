// The adapter library (the code under test behind the adapter interface, its wrappers and the stand-in adapters) and the host process that
// serves it over the spectron-adapter/1 protocol: `java -jar adapter-jvm/build/libs/spectron-host.jar`.
plugins {
    kotlin("jvm")
    `java-library`
}
kotlin { jvmToolchain(21) }
tasks.test {
    useJUnitPlatform()
    workingDir = file("../..")
    maxHeapSize = "1g"
    testLogging { events("passed", "failed"); showStandardStreams = false }
}
dependencies {
    api(project(":kernel"))
    api(project(":standin-signup"))
    api(project(":standin-cancel"))
    testImplementation(kotlin("test"))
}

// The failing tests exported by `spectron replay --test` (run.sh): compiled from the folder -Pspectron.exported names and run twice, as found (exportedAsFound) and on
// the builds -Pspectron.exported.builds substitutes (exportedFixed); JUnit XML under build/exported/<run>; a failing test does not fail the build.
providers.gradleProperty("spectron.exported").orNull?.let { dir ->
    val exported = sourceSets.create("exported") {
        compileClasspath += sourceSets.main.get().output + configurations.testCompileClasspath.get()
        runtimeClasspath += output + compileClasspath + configurations.testRuntimeClasspath.get()
    }
    kotlin.sourceSets.getByName("exported").kotlin.srcDir(dir)
    mapOf("exportedAsFound" to "", "exportedFixed" to (providers.gradleProperty("spectron.exported.builds").orNull ?: "")).forEach { (name, builds) ->
        tasks.register<Test>(name) {
            testClassesDirs = exported.output.classesDirs; classpath = exported.runtimeClasspath; useJUnitPlatform(); workingDir = file("../..")
            systemProperty("spectron.test.adapters", builds); ignoreFailures = true; outputs.upToDateWhen { false }
            reports.junitXml.outputLocation.set(layout.buildDirectory.dir("exported/$name"))
        }
    }
}

// One jar with every class the host needs, started as `java -jar`.
tasks.register<Jar>("hostJar") {
    archiveFileName.set("spectron-host.jar")
    destinationDirectory.set(layout.buildDirectory.dir("libs"))
    manifest { attributes["Main-Class"] = "spectron.HostKt" }
    duplicatesStrategy = DuplicatesStrategy.EXCLUDE
    val cp = sourceSets.main.get().runtimeClasspath
    dependsOn(cp)
    from(cp.map { if (it.isFile) zipTree(it) else it })
    exclude("META-INF/*.SF", "META-INF/*.DSA", "META-INF/*.RSA", "META-INF/MANIFEST.MF.bak")
}
