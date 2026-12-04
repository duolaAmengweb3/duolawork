import Capacitor
import Foundation
import Security
import UIKit

@objc(SecureSessionPlugin)
public final class SecureSessionPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "SecureSessionPlugin"
    public let jsName = "SecureSession"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "setToken", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getToken", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "removeToken", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearAll", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getDeviceInfo", returnType: CAPPluginReturnPromise)
    ]

    private var serviceQuery: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "com.duolawork.mobile.session.v1",
         kSecAttrSynchronizable as String: false]
    }

    private func accountQuery(_ call: CAPPluginCall) -> [String: Any]? {
        guard let account = call.getString("key"), !account.isEmpty else {
            call.reject("Session key is required")
            return nil
        }
        var query = serviceQuery
        query[kSecAttrAccount as String] = account
        return query
    }

    @objc func setToken(_ call: CAPPluginCall) {
        guard var query = accountQuery(call) else { return }
        guard let token = call.getString("token"), !token.isEmpty else {
            call.reject("Session token is required")
            return
        }
        let value = Data(token.utf8)
        let identity = query
        query[kSecValueData as String] = value
        query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        var status = SecItemAdd(query as CFDictionary, nil)
        if status == errSecDuplicateItem {
            status = SecItemUpdate(identity as CFDictionary, [
                kSecValueData as String: value,
                kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            ] as CFDictionary)
        }
        if status == errSecSuccess { call.resolve() }
        else { call.reject("Could not save session to Keychain") }
    }

    @objc func getToken(_ call: CAPPluginCall) {
        guard var query = accountQuery(call) else { return }
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { call.resolve() }
        else if status == errSecSuccess, let value = result as? Data, let token = String(data: value, encoding: .utf8) {
            call.resolve(["token": token])
        } else {
            call.reject("Could not read session from Keychain")
        }
    }

    @objc func removeToken(_ call: CAPPluginCall) {
        guard let query = accountQuery(call) else { return }
        remove(query, call)
    }

    @objc func clearAll(_ call: CAPPluginCall) {
        remove(serviceQuery, call)
    }

    private func remove(_ query: [String: Any], _ call: CAPPluginCall) {
        let status = SecItemDelete(query as CFDictionary)
        if status == errSecSuccess || status == errSecItemNotFound { call.resolve() }
        else { call.reject("Could not remove session from Keychain") }
    }

    @objc func getDeviceInfo(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            call.resolve(["deviceName": "DuolaWork iOS (" + UIDevice.current.model + ")"])
        }
    }
}
