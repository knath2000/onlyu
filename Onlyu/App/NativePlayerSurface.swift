import AVFoundation
import AVKit
import UIKit

/// The native player's picture: an `AVPlayerLayer` and its Picture in Picture controller.
/// It moves between the watch page and the full screen view without restarting playback.
@MainActor
final class NativePlayerSurface: UIView, @preconcurrency AVPictureInPictureControllerDelegate {
    override static var layerClass: AnyClass { AVPlayerLayer.self }
    var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }

    private var pip: AVPictureInPictureController?
    private var possibleObservation: NSKeyValueObservation?

    var onPiPPossible: ((Bool) -> Void)?
    var onPiPChange: ((Bool) -> Void)?
    var onPiPRestore: (() -> Void)?
    var onPiPFailure: ((String) -> Void)?

    private(set) var isPiPActive = false

    init() {
        super.init(frame: .zero)
        backgroundColor = .black
        isUserInteractionEnabled = false
        playerLayer.videoGravity = .resizeAspect
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func attach(_ player: AVPlayer) {
        playerLayer.player = player
        guard pip == nil, AVPictureInPictureController.isPictureInPictureSupported(),
              let pip = AVPictureInPictureController(playerLayer: playerLayer) else { return }
        pip.delegate = self
        // Leaving the app continues in Picture in Picture. Locking does not start it.
        pip.canStartPictureInPictureAutomaticallyFromInline = true
        self.pip = pip
        possibleObservation = pip.observe(\.isPictureInPicturePossible, options: [.initial, .new]) { [weak self] pip, _ in
            let possible = pip.isPictureInPicturePossible
            Task { @MainActor [weak self] in self?.onPiPPossible?(possible) }
        }
    }

    func togglePiP() {
        guard let pip else { return }
        if pip.isPictureInPictureActive { pip.stopPictureInPicture() } else { pip.startPictureInPicture() }
    }

    func stopPiP() {
        if pip?.isPictureInPictureActive == true { pip?.stopPictureInPicture() }
    }

    func tearDown() {
        possibleObservation = nil
        pip?.delegate = nil
        stopPiP()
        pip = nil
        isPiPActive = false
        playerLayer.player = nil
    }

    func pictureInPictureControllerWillStartPictureInPicture(_ controller: AVPictureInPictureController) {
        isPiPActive = true
        onPiPChange?(true)
    }

    func pictureInPictureControllerDidStopPictureInPicture(_ controller: AVPictureInPictureController) {
        isPiPActive = false
        onPiPChange?(false)
    }

    func pictureInPictureController(_ controller: AVPictureInPictureController,
                                    failedToStartPictureInPictureWithError error: Error) {
        isPiPActive = false
        onPiPChange?(false)
        onPiPFailure?(error.localizedDescription)
    }

    func pictureInPictureController(_ controller: AVPictureInPictureController,
                                    restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completionHandler: @escaping (Bool) -> Void) {
        onPiPRestore?()
        completionHandler(true)
    }
}
