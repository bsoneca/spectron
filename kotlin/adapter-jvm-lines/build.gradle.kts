// The JVM adapter host with the capability `lines` (opt-in): the same host, with JaCoCo's agent recording which lines of the code under test ran.
// Run: java -javaagent:<build/libs/jacocoagent.jar>=includes=<code packages>,output=none -Dspectron.code=<roots> -jar build/libs/spectron-host-lines.jar
plugins {
    kotlin("jvm")
}
kotlin { jvmToolchain(21) }

val jacocoVersion = "0.8.12"

/** The agent itself: kept out of the host's class path, copied into build/libs to be run and tested with. */
val agent by configurations.creating

dependencies {
    implementation(project(":adapter-jvm"))
    implementation("org.jacoco:org.jacoco.core:$jacocoVersion")
    agent("org.jacoco:org.jacoco.agent:$jacocoVersion:runtime")
    testImplementation(kotlin("test"))
}

val copyAgent = tasks.register<Copy>("copyAgent") {
    from(agent)
    into(layout.buildDirectory.dir("libs"))
    rename { "jacocoagent.jar" }
}

tasks.test {
    dependsOn(copyAgent)
    useJUnitPlatform()
    workingDir = file("../..")
    maxHeapSize = "1g"
    jvmArgs(
        "-javaagent:${layout.buildDirectory.file("libs/jacocoagent.jar").get().asFile}=includes=standin.*,output=none",
        "-Dspectron.code=kotlin/standin-cancel/src/main/kotlin:kotlin/standin-signup/src/main/kotlin",
    )
}

// One jar with every class the host needs, started as `java -jar`.
tasks.register<Jar>("linesHostJar") {
    archiveFileName.set("spectron-host-lines.jar")
    destinationDirectory.set(layout.buildDirectory.dir("libs"))
    manifest { attributes["Main-Class"] = "spectron.lines.LinesHostKt" }
    duplicatesStrategy = DuplicatesStrategy.EXCLUDE
    val cp = sourceSets.main.get().runtimeClasspath
    dependsOn(cp)
    from(cp.map { if (it.isFile) zipTree(it) else it })
    exclude("META-INF/*.SF", "META-INF/*.DSA", "META-INF/*.RSA", "META-INF/MANIFEST.MF.bak")
}