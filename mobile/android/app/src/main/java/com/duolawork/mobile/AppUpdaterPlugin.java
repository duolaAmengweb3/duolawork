package com.duolawork.mobile;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.net.Uri;
import android.os.Build;
import android.os.SystemClock;
import android.provider.Settings;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
import androidx.core.content.pm.PackageInfoCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

@CapacitorPlugin(name = "AppUpdater")
public final class AppUpdaterPlugin extends Plugin {
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 30_000;
    private static final long PROGRESS_INTERVAL_MS = 120L;

    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final AtomicBoolean downloading = new AtomicBoolean(false);

    @Override
    public void load() {
        executor.execute(() -> {
            try {
                ApkUpdateValidator.pruneStaleUpdateFiles(updatesDir(), getInstalledVersionCode());
            } catch (Exception ignored) {
                // Cleanup errors must never block startup.
            }
        });
    }

    @Override
    protected void handleOnDestroy() {
        executor.shutdownNow();
        super.handleOnDestroy();
    }

    @PluginMethod
    public void getAppVersion(PluginCall call) {
        try {
            PackageInfo info = getInstalledPackageInfo(false);
            JSObject result = new JSObject();
            result.put("platform", "android");
            result.put("applicationId", getContext().getPackageName());
            result.put("versionName", info.versionName != null ? info.versionName : "0.0.0");
            result.put("versionCode", PackageInfoCompat.getLongVersionCode(info));
            result.put("canInstallPackages", canInstall());
            call.resolve(result);
        } catch (Exception error) {
            call.reject("无法读取当前应用版本信息");
        }
    }

    @PluginMethod
    public void canInstallPackages(PluginCall call) {
        JSObject result = new JSObject();
        result.put("granted", canInstall());
        call.resolve(result);
    }

