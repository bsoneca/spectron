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
