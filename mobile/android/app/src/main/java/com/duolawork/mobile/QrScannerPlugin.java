package com.duolawork.mobile;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.google.zxing.BarcodeFormat;
import com.google.zxing.BinaryBitmap;
import com.google.zxing.DecodeHintType;
import com.google.zxing.MultiFormatReader;
import com.google.zxing.NotFoundException;
import com.google.zxing.RGBLuminanceSource;
import com.google.zxing.Result;
import com.google.zxing.common.GlobalHistogramBinarizer;
import com.google.zxing.common.HybridBinarizer;
import com.journeyapps.barcodescanner.ScanIntentResult;
import com.journeyapps.barcodescanner.ScanOptions;
import java.io.IOException;
import java.io.InputStream;
import java.util.Collections;
import java.util.EnumMap;
import java.util.Map;

@CapacitorPlugin(
    name = "QrScanner",
    permissions = {
        @Permission(alias = "camera", strings = { Manifest.permission.CAMERA })
    }
)
public final class QrScannerPlugin extends Plugin {
    private static final int MAX_PHOTO_DIMENSION = 1600;

    @PluginMethod
    public void scan(PluginCall call) {
        if (getPermissionState("camera") != PermissionState.GRANTED) {
            requestPermissionForAlias("camera", call, "cameraPermissionCallback");
            return;
        }
        launchScanner(call);
    }

    @PermissionCallback
    private void cameraPermissionCallback(PluginCall call) {
        if (getPermissionState("camera") == PermissionState.GRANTED) {
            launchScanner(call);
        } else {
            call.reject("需要相机权限才能扫描二维码");
        }
    }

    private void launchScanner(PluginCall call) {
        ScanOptions options = new ScanOptions();
        options.setDesiredBarcodeFormats(ScanOptions.QR_CODE);
        options.setPrompt("对准电脑端 DuolaWork 二维码");
        options.setBeepEnabled(false);
        options.setOrientationLocked(true);
        options.setCaptureActivity(PortraitCaptureActivity.class);
        Intent intent = options.createScanIntent(getContext());
        startActivityForResult(call, intent, "handleScanResult");
    }

    @ActivityCallback
    private void handleScanResult(PluginCall call, ActivityResult activityResult) {
        if (call == null) return;
        ScanIntentResult parsed = ScanIntentResult.parseActivityResult(
            activityResult.getResultCode(),
            activityResult.getData()
        );
        JSObject result = new JSObject();
        if (parsed == null || parsed.getContents() == null || parsed.getContents().isEmpty()) {
            result.put("cancelled", true);
        } else {
            result.put("content", parsed.getContents());
        }
        call.resolve(result);
    }

    @PluginMethod
    public void scanFromPhoto(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("image/*");
        startActivityForResult(call, Intent.createChooser(intent, "选择包含二维码的图片"), "handlePhotoResult");
    }

    @ActivityCallback
    private void handlePhotoResult(PluginCall call, ActivityResult activityResult) {
        if (call == null) return;
        Intent data = activityResult.getData();
        if (activityResult.getResultCode() != Activity.RESULT_OK || data == null || data.getData() == null) {
            JSObject cancelled = new JSObject();
            cancelled.put("cancelled", true);
            call.resolve(cancelled);
            return;
        }
        Uri uri = data.getData();
        Bitmap bitmap = null;
        try {
            bitmap = decodeSampledBitmap(uri);
            if (bitmap == null) {
                call.reject("无法读取所选图片，请重试");
                return;
            }
            String text = decodeQrBitmap(bitmap);
            if (text == null || text.isEmpty()) {
                call.reject("图片中未识别到二维码");
                return;
            }
            JSObject result = new JSObject();
            result.put("content", text);
            call.resolve(result);
        } catch (IOException | RuntimeException error) {
            call.reject("解析二维码图片失败，请重试");
        } finally {
            if (bitmap != null && !bitmap.isRecycled()) {
                bitmap.recycle();
            }
        }
    }

    private Bitmap decodeSampledBitmap(Uri uri) throws IOException {
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        try (InputStream first = getContext().getContentResolver().openInputStream(uri)) {
            if (first == null) return null;
            BitmapFactory.decodeStream(first, null, bounds);
        }
        int sampleSize = 1;
        int maxDim = Math.max(bounds.outWidth, bounds.outHeight);
        while (maxDim / sampleSize > MAX_PHOTO_DIMENSION) {
            sampleSize *= 2;
        }
        BitmapFactory.Options decode = new BitmapFactory.Options();
        decode.inSampleSize = sampleSize;
        decode.inPreferredConfig = Bitmap.Config.ARGB_8888;
        try (InputStream second = getContext().getContentResolver().openInputStream(uri)) {
            if (second == null) return null;
            return BitmapFactory.decodeStream(second, null, decode);
        }
    }

    private static String decodeQrBitmap(Bitmap bitmap) {
        int width = bitmap.getWidth();
        int height = bitmap.getHeight();
        int[] pixels = new int[width * height];
        bitmap.getPixels(pixels, 0, width, 0, 0, width, height);
        RGBLuminanceSource source = new RGBLuminanceSource(width, height, pixels);

        Map<DecodeHintType, Object> hints = new EnumMap<>(DecodeHintType.class);
        hints.put(DecodeHintType.POSSIBLE_FORMATS, Collections.singletonList(BarcodeFormat.QR_CODE));
        hints.put(DecodeHintType.TRY_HARDER, Boolean.TRUE);
        hints.put(DecodeHintType.CHARACTER_SET, "UTF-8");

        MultiFormatReader reader = new MultiFormatReader();
        reader.setHints(hints);
        try {
            Result decoded = reader.decodeWithState(new BinaryBitmap(new HybridBinarizer(source)));
            return decoded.getText();
        } catch (NotFoundException firstMiss) {
            reader.reset();
            try {
                Result fallback = reader.decodeWithState(new BinaryBitmap(new GlobalHistogramBinarizer(source)));
                return fallback.getText();
            } catch (NotFoundException secondMiss) {
                return null;
            }
        } finally {
            reader.reset();
        }
    }
}
