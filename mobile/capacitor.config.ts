import type { CapacitorConfig } from '@capacitor/cli';

export default {
  appId: 'com.duolawork.mobile',
  appName: 'DuolaWork',
  webDir: 'dist',
  server: { hostname: 'localhost', androidScheme: 'https', iosScheme: 'capacitor', cleartext: true },
  android: { allowMixedContent: true, adjustMarginsForEdgeToEdge: 'auto' },
  ios: { contentInset: 'never' }
} satisfies CapacitorConfig;
