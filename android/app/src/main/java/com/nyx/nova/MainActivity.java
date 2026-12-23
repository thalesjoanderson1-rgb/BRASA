package com.nyx.nova;

import android.app.DownloadManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.Settings;
import android.util.Log;
import android.webkit.DownloadListener;
import android.widget.Toast;

import com.getcapacitor.BridgeActivity;

import java.security.MessageDigest;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

public class MainActivity extends BridgeActivity {

    private static final String TAG = "BRASA";

    private LocalProxy proxy;
    private long pendingDownload = -1;

    /**
     * SHA-256 das assinaturas aceitas.
     * debug: chave de debug desta máquina · release: adicionar a sua depois.
     */
    private static final Set<String> ALLOWED = new HashSet<>(Arrays.asList(
        "1415425ee4f54f1802a47c40573f705585d23f9a731e7d39b5a96d7d498c9176"
    ));

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        String actual = currentSignature();
        Log.i(TAG, "assinatura: " + actual);

        if (!ALLOWED.contains(actual)) {
            Log.e(TAG, "assinatura não reconhecida — encerrando");
            Toast.makeText(this, "versão não autorizada", Toast.LENGTH_LONG).show();
            finishAffinity();
            return;
        }

        /* proxy de mídia local: o app resolve headers/referer sozinho, sem PC */
        try {
            proxy = new LocalProxy();
            proxy.start();
        } catch (Exception e) {
            Log.e(TAG, "proxy local falhou: " + e.getMessage());
        }

        setupUpdater();
    }

    /* ---------- atualização do APK pelo próprio app (GitHub release → DownloadManager → instalador) ---------- */

    private void setupUpdater() {
        try {
            getBridge().getWebView().setDownloadListener(new DownloadListener() {
                @Override
                public void onDownloadStart(String url, String userAgent, String contentDisposition, String mimetype, long contentLength) {
                    if (url == null || !url.toLowerCase().contains(".apk")) return;
                    startApkDownload(url);
                }
            });
        } catch (Exception e) {
            Log.e(TAG, "updater: " + e.getMessage());
        }
    }

    private void registerDmReceiver(final BroadcastReceiver br, IntentFilter filter) {
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(br, filter, Context.RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(br, filter);
        }
    }

    private void startApkDownload(String url) {
        try {
            final DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
            req.setTitle("BRASA — atualização");
            req.setDescription("baixando novo APK");
            req.setMimeType("application/vnd.android.package-archive");
            req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            req.setDestinationInExternalFilesDir(this, Environment.DIRECTORY_DOWNLOADS, "BRASA-update.apk");
            pendingDownload = dm.enqueue(req);
            Toast.makeText(this, "Baixando atualização…", Toast.LENGTH_SHORT).show();

            BroadcastReceiver br = new BroadcastReceiver() {
                @Override
                public void onReceive(Context context, Intent intent) {
                    long id = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1);
                    if (id != pendingDownload) return;
                    try { unregisterReceiver(this); } catch (Exception ignored) { }
                    installDownloadedApk(id);
                }
            };
            registerDmReceiver(br, new IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE));
        } catch (Exception e) {
            Log.e(TAG, "download: " + e.getMessage());
            Toast.makeText(this, "falha ao baixar: " + e.getMessage(), Toast.LENGTH_LONG).show();
        }
    }

    private void installDownloadedApk(long id) {
        try {
            DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            Cursor c = dm.query(new DownloadManager.Query().setFilterById(id));
            int status = -1;
            if (c != null && c.moveToFirst()) {
                status = c.getInt(c.getColumnIndex(DownloadManager.COLUMN_STATUS));
                c.close();
            }
            if (status != DownloadManager.STATUS_SUCCESSFUL) {
                Toast.makeText(this, "download falhou", Toast.LENGTH_LONG).show();
                return;
            }

            if (Build.VERSION.SDK_INT >= 26 && !getPackageManager().canRequestPackageInstalls()) {
                Toast.makeText(this, "Permita instalar apps desconhecidos para o BRASA", Toast.LENGTH_LONG).show();
                startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getPackageName())));
                return;
            }

            Uri uri = dm.getUriForDownloadedFile(id);
            Intent i = new Intent(Intent.ACTION_VIEW);
            i.setDataAndType(uri, "application/vnd.android.package-archive");
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
        } catch (Exception e) {
            Log.e(TAG, "install: " + e.getMessage());
            Toast.makeText(this, "abra o download na barra de notificações", Toast.LENGTH_LONG).show();
        }
    }

    private String currentSignature() {
        try {
            PackageInfo info = getPackageManager().getPackageInfo(
                getPackageName(), PackageManager.GET_SIGNATURES
            );
            Signature[] sigs = info.signatures;
            if (sigs == null || sigs.length == 0) return "sem-assinatura";

            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(sigs[0].toByteArray());

            StringBuilder sb = new StringBuilder();
            for (byte b : digest) sb.append(String.format("%02x", b));
            return sb.toString();
        } catch (Exception e) {
            return "erro: " + e.getMessage();
        }
    }
}
