@echo off
REM NOVA — release completo: manifesto, indice, web e APK
setlocal
set "ROOT=%~dp0.."
cd /d "%ROOT%"

echo [1/6] manifesto de fontes
node tools\sources.mjs || goto :error

echo [2/6] indice A-Z
node tools\organize.mjs || goto :error

echo [3/6] web -> www
node tools\sync-www.mjs || goto :error

echo [4/6] www -> android
call npx cap copy android || goto :error

echo [5/6] gradle
set "JAVA_HOME=C:\Users\Thales\tools\jdk17\jdk-17.0.21.1+2"
set "ANDROID_HOME=C:\Users\Thales\tools\android-sdk"
set "ANDROID_SDK_ROOT=%ANDROID_HOME%"
set "PATH=%JAVA_HOME%\bin;%PATH%"
cd android
call gradlew.bat assembleDebug || goto :error

echo [6/6] copiando APK
cd ..
if not exist dist mkdir dist
copy /y "android\app\build\outputs\apk\debug\app-debug.apk" "dist\NOVA.apk" >nul || goto :error
copy /y "dist\NOVA.apk" "%USERPROFILE%\Desktop\NOVA.apk" >nul || goto :error

echo.
echo OK — dist\NOVA.apk + Desktop
exit /b 0

:error
echo.
echo FALHOU no passo acima.
exit /b 1
