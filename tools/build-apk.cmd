@echo off
REM NOVA — build do APK Android (debug, assinado com a chave de debug)
REM requer: JDK 17 + Android SDK (instalados em C:\Users\Thales\tools)

setlocal
set "ROOT=%~dp0.."
set "JAVA_HOME=C:\Users\Thales\tools\jdk17\jdk-17.0.21.1+2"
set "ANDROID_HOME=C:\Users\Thales\tools\android-sdk"
set "ANDROID_SDK_ROOT=%ANDROID_HOME%"
set "PATH=%JAVA_HOME%\bin;%PATH%"

cd /d "%ROOT%"

echo [1/4] sincronizando web -> www
node tools\sync-www.mjs || goto :error

echo [2/4] copiando www -> android
call npx cap copy android || goto :error

echo [3/4] compilando
cd android
call gradlew.bat assembleDebug || goto :error

echo [4/4] copiando APK
cd ..
if not exist dist mkdir dist
copy /y "android\app\build\outputs\apk\debug\app-debug.apk" "dist\NOVA.apk" >nul || goto :error

echo.
echo OK — dist\NOVA.apk
exit /b 0

:error
echo.
echo FALHOU no passo acima.
exit /b 1
