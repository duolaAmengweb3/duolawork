package com.duolawork.mobile;

import static org.junit.Assert.assertEquals;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class AppIdentityTest {
    @Test
    public void installsWithTheDuolaWorkApplicationId() {
        assertEquals("com.duolawork.mobile",
            InstrumentationRegistry.getInstrumentation().getTargetContext().getPackageName());
    }
}
