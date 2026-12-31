import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.compose.compiler)
    alias(libs.plugins.serialization)
    alias(libs.plugins.kover)
}

val keystorePropertiesFile = rootProject.file("keystore.properties")
val keystoreProperties =
    Properties().apply {
        if (keystorePropertiesFile.exists()) {
            keystorePropertiesFile.inputStream().use { load(it) }
        }
    }

val versionFile = rootProject.file("../VERSION")
val appVersionName = if (versionFile.exists()) versionFile.readText().trim() else "0.1.0"

android {
    namespace = "io.clawdroid"
    compileSdk = libs.versions.android.compileSdk.get().toInt()

    defaultConfig {
        applicationId = "io.clawdroid"
        minSdk = libs.versions.android.minSdk.get().toInt()
        targetSdk = libs.versions.android.targetSdk.get().toInt()
        versionCode = 5
        versionName = appVersionName

        // Prefer -PtargetAbi=arm64-v8a over -Pandroid.injected.build.abi, because
        // AGP treats android.injected.build.abi as an IDE Run build and injects
        // android:testOnly="true" (which blocks normal APK sideloading).
        val targetAbi = (project.findProperty("targetAbi") as? String)
            ?.takeIf { it.isNotBlank() }
        if (targetAbi != null && !project.hasProperty("enableAbiSplit")) {
            ndk {
                abiFilters += targetAbi.split(",").map { it.trim() }.filter { it.isNotEmpty() }
            }
        }
    }

    val hasReleaseKeystore = keystorePropertiesFile.exists() &&
        !keystoreProperties.getProperty("storeFile", "").isEmpty()

    signingConfigs {
        if (hasReleaseKeystore) {
            create("release") {
                storeFile = rootProject.file(keystoreProperties.getProperty("storeFile"))
                storePassword = keystoreProperties.getProperty("storePassword", "")
                keyAlias = keystoreProperties.getProperty("keyAlias", "")
                keyPassword = keystoreProperties.getProperty("keyPassword", "")
                enableV1Signing = true
                enableV2Signing = true
                enableV3Signing = true
            }
        }
        getByName("debug") {
            enableV1Signing = true
            enableV2Signing = true
            enableV3Signing = true
        }
    }

    buildTypes {
        debug {
            signingConfig = if (hasReleaseKeystore) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
        }
        release {
            isMinifyEnabled = true
            isDebuggable = false
            signingConfig = if (hasReleaseKeystore) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    flavorDimensions += "variant"
    productFlavors {
        create("termux") { dimension = "variant" }
        create("embedded") { dimension = "variant" }
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        jniLibs.useLegacyPackaging = true
    }

    splits {
        abi {
            val singleArm64 = project.hasProperty("arm64Only")
            isEnable = project.hasProperty("enableAbiSplit") || singleArm64
            reset()
            if (singleArm64) {
                include("arm64-v8a")
                isUniversalApk = false
            } else {
                include("arm64-v8a", "armeabi-v7a", "x86_64")
                isUniversalApk = true
            }
        }
    }

    sourceSets {
        getByName("termux") { java.srcDirs("src/termux/java") }
        getByName("embedded") { java.srcDirs("src/embedded/java") }
    }

    lint {
        abortOnError = true
        checkDependencies = true
        lintConfig = file("lint.xml")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

dependencies {
    implementation(project(":feature:chat"))
    implementation(project(":core:domain"))
    implementation(project(":core:data"))
    implementation(project(":core:ui"))
    implementation(project(":backend:api"))
    implementation(project(":backend:config"))

    "termuxImplementation"(project(":backend:loader-noop"))
    "embeddedImplementation"(project(":backend:loader"))

    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.material3)
    implementation(libs.activity.compose)
    implementation(libs.core.ktx)
    implementation(libs.lifecycle.runtime.compose)
    implementation(libs.lifecycle.service)
    implementation(libs.navigation.compose)

    implementation(libs.koin.android)
    implementation(libs.koin.compose)

    implementation(libs.ktor.client.okhttp)
    implementation(libs.ktor.client.websockets)

    implementation(libs.room.runtime)
    implementation(libs.room.ktx)

    implementation(libs.coroutines.android)

    implementation(libs.datastore.preferences)

    implementation(libs.serialization.json)

    implementation(libs.icons.lucide)

    testImplementation(libs.junit5.api)
    testRuntimeOnly(libs.junit5.engine)
    testImplementation(libs.mockk)
    testImplementation(libs.coroutines.test)
    testImplementation(libs.turbine)

    debugImplementation(libs.compose.ui.tooling)
}
