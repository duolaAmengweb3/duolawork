package com.duolawork.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;

import java.security.GeneralSecurityException;
import java.util.Arrays;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import org.junit.Test;

public class SessionCipherTest {
    @Test
    public void freshIvAndAuthenticatedProfileBinding() throws GeneralSecurityException {
        KeyGenerator generator = KeyGenerator.getInstance("AES");
        generator.init(256);
        SecretKey key = generator.generateKey();
        byte[] first = SessionCipher.encrypt(key, "profile-a", "test-token");
        byte[] second = SessionCipher.encrypt(key, "profile-a", "test-token");

        assertFalse(Arrays.equals(Arrays.copyOf(first, 12), Arrays.copyOf(second, 12)));
        assertEquals("test-token", SessionCipher.decrypt(key, "profile-a", first));
        assertThrows(GeneralSecurityException.class, () -> SessionCipher.decrypt(key, "profile-b", first));
        first[first.length - 1] ^= 1;
        assertThrows(GeneralSecurityException.class, () -> SessionCipher.decrypt(key, "profile-a", first));
        assertThrows(GeneralSecurityException.class, () -> SessionCipher.decrypt(key, "profile-a", new byte[12]));
    }
}
