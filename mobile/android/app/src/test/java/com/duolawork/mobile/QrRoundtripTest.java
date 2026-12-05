package com.duolawork.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;

import com.google.zxing.BarcodeFormat;
import com.google.zxing.BinaryBitmap;
import com.google.zxing.DecodeHintType;
import com.google.zxing.RGBLuminanceSource;
import com.google.zxing.Result;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeReader;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.EnumMap;
import java.util.Map;
import org.junit.Test;

public class QrRoundtripTest {
    @Test
    public void zxingDecodesEveryQrMatrixGeneratedByWebEncoder() throws Exception {
        InputStream stream = getClass().getClassLoader().getResourceAsStream("qr-roundtrip.txt");
        assertNotNull("qr-roundtrip.txt fixture must exist", stream);

        QRCodeReader reader = new QRCodeReader();
        Map<DecodeHintType, Object> hints = new EnumMap<>(DecodeHintType.class);
        hints.put(DecodeHintType.TRY_HARDER, Boolean.TRUE);
        hints.put(DecodeHintType.CHARACTER_SET, "UTF-8");

        int checked = 0;
        try (BufferedReader br = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) {
                if (line.isEmpty()) continue;
                String[] parts = line.split("\t", 3);
                assertEquals(3, parts.length);
                String expectedText = parts[0];
                int size = Integer.parseInt(parts[1]);
                String bits = parts[2];
                assertEquals(size * size, bits.length());

                int scale = 6;
                int quiet = 4 * scale;
                int imgSize = size * scale + quiet * 2;
                int[] pixels = new int[imgSize * imgSize];
                java.util.Arrays.fill(pixels, 0xFFFFFFFF);
                for (int r = 0; r < size; r++) {
                    for (int c = 0; c < size; c++) {
                        if (bits.charAt(r * size + c) == '1') {
                            for (int dy = 0; dy < scale; dy++) {
                                for (int dx = 0; dx < scale; dx++) {
                                    pixels[(quiet + r * scale + dy) * imgSize + (quiet + c * scale + dx)] = 0xFF000000;
                                }
                            }
                        }
                    }
                }

                RGBLuminanceSource source = new RGBLuminanceSource(imgSize, imgSize, pixels);
                Result result = reader.decode(new BinaryBitmap(new HybridBinarizer(source)), hints);
                reader.reset();
                assertEquals(BarcodeFormat.QR_CODE, result.getBarcodeFormat());
                assertEquals(expectedText, result.getText());
                checked++;
            }
        }
        assertEquals(4, checked);
    }
}
