plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "id.playz.tv.screentime"
    compileSdk = 34

    defaultConfig {
        applicationId = "id.playz.tv.screentime"
        minSdk = 23
        targetSdk = 34
        versionCode = 1
        versionName = "1.0.0"

        buildConfigField("String", "SERVER_BASE_URL", "\"https://tv.playz.id\"")
        buildConfigField("String", "WS_BASE_URL", "\"wss://tv.playz.id\"")
    }

    flavorDimensions += "enforcement"
    productFlavors {
        create("playstore") {
            dimension = "enforcement"
            buildConfigField("boolean", "ENABLE_ACCESSIBILITY_SERVICE", "false")
        }
        create("full") {
            dimension = "enforcement"
            applicationIdSuffix = ".full"
            buildConfigField("boolean", "ENABLE_ACCESSIBILITY_SERVICE", "true")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    buildFeatures {
        buildConfig = true
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.security:security-crypto:1.1.0-alpha06")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("com.google.zxing:core:3.5.3")
}
