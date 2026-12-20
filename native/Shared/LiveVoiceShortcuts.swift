#if os(iOS)
import AppIntents
import Foundation
import UIKit

@MainActor
final class IOSLaunchActions: ObservableObject {
    static let shared = IOSLaunchActions()
    @Published private(set) var pendingSiriHomeLiveVoiceID: UUID?

    private init() {}

    func requestHomeLiveVoiceFromSiri() {
        let id = UUID()
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        if let activeDelegate = scenes.first(where: { $0.activationState == .foregroundActive })?.delegate as? ClankySceneDelegate {
            activeDelegate.requestHomeLiveVoice(id)
            return
        }
        if let inactiveDelegate = scenes.first(where: { $0.activationState == .foregroundInactive })?.delegate as? ClankySceneDelegate {
            inactiveDelegate.requestHomeLiveVoice(id)
            return
        }
        pendingSiriHomeLiveVoiceID = id
    }

    func claimSiriHomeLiveVoice() -> UUID? {
        guard let id = pendingSiriHomeLiveVoiceID else { return nil }
        pendingSiriHomeLiveVoiceID = nil
        return id
    }
}

struct StartLiveVoiceIntent: AppIntent {
    static let title: LocalizedStringResource = "Start Live Voice"
    static let description = IntentDescription(
        "Opens Clanky on the Home screen and starts a general Live Voice conversation."
    )
    static let openAppWhenRun: Bool = true

    @MainActor
    func perform() async throws -> some IntentResult {
        IOSLaunchActions.shared.requestHomeLiveVoiceFromSiri()
        return .result()
    }
}

struct ClankyAppShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: StartLiveVoiceIntent(),
            phrases: [
                "Start Live Voice in \(.applicationName)",
                "Start a Live Voice conversation in \(.applicationName)",
                "Talk to \(.applicationName)",
                "Open \(.applicationName) Live Voice",
            ],
            shortTitle: "Start Live Voice",
            systemImageName: "waveform"
        )
    }
}
#endif
