package com.duolawork.mobile;

import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.os.Build;
import android.os.Bundle;
import android.view.ViewGroup;
import android.webkit.WebView;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(SecureSessionPlugin.class);
        registerPlugin(QrScannerPlugin.class);
        registerPlugin(AppUpdaterPlugin.class);
        registerPlugin(NativeNotifierPlugin.class);
        super.onCreate(savedInstanceState);
        NativeNotifierPlugin.handleLaunchIntent(getIntent());

        updateSystemBarAppearance(getResources().getConfiguration());
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            WebView webView = getBridge().getWebView();
            ViewCompat.setOnApplyWindowInsetsListener(webView, (view, windowInsets) -> {
                Insets edges = windowInsets.getInsets(WindowInsetsCompat.Type.systemBars()
                    | WindowInsetsCompat.Type.displayCutout() | WindowInsetsCompat.Type.ime());
                ViewGroup.MarginLayoutParams params = (ViewGroup.MarginLayoutParams) view.getLayoutParams();
                if (params.leftMargin != edges.left || params.topMargin != edges.top
                    || params.rightMargin != edges.right || params.bottomMargin != edges.bottom) {
                    params.setMargins(edges.left, edges.top, edges.right, edges.bottom);
                    view.setLayoutParams(params);
                }
                return WindowInsetsCompat.CONSUMED;
            });
            ViewCompat.requestApplyInsets(webView);
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        NativeNotifierPlugin.handleLaunchIntent(intent);
    }

    @Override
    public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        updateSystemBarAppearance(configuration);
    }

    private void updateSystemBarAppearance(Configuration configuration) {
        boolean dark = (configuration.uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        applySystemBarAppearance(dark);
    }

    public void applySystemBarAppearance(boolean dark) {
        getWindow().setBackgroundDrawable(new ColorDrawable(Color.parseColor(dark ? "#0c0c0e" : "#f5f5f7")));
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            controller.setAppearanceLightStatusBars(!dark);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            controller.setAppearanceLightNavigationBars(!dark);
        }
    }
}
