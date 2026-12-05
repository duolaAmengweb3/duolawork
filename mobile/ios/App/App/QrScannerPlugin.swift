import AVFoundation
import Capacitor
import CoreImage
import UIKit

@objc(QrScannerPlugin)
public final class QrScannerPlugin: CAPPlugin, CAPBridgedPlugin, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
    public let identifier = "QrScannerPlugin"
    public let jsName = "QrScanner"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "scan", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "scanFromPhoto", returnType: CAPPluginReturnPromise)
    ]

    private var pendingPhotoCall: CAPPluginCall?

    @objc func scan(_ call: CAPPluginCall) {
        let status = AVCaptureDevice.authorizationStatus(for: .video)
        switch status {
        case .authorized:
            presentCameraScanner(call)
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                if granted {
                    self?.presentCameraScanner(call)
                } else {
                    call.reject("请在系统设置中允许 DuolaWork 使用相机扫描二维码")
                }
            }
        default:
            call.reject("请在系统设置中允许 DuolaWork 使用相机扫描二维码")
        }
    }

    private func presentCameraScanner(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let presenter = self?.bridge?.viewController else {
                call.reject("当前无法打开扫码界面")
                return
            }
            let controller = QrCaptureViewController { content in
                if let content, !content.isEmpty {
                    call.resolve(["content": content])
                } else {
                    call.resolve(["cancelled": true])
                }
            }
            controller.modalPresentationStyle = .fullScreen
            presenter.present(controller, animated: true)
        }
    }

    @objc func scanFromPhoto(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self, let presenter = self.bridge?.viewController else {
                call.reject("当前无法打开相册")
                return
            }
            guard UIImagePickerController.isSourceTypeAvailable(.photoLibrary) else {
                call.reject("当前设备暂不支持从相册选择图片")
                return
            }
            self.pendingPhotoCall?.resolve(["cancelled": true])
            self.pendingPhotoCall = call
            let picker = UIImagePickerController()
            picker.sourceType = .photoLibrary
            picker.delegate = self
            picker.modalPresentationStyle = .fullScreen
            presenter.present(picker, animated: true)
        }
    }

    public func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
        let call = pendingPhotoCall
        pendingPhotoCall = nil
        picker.dismiss(animated: true) {
            call?.resolve(["cancelled": true])
        }
    }

    public func imagePickerController(
        _ picker: UIImagePickerController,
        didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
    ) {
        let call = pendingPhotoCall
        pendingPhotoCall = nil
        let image = info[.originalImage] as? UIImage
        picker.dismiss(animated: true) {
            guard let call else { return }
            guard let image, let ciImage = CIImage(image: image) ?? image.cgImage.map({ CIImage(cgImage: $0) }) else {
                call.reject("无法读取所选图片，请重试")
                return
            }
            let detector = CIDetector(
                ofType: CIDetectorTypeQRCode,
                context: nil,
                options: [CIDetectorAccuracy: CIDetectorAccuracyHigh]
            )
            let orientation = QrScannerPlugin.cgOrientation(from: image.imageOrientation)
            let features = detector?.features(in: ciImage, options: [CIDetectorImageOrientation: orientation]) ?? []
            let content = features.compactMap { ($0 as? CIQRCodeFeature)?.messageString }.first { !$0.isEmpty }
            if let content {
                call.resolve(["content": content])
            } else {
                call.reject("图片中未识别到二维码")
            }
        }
    }

    private static func cgOrientation(from orientation: UIImage.Orientation) -> Int {
        switch orientation {
        case .up: return 1
        case .down: return 3
        case .left: return 8
        case .right: return 6
        case .upMirrored: return 2
        case .downMirrored: return 4
        case .leftMirrored: return 5
        case .rightMirrored: return 7
        @unknown default: return 1
        }
    }
}

private final class QrCaptureViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    private let completion: (String?) -> Void
    private let session = AVCaptureSession()
    private let sessionQueue = DispatchQueue(label: "com.duolawork.mobile.qr.capture")
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var finished = false

    init(completion: @escaping (String?) -> Void) {
        self.completion = completion
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override var supportedInterfaceOrientations: UIInterfaceOrientationMask { .portrait }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black

        let layer = AVCaptureVideoPreviewLayer(session: session)
        layer.videoGravity = .resizeAspectFill
        layer.frame = view.bounds
        view.layer.addSublayer(layer)
        previewLayer = layer

        let hint = UILabel()
        hint.translatesAutoresizingMaskIntoConstraints = false
        hint.text = "对准电脑端 DuolaWork 二维码"
        hint.textColor = .white
        hint.font = .systemFont(ofSize: 15, weight: .medium)
        hint.textAlignment = .center
        hint.backgroundColor = UIColor.black.withAlphaComponent(0.55)
        hint.layer.cornerRadius = 10
        hint.layer.masksToBounds = true
        view.addSubview(hint)

        let cancel = UIButton(type: .system)
        cancel.translatesAutoresizingMaskIntoConstraints = false
        cancel.setTitle("取消", for: .normal)
        cancel.setTitleColor(.white, for: .normal)
        cancel.titleLabel?.font = .systemFont(ofSize: 16, weight: .semibold)
        cancel.backgroundColor = UIColor.black.withAlphaComponent(0.55)
        cancel.layer.cornerRadius = 22
        cancel.addTarget(self, action: #selector(handleCancel), for: .touchUpInside)
        view.addSubview(cancel)

        NSLayoutConstraint.activate([
            hint.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            hint.bottomAnchor.constraint(equalTo: cancel.topAnchor, constant: -24),
            hint.widthAnchor.constraint(greaterThanOrEqualToConstant: 220),
            hint.heightAnchor.constraint(equalToConstant: 38),
            cancel.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            cancel.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -28),
            cancel.widthAnchor.constraint(equalToConstant: 120),
            cancel.heightAnchor.constraint(equalToConstant: 44)
        ])

        setupCaptureSession()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        sessionQueue.async { [session] in
            if session.isRunning { session.stopRunning() }
        }
    }

    private func setupCaptureSession() {
        sessionQueue.async { [weak self] in
            guard let self else { return }
            guard let device = AVCaptureDevice.default(for: .video),
                  let input = try? AVCaptureDeviceInput(device: device),
                  self.session.canAddInput(input) else {
                DispatchQueue.main.async { self.finish(nil) }
                return
            }
            self.session.addInput(input)
            let output = AVCaptureMetadataOutput()
            guard self.session.canAddOutput(output) else {
                DispatchQueue.main.async { self.finish(nil) }
                return
            }
            self.session.addOutput(output)
            output.setMetadataObjectsDelegate(self, queue: DispatchQueue.main)
            if output.availableMetadataObjectTypes.contains(.qr) {
                output.metadataObjectTypes = [.qr]
            }
            self.session.startRunning()
        }
    }

    func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        guard !finished,
              let item = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              item.type == .qr,
              let value = item.stringValue,
              !value.isEmpty else { return }
        finish(value)
    }

    @objc private func handleCancel() {
        finish(nil)
    }

    private func finish(_ result: String?) {
        guard !finished else { return }
        finished = true
        sessionQueue.async { [session] in
            if session.isRunning { session.stopRunning() }
        }
        dismiss(animated: true) { [completion] in
            completion(result)
        }
    }
}
