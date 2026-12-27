import AVFoundation
import AVKit
import UIKit

/// The native player's picture: an `AVPlayerLayer` and its Picture in Picture controller.
/// It moves between the watch page and the full screen view without restarting playback.
@MainActor
final class NativePlayerSurface: UIView, @preconcurrency AVPictureInPictureControllerDelegate {
    private final class Picture: UIView {
        override static var layerClass: AnyClass { AVPlayerLayer.self }
        var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }
    }

    private var picture = Picture()
    /// The next player's picture, behind the current one until it can be shown.
    private var incoming: Picture?
    var playerLayer: AVPlayerLayer { picture.playerLayer }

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
        add(picture)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    private func add(_ picture: Picture) {
        picture.frame = bounds
        picture.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        insertSubview(picture, at: 0)
    }

    // MARK: Another player's picture

    /// Off screen there is no picture to change, and Picture in Picture keeps its own layer.
    func prepare(_ player: AVPlayer) {
        discardPrepared()
        guard !isPiPActive, playerLayer.player != nil else { return }
        let next = Picture()
        next.playerLayer.videoGravity = playerLayer.videoGravity
        next.playerLayer.player = player
        add(next)
        incoming = next
    }

    /// Waits for the prepared picture, but not for long.
    func waitForPrepared() async {
        let deadline = Date().addingTimeInterval(3)
        while let incoming, !incoming.playerLayer.isReadyForDisplay, Date() < deadline, !Task.isCancelled {
            try? await Task.sleep(for: .milliseconds(20))
        }
    }

    func discardPrepared() {
        incoming?.playerLayer.player = nil
        incoming?.removeFromSuperview()
        incoming = nil
    }

    /// `player` is the one playing now.
    func adopt(_ player: AVPlayer) {
        guard let next = incoming, !isPiPActive, playerLayer.player != nil else {
            discardPrepared()
            if playerLayer.player != nil { playerLayer.player = player }
            return
        }
        incoming = nil
        let old = picture
        next.playerLayer.videoGravity = old.playerLayer.videoGravity
        picture = next
        pip?.contentSource = .init(playerLayer: next.playerLayer)
        old.removeFromSuperview()
        old.playerLayer.player = nil
    }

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
        discardPrepared()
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
