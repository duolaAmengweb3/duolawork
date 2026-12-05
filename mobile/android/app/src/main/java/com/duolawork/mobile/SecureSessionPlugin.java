package com.duolawork.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;

@CapacitorPlugin(name = "SecureSession")
public final class SecureSessionPlugin extends Plugin {
    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String KEY_ALIAS = "com.duolawork.mobile.session.v1";

    private SharedPreferences sessions() {
        return getContext().getSharedPreferences(KEY_ALIAS, Context.MODE_PRIVATE);
    }

    private SecretKey key(boolean create) throws GeneralSecurityException, IOException {
        KeyStore store = KeyStore.getInstance(KEYSTORE);
        store.load(null);
        SecretKey existing = (SecretKey) store.getKey(KEY_ALIAS, null);
        if (existing != null) return existing;
        if (!create) throw new GeneralSecurityException("Session key unavailable");
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE);
        generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setRandomizedEncryptionRequired(true)
            .build());
        return generator.generateKey();
    }

    private String account(PluginCall call) {
        String account = call.getString("key");
        if (account == null || account.isEmpty()) {
            call.reject("Session key is required");
            return null;
        }
        return account;
    }

    @PluginMethod
    public void setToken(PluginCall call) {
        String account = account(call);
        if (account == null) return;
        String token = call.getString("token");
        if (token == null || token.isEmpty()) {
            call.reject("Session token is required");
            return;
        }
        try {
            String encrypted = Base64.encodeToString(SessionCipher.encrypt(key(true), account, token), Base64.NO_WRAP);
            if (sessions().edit().putString(account, encrypted).commit()) call.resolve();
            else call.reject("Could not save encrypted session");
        } catch (GeneralSecurityException | IOException | RuntimeException error) {
            call.reject("Secure session storage is unavailable");
        }
    }

    @PluginMethod
    public void getToken(PluginCall call) {
        String account = account(call);
        if (account == null) return;
        try {
            String encrypted = sessions().getString(account, null);
            JSObject result = new JSObject();
            if (encrypted != null) {
                result.put("token", SessionCipher.decrypt(key(false), account, Base64.decode(encrypted, Base64.NO_WRAP)));
            }
            call.resolve(result);
        } catch (GeneralSecurityException | IOException | RuntimeException error) {
            call.reject("Could not read encrypted session");
        }
    }

    @PluginMethod
    public void removeToken(PluginCall call) {
        String account = account(call);
        if (account != null) {
            if (sessions().edit().remove(account).commit()) call.resolve();
            else call.reject("Could not remove encrypted session");
        }
    }

    @PluginMethod
    public void clearAll(PluginCall call) {
        if (sessions().edit().clear().commit()) call.resolve();
        else call.reject("Could not clear encrypted sessions");
    }

    @PluginMethod
    public void getDeviceInfo(PluginCall call) {
        JSObject info = new JSObject();
        info.put("deviceName", "DuolaWork Android (" + Build.MODEL + ")");
        call.resolve(info);
    }

    @PluginMethod
    public void setAppearance(PluginCall call) {
        boolean dark = Boolean.TRUE.equals(call.getBoolean("dark", false));
        if (getActivity() instanceof MainActivity) {
            getActivity().runOnUiThread(() -> ((MainActivity) getActivity()).applySystemBarAppearance(dark));
        }
        call.resolve();
    }
}