    @PluginMethod
    public void openInstallPermissionSettings(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || canInstall()) {
            JSObject result = new JSObject();
            result.put("granted", true);
            call.resolve(result);
            return;
        }
        try {
            Intent intent = new Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:" + getContext().getPackageName())
            );
            startActivityForResult(call, intent, "onInstallPermissionResult");
        } catch (ActivityNotFoundException error) {
            call.reject("当前系统不支持自动跳转到安装权限设置，请在系统设置中允许安装未知应用");
        }
    }

    @ActivityCallback
    private void onInstallPermissionResult(PluginCall call, ActivityResult ignoredResult) {
        if (call == null) return;
        JSObject result = new JSObject();
        result.put("granted", canInstall());
        call.resolve(result);
    }

    @PluginMethod
    public void downloadAndVerify(PluginCall call) {
        String rawUrl = call.getString("url", "");
        String expectedSha = call.getString("sha256", "").trim().toLowerCase(Locale.ROOT);
        long sizeBytes = call.getData().optLong("sizeBytes", -1L);
        long expectedVersionCode = call.getData().optLong("versionCode", -1L);

        if (!ApkUpdateValidator.isAllowedDownloadUrl(rawUrl)) {
            call.reject("仅支持从 HTTPS 或局域网工作台下载安装包");
            return;
        }
        if (!ApkUpdateValidator.isValidSha256Hex(expectedSha)) {
            call.reject("安装包校验摘要格式无效");
            return;
        }
        if (sizeBytes <= 0L || sizeBytes > ApkUpdateValidator.MAX_APK_BYTES) {
            call.reject("安装包大小超出允许范围");
            return;
        }

        final long installedVersionCode;
        try {
            installedVersionCode = getInstalledVersionCode();
        } catch (Exception error) {
            call.reject("无法读取当前安装版本");
            return;
        }
        if (expectedVersionCode <= installedVersionCode) {
            call.reject("目标版本不高于当前已安装版本");
            return;
        }
        if (!downloading.compareAndSet(false, true)) {
            call.reject("正在下载更新，请稍候");
            return;
        }

        executor.execute(() -> {
            File partFile = null;
            try {
                File dir = updatesDir();
                if (!dir.exists() && !dir.mkdirs()) {
                    throw new IOException("无法创建更新缓存目录");
                }
                File readyApk = new File(dir, "update-" + expectedVersionCode + ".apk");
                if (readyApk.isFile()
                    && verifyFileDigest(readyApk, expectedSha, sizeBytes)
                    && verifyArchiveMatches(readyApk, expectedVersionCode, installedVersionCode)) {
                    emitProgress(sizeBytes, sizeBytes, 100);
                    JSObject cachedResult = new JSObject();
                    cachedResult.put("ready", true);
                    cachedResult.put("versionCode", expectedVersionCode);
                    cachedResult.put("sha256", expectedSha);
                    cachedResult.put("cached", true);
                    call.resolve(cachedResult);
                    return;
                }

                ApkUpdateValidator.pruneStaleUpdateFiles(dir, installedVersionCode);
                partFile = new File(dir, "update-" + expectedVersionCode + ".apk.part");
                if (partFile.exists()) {
                    partFile.delete();
                }

                String actualSha = streamDownloadApk(rawUrl, partFile, sizeBytes);
                if (!ApkUpdateValidator.constantTimeEqualsHex(actualSha, expectedSha)) {
                    throw new SecurityException("安装包完整性校验失败，请重新下载");
                }
                if (!verifyArchiveMatches(partFile, expectedVersionCode, installedVersionCode)) {
                    throw new SecurityException("安装包签名或版本校验失败，已阻止安装");
                }

                if (readyApk.exists() && !readyApk.delete()) {
                    throw new IOException("无法清理旧的缓存安装包");
                }
                if (!partFile.renameTo(readyApk)) {
                    throw new IOException("保存已校验的安装包失败");
                }
                emitProgress(sizeBytes, sizeBytes, 100);

                JSObject result = new JSObject();
                result.put("ready", true);
                result.put("versionCode", expectedVersionCode);
                result.put("sha256", expectedSha);
                result.put("cached", false);
                call.resolve(result);
            } catch (Exception error) {
                if (partFile != null && partFile.exists()) {
                    partFile.delete();
                }
                String msg = error.getMessage();
                call.reject(msg != null && !msg.isEmpty() ? msg : "下载或校验安装包失败");
            } finally {
                downloading.set(false);
            }
        });
    }

    @PluginMethod
    public void installDownloaded(PluginCall call) {
        long expectedVersionCode = call.getData().optLong("versionCode", -1L);
        String expectedSha = call.getString("sha256", "").trim().toLowerCase(Locale.ROOT);
        if (expectedVersionCode <= 0 || !ApkUpdateValidator.isValidSha256Hex(expectedSha)) {
            call.reject("缺少有效的安装校验参数");
            return;
        }

        try {
            long installedVersionCode = getInstalledVersionCode();
            File readyApk = new File(updatesDir(), "update-" + expectedVersionCode + ".apk");
            if (!readyApk.isFile()) {
                call.reject("更新包不存在或已被清理，请重新下载");
                return;
            }
            if (!verifyFileDigest(readyApk, expectedSha, readyApk.length())) {
                readyApk.delete();
                call.reject("本地安装包校验失效，请重新下载");
                return;
            }
            if (!verifyArchiveMatches(readyApk, expectedVersionCode, installedVersionCode)) {
                readyApk.delete();
                call.reject("本地安装包签名校验失败");
                return;
            }
            if (!canInstall()) {
                JSObject pending = new JSObject();
                pending.put("status", "permission_required");
                call.resolve(pending);
                return;
            }

            Activity activity = getActivity();
            if (activity == null) {
                call.reject("当前界面不可用，请重试");
                return;
            }
            Uri apkUri = FileProvider.getUriForFile(
                getContext(),
                getContext().getPackageName() + ".fileprovider",
                readyApk
            );
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(apkUri, "application/vnd.android.package-archive");
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            activity.startActivity(intent);

            JSObject launched = new JSObject();
            launched.put("status", "installer_launched");
            call.resolve(launched);
        } catch (ActivityNotFoundException | SecurityException error) {
            call.reject("无法调起系统安装器，请检查系统安装权限");
        } catch (Exception error) {
            call.reject("启动安装程序失败：" + error.getMessage());
        }
    }

    @PluginMethod
    public void clearDownloadedUpdates(PluginCall call) {
        ApkUpdateValidator.pruneStaleUpdateFiles(updatesDir(), Long.MAX_VALUE);
        JSObject result = new JSObject();
        result.put("ok", true);
        call.resolve(result);
    }

    private File updatesDir() {
        return new File(getContext().getCacheDir(), "updates");
    }

    private boolean canInstall() {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.O
            || getContext().getPackageManager().canRequestPackageInstalls();
    }

    private long getInstalledVersionCode() throws PackageManager.NameNotFoundException {
        return PackageInfoCompat.getLongVersionCode(getInstalledPackageInfo(false));
    }

    @SuppressWarnings("deprecation")
    private PackageInfo getInstalledPackageInfo(boolean includeSigners)
        throws PackageManager.NameNotFoundException {
        PackageManager pm = getContext().getPackageManager();
        String pkg = getContext().getPackageName();
        if (!includeSigners) {
            return pm.getPackageInfo(pkg, 0);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            PackageInfo pInfo = pm.getPackageInfo(pkg, PackageManager.GET_SIGNING_CERTIFICATES);
            if (pInfo != null && pInfo.signingInfo != null) return pInfo;
        }
        return pm.getPackageInfo(pkg, PackageManager.GET_SIGNATURES);
    }

    private String streamDownloadApk(String rawUrl, File partFile, long expectedSize) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(rawUrl).openConnection();
        conn.setInstanceFollowRedirects(false);
        conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
        conn.setReadTimeout(READ_TIMEOUT_MS);
        conn.setRequestMethod("GET");
        conn.setRequestProperty("X-DuolaWork-Client", "mobile-app");
        try {
            int status = conn.getResponseCode();
            if (status == HttpURLConnection.HTTP_UNAUTHORIZED || status == HttpURLConnection.HTTP_FORBIDDEN) {
                throw new IOException("下载凭证已过期或无权限，请重新检查更新");
            }
            if (status != HttpURLConnection.HTTP_OK) {
                throw new IOException("下载安装包失败 (HTTP " + status + ")");
            }
            String contentLengthHeader = conn.getHeaderField("Content-Length");
            if (contentLengthHeader != null && !contentLengthHeader.trim().isEmpty()) {
                long declared = Long.parseLong(contentLengthHeader.trim());
                if (declared <= 0 || declared > ApkUpdateValidator.MAX_APK_BYTES || declared != expectedSize) {
                    throw new IOException("服务端安装包大小与清单不一致");
                }
            }
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] buffer = new byte[32 * 1024];
            long totalRead = 0L;
            long lastEmit = 0L;
            emitProgress(0L, expectedSize, 0);

            try (InputStream in = conn.getInputStream(); FileOutputStream out = new FileOutputStream(partFile)) {
                int read;
                while ((read = in.read(buffer)) != -1) {
                    totalRead += read;
                    if (totalRead > expectedSize || totalRead > ApkUpdateValidator.MAX_APK_BYTES) {
                        throw new IOException("下载数据超出预期大小");
                    }
                    out.write(buffer, 0, read);
                    digest.update(buffer, 0, read);

                    long now = SystemClock.elapsedRealtime();
                    if (now - lastEmit >= PROGRESS_INTERVAL_MS) {
                        int percent = (int) Math.min(99L, (totalRead * 100L) / expectedSize);
                        emitProgress(totalRead, expectedSize, percent);
                        lastEmit = now;
                    }
                }
                out.getFD().sync();
            }

            if (totalRead != expectedSize) {
                throw new IOException("安装包下载不完整");
            }
            return ApkUpdateValidator.toLowerHex(digest.digest());
        } finally {
            conn.disconnect();
        }
    }

    private void emitProgress(long receivedBytes, long totalBytes, int percent) {
        JSObject payload = new JSObject();
        payload.put("receivedBytes", receivedBytes);
        payload.put("totalBytes", totalBytes);
        payload.put("percent", percent);
        notifyListeners("downloadProgress", payload);
    }

    private boolean verifyFileDigest(File file, String expectedSha, long expectedSize)
        throws IOException, NoSuchAlgorithmException {
        if (!file.isFile() || file.length() != expectedSize) return false;
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        byte[] buffer = new byte[32 * 1024];
        try (FileInputStream in = new FileInputStream(file)) {
            int read;
            while ((read = in.read(buffer)) != -1) {
                digest.update(buffer, 0, read);
            }
        }
        return ApkUpdateValidator.constantTimeEqualsHex(ApkUpdateValidator.toLowerHex(digest.digest()), expectedSha);
    }

    @SuppressWarnings("deprecation")
    private boolean verifyArchiveMatches(File apkFile, long expectedVersionCode, long installedVersionCode)
        throws Exception {
        PackageManager pm = getContext().getPackageManager();
        String expectedPkg = getContext().getPackageName();
        PackageInfo archiveInfo = null;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            archiveInfo = pm.getPackageArchiveInfo(apkFile.getAbsolutePath(), PackageManager.GET_SIGNING_CERTIFICATES);
        }
        if (archiveInfo == null || (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && archiveInfo.signingInfo == null)) {
            PackageInfo legacy = pm.getPackageArchiveInfo(apkFile.getAbsolutePath(), PackageManager.GET_SIGNATURES);
            if (legacy != null) archiveInfo = legacy;
        }
        if (archiveInfo == null || !expectedPkg.equals(archiveInfo.packageName)) {
            return false;
        }
        long candidateVersionCode = PackageInfoCompat.getLongVersionCode(archiveInfo);
        if (!ApkUpdateValidator.isNewerVersion(candidateVersionCode, expectedVersionCode, installedVersionCode)) {
            return false;
        }
        Set<String> installedDigests = extractCertDigests(getInstalledPackageInfo(true));
        Set<String> archiveDigests = extractCertDigests(archiveInfo);
        return ApkUpdateValidator.hasMatchingSigner(installedDigests, archiveDigests);
    }

    @SuppressWarnings("deprecation")
    private static Set<String> extractCertDigests(PackageInfo info) throws NoSuchAlgorithmException {
        Set<String> digests = new HashSet<>();
        if (info == null) return digests;
        Signature[] sigs = null;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            SigningInfo signingInfo = info.signingInfo;
            if (signingInfo != null) {
                sigs = signingInfo.hasMultipleSigners()
                    ? signingInfo.getApkContentsSigners()
                    : signingInfo.getSigningCertificateHistory();
            }
        }
        if (sigs == null || sigs.length == 0) {
            sigs = info.signatures;
        }
        if (sigs == null) return digests;
        for (Signature sig : sigs) {
            if (sig != null) {
                byte[] hashed = MessageDigest.getInstance("SHA-256").digest(sig.toByteArray());
                digests.add(ApkUpdateValidator.toLowerHex(hashed));
            }
        }
        return digests;
    }
}
