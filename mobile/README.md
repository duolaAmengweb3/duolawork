# DuolaWork Mobile

Android and iOS load the same DuolaWork workbench from `src/web` in a Capacitor shell. Users enter a compatible workbench address on first launch. The app saves the last workbench and can resume authorized sessions after a cold launch. Android sessions use AES-256-GCM with a key managed by Android Keystore. iOS sessions stay in the device-only Keychain. Browser previews use a separate localStorage namespace for test sessions.

- Use HTTPS for a public workbench. A self-hosted service on a trusted local network can use HTTP, for example `http://192.168.1.100:8780`. Use the server's root address.
- Install a backend release that supports `sessionToken`, revocable Bearer sessions and the Capacitor CORS origins. Regular browser sessions continue to use an HttpOnly Cookie.
- For development, set `DUOLAWORK_MOBILE_ORIGINS=http://localhost:5173` on your test backend to allow the Vite shell preview. Production native apps use the packaged Capacitor origins.
- Image and file attachments use the device picker. Saving a protected file in the native shell opens the system sharing panel so the user can choose where to save it.
- If the network drops while the workbench is open, it keeps the current view and draft and reconnects when the network returns.

## Build and test

Install Node 24, Android SDK 35 with platform-tools, Java 21, and Xcode with an iOS Simulator SDK.

```sh
npm ci
npm ci --prefix mobile
npm --prefix mobile run typecheck
npm --prefix mobile run sync
npm --prefix mobile test
```

Generate an Android release with the project's Gradle wrapper:

```sh
cd mobile/android
./gradlew :app:assembleRelease
```

The Gradle release output is unsigned. Align and sign it with your release keystore outside this repository. For updates, reuse the same signing key. Keep signed APKs outside Git.

Build the iOS workspace for Simulator without a provisioning profile:

```sh
xcodebuild -workspace mobile/ios/App/App.xcworkspace -scheme App \
  -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' \
  CODE_SIGNING_ALLOWED=NO build
```

Installing on a physical iPhone requires signing with your own Apple development or distribution identity.
