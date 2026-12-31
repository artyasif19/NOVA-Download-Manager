import java.io.File

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.nova.downloadmanager"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.nova.downloadmanager"
        minSdk = 24
        targetSdk = 35
        versionCode = 20603
        versionName = "2.6.3"
    }

    signingConfigs {
        create("release") {
            val ksPath = System.getenv("NOVA_KEYSTORE_PATH")
            if (!ksPath.isNullOrBlank() && File(ksPath).exists()) {
                storeFile = File(ksPath)
                storePassword = System.getenv("NOVA_KEYSTORE_PASS") ?: "nova261"
                keyAlias = System.getenv("NOVA_KEY_ALIAS") ?: "nova"
                keyPassword = System.getenv("NOVA_KEYSTORE_PASS") ?: "nova261"
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            val ksPath = System.getenv("NOVA_KEYSTORE_PATH")
            signingConfig = if (!ksPath.isNullOrBlank() && File(ksPath).exists()) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
        }
        debug {
            applicationIdSuffix = ".debug"
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.core:core-ktx:1.15.0")
}
