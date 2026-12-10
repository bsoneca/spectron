// Stand-in use cases written for this repository. Plain Kotlin: no dependency on the tool.
plugins {
    kotlin("jvm")
    `java-library`
}
kotlin { jvmToolchain(21) }
tasks.test { useJUnitPlatform() }
dependencies {
    testImplementation(kotlin("test"))
}
