package com.duolawork.mobile;

import java.io.File;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Pure validation helpers for verified Android APK auto-updates. */
final class ApkUpdateValidator {
    static final long MAX_APK_BYTES = 150L * 1024L * 1024L;
    private static final Pattern SHA256_HEX = Pattern.compile("^[0-9a-fA-F]{64}$");
    private static final Pattern IPV4_PATTERN = Pattern.compile("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$");
    private static final Pattern UPDATE_APK_FILE = Pattern.compile("^update-(\\d+)\\.apk$");

    private ApkUpdateValidator() {}

    static boolean isValidSha256Hex(String hex) {
        return hex != null && SHA256_HEX.matcher(hex).matches();
    }

    static boolean isPrivateHost(String rawHost) {
        if (rawHost == null || rawHost.isEmpty()) return false;
        String host = rawHost.toLowerCase(Locale.ROOT);
        if (host.startsWith("[") && host.endsWith("]")) {
            host = host.substring(1, host.length() - 1);
        }
        if ("localhost".equals(host) || "::1".equals(host) || host.endsWith(".local") || host.endsWith(".home.arpa")) {
            return true;
        }
        if (host.contains(":")) {
            return host.matches("^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):.*");
        }
        Matcher m = IPV4_PATTERN.matcher(host);
        if (!m.matches()) return false;
        int a = Integer.parseInt(m.group(1));
        int b = Integer.parseInt(m.group(2));
        int c = Integer.parseInt(m.group(3));
        int d = Integer.parseInt(m.group(4));
        if (a > 255 || b > 255 || c > 255 || d > 255) return false;
        return a == 10
            || a == 127
            || (a == 192 && b == 168)
            || (a == 172 && b >= 16 && b <= 31)
            || (a == 169 && b == 254);
    }

    static boolean isAllowedDownloadUrl(String rawUrl) {
        if (rawUrl == null || rawUrl.trim().isEmpty()) return false;
        try {
            URI uri = new URI(rawUrl.trim());
            String scheme = uri.getScheme();
            String host = uri.getHost();
            if (scheme == null || host == null || host.isEmpty()) return false;
            if (uri.getRawUserInfo() != null) return false;
            String lowerScheme = scheme.toLowerCase(Locale.ROOT);
            if ("https".equals(lowerScheme)) return true;
            return "http".equals(lowerScheme) && isPrivateHost(host);
        } catch (Exception error) {
            return false;
        }
    }

    static String toLowerHex(byte[] bytes) {
        if (bytes == null) return "";
        char[] hex = new char[bytes.length * 2];
        char[] alphabet = "0123456789abcdef".toCharArray();
        for (int i = 0; i < bytes.length; i++) {
            int v = bytes[i] & 0xFF;
            hex[i * 2] = alphabet[v >>> 4];
            hex[i * 2 + 1] = alphabet[v & 0x0F];
        }
        return new String(hex);
    }

    static boolean constantTimeEqualsHex(String a, String b) {
        if (!isValidSha256Hex(a) || !isValidSha256Hex(b)) return false;
        byte[] left = a.toLowerCase(Locale.ROOT).getBytes(StandardCharsets.US_ASCII);
        byte[] right = b.toLowerCase(Locale.ROOT).getBytes(StandardCharsets.US_ASCII);
        return MessageDigest.isEqual(left, right);
    }

    static boolean isNewerVersion(long candidateVersionCode, long expectedVersionCode, long installedVersionCode) {
        return candidateVersionCode >= expectedVersionCode && candidateVersionCode > installedVersionCode;
    }

    static boolean hasMatchingSigner(Set<String> installedDigests, Set<String> archiveDigests) {
        if (installedDigests == null || archiveDigests == null || installedDigests.isEmpty() || archiveDigests.isEmpty()) {
            return false;
        }
        for (String digest : archiveDigests) {
            if (digest != null && installedDigests.contains(digest.toLowerCase(Locale.ROOT))) {
                return true;
            }
        }
        return false;
    }

    static void pruneStaleUpdateFiles(File updatesDir, long installedVersionCode) {
        if (updatesDir == null || !updatesDir.isDirectory()) return;
        File[] files = updatesDir.listFiles();
        if (files == null) return;
        for (File file : files) {
            String name = file.getName();
            if (name.endsWith(".part")) {
                file.delete();
                continue;
            }
            Matcher m = UPDATE_APK_FILE.matcher(name);
            if (m.matches()) {
                try {
                    long ver = Long.parseLong(m.group(1));
                    if (ver <= installedVersionCode) {
                        file.delete();
                    }
                } catch (NumberFormatException ignored) {
                    file.delete();
                }
            }
        }
    }
}
