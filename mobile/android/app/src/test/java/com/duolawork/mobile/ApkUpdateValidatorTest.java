package com.duolawork.mobile;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Collections;
import java.util.Set;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public final class ApkUpdateValidatorTest {
    @Rule
    public final TemporaryFolder tempFolder = new TemporaryFolder();

    @Test
    public void validatesAllowedDownloadUrls() {
        assertTrue(ApkUpdateValidator.isAllowedDownloadUrl("https://work.manyaitool.com/api/v2/mobile/release/download?platform=android"));
        assertTrue(ApkUpdateValidator.isAllowedDownloadUrl("http://192.168.1.25:8780/api/v2/mobile/release/download"));
        assertTrue(ApkUpdateValidator.isAllowedDownloadUrl("http://10.0.2.2:8780/api/v2/mobile/release/download"));
        assertTrue(ApkUpdateValidator.isAllowedDownloadUrl("http://127.0.0.1:8780/api/v2/mobile/release/download"));

        assertFalse(ApkUpdateValidator.isAllowedDownloadUrl("http://work.manyaitool.com/app.apk"));
        assertFalse(ApkUpdateValidator.isAllowedDownloadUrl("file:///sdcard/app.apk"));
        assertFalse(ApkUpdateValidator.isAllowedDownloadUrl("https://user:pass@work.manyaitool.com/app.apk"));
        assertFalse(ApkUpdateValidator.isAllowedDownloadUrl(""));
    }

    @Test
    public void comparesSha256VersionAndSignerSafely() {
        String a = "faefb6db268138631d5f6eaa557eecd76c3313830ce6422434c35b4d6bd48f0d";
        String upper = "FAEFB6DB268138631D5F6EAA557EECD76C3313830CE6422434C35B4D6BD48F0D";
        String other = "00efb6db268138631d5f6eaa557eecd76c3313830ce6422434c35b4d6bd48f0d";

        assertTrue(ApkUpdateValidator.constantTimeEqualsHex(a, upper));
        assertFalse(ApkUpdateValidator.constantTimeEqualsHex(a, other));
        assertFalse(ApkUpdateValidator.constantTimeEqualsHex(a, "short"));

        assertTrue(ApkUpdateValidator.isNewerVersion(5, 4, 3));
        assertFalse(ApkUpdateValidator.isNewerVersion(3, 4, 3));
        assertFalse(ApkUpdateValidator.isNewerVersion(3, 3, 3));

        assertTrue(ApkUpdateValidator.hasMatchingSigner(Set.of(a), Set.of(upper)));
        assertFalse(ApkUpdateValidator.hasMatchingSigner(Set.of(a), Set.of(other)));
        assertFalse(ApkUpdateValidator.hasMatchingSigner(Collections.emptySet(), Set.of(a)));
    }

    @Test
    public void prunesOnlyStaleAndPartialUpdateFiles() throws IOException {
        File dir = tempFolder.newFolder("updates");
        File partial = new File(dir, "update-4.apk.part");
        File older = new File(dir, "update-3.apk");
        File current = new File(dir, "update-4.apk");
        File newer = new File(dir, "update-5.apk");

        Files.write(partial.toPath(), "part".getBytes(StandardCharsets.UTF_8));
        Files.write(older.toPath(), "old".getBytes(StandardCharsets.UTF_8));
        Files.write(current.toPath(), "cur".getBytes(StandardCharsets.UTF_8));
        Files.write(newer.toPath(), "new".getBytes(StandardCharsets.UTF_8));

        ApkUpdateValidator.pruneStaleUpdateFiles(dir, 4);

        assertFalse(partial.exists());
        assertFalse(older.exists());
        assertFalse(current.exists());
        assertTrue(newer.exists());
    }
}
