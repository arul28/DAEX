import AVFoundation
import SwiftUI
import UIKit
import UniformTypeIdentifiers

// The composer's Take Photo camera (`WorkComposerPicker.camera`). Presented by
// `workChatFileAttachmentPickers`; the photo is attached by
// `workChatAppendCapturedPhoto`.

/// True on a phone with a camera; false on the simulator, which has none.
@MainActor
var workComposerCameraAvailable: Bool {
  UIImagePickerController.isSourceTypeAvailable(.camera)
}

/// The person turned camera access off for the app (or a profile blocks it).
/// Not-yet-asked is fine: the camera asks on open.
var workComposerCameraAccessDenied: Bool {
  switch AVCaptureDevice.authorizationStatus(for: .video) {
  case .denied, .restricted: return true
  default: return false
  }
}

/// The system camera for one still photo. SwiftUI has no camera view, so this
/// wraps `UIImagePickerController`, as Apple documents for capture.
struct WorkComposerCameraView: UIViewControllerRepresentable {
  let onCapture: (UIImage) -> Void
  let onCancel: () -> Void

  func makeCoordinator() -> Coordinator {
    Coordinator(onCapture: onCapture, onCancel: onCancel)
  }

  func makeUIViewController(context: Context) -> UIImagePickerController {
    let picker = UIImagePickerController()
    picker.sourceType = .camera
    picker.cameraCaptureMode = .photo
    picker.mediaTypes = [UTType.image.identifier]
    picker.delegate = context.coordinator
    return picker
  }

  func updateUIViewController(_ picker: UIImagePickerController, context: Context) {}

  final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
    let onCapture: (UIImage) -> Void
    let onCancel: () -> Void

    init(onCapture: @escaping (UIImage) -> Void, onCancel: @escaping () -> Void) {
      self.onCapture = onCapture
      self.onCancel = onCancel
    }

    func imagePickerController(
      _ picker: UIImagePickerController,
      didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
    ) {
      if let image = info[.originalImage] as? UIImage {
        onCapture(image)
      } else {
        onCancel()
      }
    }

    func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
      onCancel()
    }
  }
}
