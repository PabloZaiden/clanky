#if os(iOS)
import AppIntents
import Foundation

@MainActor
final class IOSLaunchActions: ObservableObject {
    static let shared = IOSLaunchActions()
    @Published private(set) var pendingHomeLiveVoiceID: UUID?

    private init() {}

    func requestHomeLiveVoice() {
        pendingHomeLiveVoiceID = UUID()
    }

    func takeHomeLiveVoiceRequest() -> UUID? {
        guard let id = pendingHomeLiveVoiceID else { return nil }
        pendingHomeLiveVoiceID = nil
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
        IOSLaunchActions.shared.requestHomeLiveVoice()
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
