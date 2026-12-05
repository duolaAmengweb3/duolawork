import Foundation
import Capacitor

@objc(AppUpdaterPlugin)
final class AppUpdaterPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "AppUpdaterPlugin"
    let jsName = "AppUpdater"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getAppVersion", returnType: CAPPluginReturnPromise)
    ]

    @objc func getAppVersion(_ call: CAPPluginCall) {
        let info = Bundle.main.infoDictionary ?? [:]
        let versionName = (info["CFBundleShortVersionString"] as? String) ?? "3.1.1"
        let buildRaw = (info["CFBundleVersion"] as? String) ?? "8"
        let versionCode = Int(buildRaw) ?? 8
        let applicationId = Bundle.main.bundleIdentifier ?? "com.duolawork.mobile"

        var result = JSObject()
        result["platform"] = "ios"
        result["applicationId"] = applicationId
        result["versionName"] = versionName
        result["versionCode"] = versionCode
        result["canInstallPackages"] = false
        call.resolve(result)
    }
}
