# BRASA — regras de ofuscação

# Capacitor / WebView
-keep class com.getcapacitor.** { *; }
-keep @com.getcapacitor.annotation.CapacitorPlugin class * { *; }
-keepclassmembers class * {
    @com.getcapacitor.PluginMethod public *;
}
-keep class com.nyx.nova.** { *; }

# plugins cordova (se algum entrar)
-keep class org.apache.cordova.** { *; }

-dontwarn com.getcapacitor.**
