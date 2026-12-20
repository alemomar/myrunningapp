import Foundation
import HealthKit
import os

private let syncLogger = Logger(subsystem: "com.omaralem.RunSync", category: "sync")

struct SyncResult {
    let workoutsFound: Int
    let added: Int      // séances envoyées, doublons retirés
    let runs: Int       // dont courses à pied
    let since: Date     // date de départ utilisée pour cette synchro
}

// Avancement affiché pendant le premier import (écran « Import de tes séances ») : séances lues et envoyées.
enum SyncProgress: Equatable {
    case importing(done: Int, total: Int)
}

enum SyncServiceError: LocalizedError {
    case notSignedIn
    case noSyncDateConfigured
    case badResponse(String)

    var errorDescription: String? {
        switch self {
        case .notSignedIn: return "Session expirée, reconnecte-toi."
        case .noSyncDateConfigured: return "Choisis d'abord une date de départ."
        case .badResponse(let message): return "Supabase a refusé l'envoi : \(message)"
        }
    }
}

// Horodatage de la dernière sync réussie (déclenchée par l'app, le lien web, l'arrière-plan ou l'automatisation
// Shortcuts) : rassure l'utilisateur qu'il n'a pas besoin de resynchroniser à chaque ouverture. Gardé PAR COMPTE
// depuis la version 3 : changer de compte n'affiche plus la date de l'autre.
enum LastSync {
    private static let legacyKey = "runsync.lastSyncDate"   // versions 1 et 2 : une seule date pour l'appareil
    private static func key(_ userId: String) -> String { "runsync.lastSyncDate.\(userId)" }

    static func date(for userId: String) -> Date? {
        UserDefaults.standard.object(forKey: key(userId)) as? Date
    }

    static func set(_ date: Date, for userId: String) {
        UserDefaults.standard.set(date, forKey: key(userId))
    }

    // Premier lancement après la mise à jour : la date de l'appareil revient au compte connecté à ce moment-là,
    // celui qui a synchronisé avec l'ancienne version. Renvoie true si ce compte avait donc déjà synchronisé
    // (il n'a pas à refaire le premier import guidé).
    static func adoptLegacy(for userId: String) -> Bool {
        guard let legacy = UserDefaults.standard.object(forKey: legacyKey) as? Date else { return false }
        if date(for: userId) == nil { set(legacy, for: userId) }
        UserDefaults.standard.removeObject(forKey: legacyKey)
        return true
    }

    // Personne n'était connecté au lancement : impossible de savoir à quel compte elle revenait, on l'oublie
    // (sinon le prochain compte connecté sauterait son premier import guidé).
    static func discardLegacy() {
        UserDefaults.standard.removeObject(forKey: legacyKey)
    }
}

// Où en est le premier lancement guidé, par compte : fenêtre Apple Santé déjà montrée, premier import terminé.
// Permet de reprendre là où on en était si l'app est fermée en route.
enum FirstImport {
    private static func key(_ name: String, _ userId: String) -> String { "runsync.\(name).\(userId)" }

    static func isDone(_ userId: String) -> Bool { UserDefaults.standard.bool(forKey: key("firstImportDone", userId)) }
    static func markDone(_ userId: String) { UserDefaults.standard.set(true, forKey: key("firstImportDone", userId)) }

    static func healthAsked(_ userId: String) -> Bool { UserDefaults.standard.bool(forKey: key("healthAsked", userId)) }
    static func markHealthAsked(_ userId: String) { UserDefaults.standard.set(true, forKey: key("healthAsked", userId)) }

    // « Depuis quand ? » validé dans RunSync (la date en base ne suffit pas : la base en met une d'office).
    static func dateChosen(_ userId: String) -> Bool { UserDefaults.standard.bool(forKey: key("dateChosen", userId)) }
    static func markDateChosen(_ userId: String) { UserDefaults.standard.set(true, forKey: key("dateChosen", userId)) }
}

final class SyncService {
    private let healthKit = HealthKitManager()

    // Message à afficher quand une synchro échoue, sans jargon ni réponse brute du serveur.
    static func message(for error: Error) -> String {
        if error is URLError { return "Pas de connexion : vérifie ton réseau, puis réessaie." }
        switch error {
        case SyncServiceError.notSignedIn: return "Ta session a expiré : reconnecte-toi."
        case SyncServiceError.noSyncDateConfigured: return "Choisis d'abord une date de départ."
        case SyncServiceError.badResponse: return "MyRunningApp n'a pas pu enregistrer tes séances. Réessaie dans un instant."
        case SyncError.healthDataUnavailable: return "Apple Santé n'est pas disponible sur cet appareil."
        default: return "Quelque chose n'a pas marché. Réessaie dans un instant."
        }
    }

    func syncRecentWorkouts(progress: (@MainActor (SyncProgress) -> Void)? = nil) async throws -> SyncResult {
        syncLogger.notice("[sync] start")
        guard AuthService.currentSession != nil else {
            syncLogger.notice("[sync] pas de session")
            throw SyncServiceError.notSignedIn
        }
        await AuthService().refreshIfNeeded()
        syncLogger.notice("[sync] token vérifié")
        guard let session = AuthService.currentSession else {
            syncLogger.notice("[sync] session absente après refresh")
            throw SyncServiceError.notSignedIn
        }

        guard let sinceDate = try await ProfileService().loadSyncSinceDate(session: session) else {
            syncLogger.notice("[sync] pas de sync_since_date configurée")
            throw SyncServiceError.noSyncDateConfigured
        }
        syncLogger.notice("[sync] sinceDate = \(sinceDate.description, privacy: .public)")
        try await healthKit.requestAuthorization()
        syncLogger.notice("[sync] HealthKit autorisé")
        await syncRestingHrIfStale(session: session)
        syncLogger.notice("[sync] resting HR ok")
        await syncVo2MaxIfStale(session: session)
        syncLogger.notice("[sync] vo2max ok")
        let workouts = try await healthKit.fetchWorkouts(since: sinceDate)
        syncLogger.notice("[sync] \(workouts.count) séance(s) trouvée(s)")
        await progress?(.importing(done: 0, total: workouts.count))

        // Envoi au fur et à mesure, par lots : si l'import s'interrompt (RunSync quitté, réseau coupé), ce qui est déjà
        // parti reste dans MyRunningApp (le guide le voit arriver), et la synchro suivante reprend sans doublon.
        // HealthKit peut renvoyer la même séance en double (ex: source Watch + iPhone) : ON CONFLICT ne supporte pas
        // deux lignes visant la même clé dans un seul envoi, d'où le filtre sur l'heure de départ.
        var seenStartDates = Set<String>()
        var batch: [WorkoutPayload] = []
        var recentPayloads: [WorkoutPayload] = []   // 7 derniers jours : à compléter si la base les a reçues sans détail
        let completionStart = Date().addingTimeInterval(-7 * 24 * 3600)
        var sent = 0, runs = 0, batchNum = 0
        for (index, workout) in workouts.enumerated() {
            let payload = await healthKit.buildPayload(for: workout, userId: session.userId)
            if seenStartDates.insert(payload.startDate).inserted { batch.append(payload) }
            if workout.startDate >= completionStart && payload.avgHr != nil { recentPayloads.append(payload) }
            let isLast = index == workouts.count - 1
            if batch.count == Self.batchSize || (isLast && !batch.isEmpty) {
                batchNum += 1
                syncLogger.notice("[sync] envoi lot \(batchNum) (\(batch.count) séance(s))")
                try await sendBatch(batch, session: session)
                sent += batch.count
                runs += batch.filter { $0.appleType == "Running" }.count
                batch.removeAll()
            }
            await progress?(.importing(done: index + 1, total: workouts.count))
        }
        syncLogger.notice("[sync] envoi réussi")
        await completeMissingMeasures(recentPayloads, session: session)
        LastSync.set(Date(), for: session.userId)

        // Rattrapage ponctuel : ajoute lap_markers aux séances déjà
        // synchronisées avant l'ajout de ce champ (voir backfillLapMarkersIfNeeded).
        // Fire-and-forget, ne doit jamais faire échouer une sync normale.
        Task { await backfillLapMarkersIfNeeded(session: session) }
        // Même principe pour la courbe de FC (B9) puis la courbe d'allure (B13) des séances rangées en paquets : l'une
        // après l'autre, pour ne pas doubler la lecture d'Apple Santé.
        Task {
            await backfillHrSeriesIfNeeded(session: session)
            await backfillPaceSeriesIfNeeded(session: session)
        }

        // Fait avancer la date de départ après chaque sync réussie : sans ça,
        // sync_since_date reste figée à sa valeur initiale pour toujours, et
        // chaque sync (y compris l'automatisation silencieuse du soir) doit
        // retraiter TOUT l'historique depuis cette date à chaque fois (6 requêtes
        // HealthKit par séance). En arrière-plan sans app ouverte, iOS tue le
        // processus avant la fin si ça prend trop longtemps → l'automatisation
        // échoue avec une "unknown error". Marge de 3 jours pour couvrir les
        // séances Watch qui remontent sur le téléphone avec un peu de retard.
        // Rien trouvé : la date ne bouge pas. Sinon un accès Apple Santé refusé (qui ne renvoie rien, sans erreur)
        // ferait perdre tout l'historique : « Réessayer » après avoir rouvert l'accès ne chercherait plus que 3 jours.
        let newSinceDate = Calendar.current.date(byAdding: .day, value: -3, to: Date()) ?? Date()
        if !workouts.isEmpty && newSinceDate > sinceDate {
            do {
                try await ProfileService().setSyncSinceDate(session: session, date: newSinceDate)
                syncLogger.notice("[sync] sync_since_date avancée avec succès à \(newSinceDate.description, privacy: .public)")
            } catch {
                syncLogger.error("[sync] échec avancement sync_since_date: \(String(describing: error), privacy: .public)")
            }
        }

        return SyncResult(workoutsFound: workouts.count, added: sent, runs: runs, since: sinceDate)
    }

    // Renseignée automatiquement depuis la Watch, mais au plus 1 fois par
    // mois : la FC de repos ne varie pas au jour le jour, et la rafraîchir
    // à chaque sync ferait bouger les zones cardio en permanence.
    // Une valeur saisie manuellement n'est jamais touchée : si la Watch n'est
    // portée que pendant les séances, HealthKit n'a pas de données fiables
    // au repos et ne doit pas écraser un chiffre que l'utilisateur a lui-même vérifié.
    private func syncRestingHrIfStale(session: Session) async {
        let staleAfter: TimeInterval = 30 * 24 * 3600
        let info = await ProfileService().fetchRestingHrInfo(session: session)
        guard !info.isManual else { return }
        let isStale = info.updatedAt.map { Date().timeIntervalSince($0) > staleAfter } ?? true
        guard info.value == nil || isStale else { return }
        guard let restingHr = await healthKit.fetchLatestRestingHeartRate() else { return }
        try? await ProfileService().setRestingHr(session: session, value: Int(restingHr.rounded()), isManual: false)
    }

    // Même logique que la FC de repos : la VO2 max de la Watch évolue lentement,
    // pas besoin de la rafraîchir plus d'une fois par mois, et une valeur
    // manuelle n'est jamais écrasée.
    private func syncVo2MaxIfStale(session: Session) async {
        let staleAfter: TimeInterval = 30 * 24 * 3600
        let info = await ProfileService().fetchVo2MaxInfo(session: session)
        guard !info.isManual else { return }
        let isStale = info.updatedAt.map { Date().timeIntervalSince($0) > staleAfter } ?? true
        guard info.value == nil || isStale else { return }
        guard let vo2Max = await healthKit.fetchLatestVo2Max() else { return }
        try? await ProfileService().setVo2Max(session: session, value: vo2Max, isManual: false)
    }

    // Upsert : la contrainte unique(user_id, start_date) en base évite les
    // doublons si on relance une sync sur une période déjà envoyée.
    //
    // Envoyé par lots (pas un seul gros POST) : hr_series/pace_series sont des
    // JSON volumineux par séance, et un envoi de tout l'historique en un coup
    // (ex: gros import initial, ou sync_since_date qui n'a pas encore avancé)
    // peut dépasser le statement_timeout de Postgres côté Supabase (déjà vu :
    // erreur 57014 "canceling statement due to statement timeout").
    private static let batchSize = 20

    // Rattrapage ponctuel des séances déjà en base avant l'ajout du champ
    // lap_markers : contrairement à la sync normale (ignore-duplicates,
    // qui ne touche jamais une ligne existante pour protéger une
    // catégorisation manuelle), ceci fait un vrai UPDATE ciblé sur la seule
    // colonne lap_markers, sans toucher au reste de la ligne. Toutes les
    // séances Running sont passées en revue (pas seulement les Fractionné
    // catégorisées : le champ ne sert que si la séance a plusieurs
    // HKWorkoutActivity, sinon rien n'est envoyé). Protégé par un flag pour
    // ne tourner qu'une fois par appareil — "v2" car ce flag est distinct du
    // premier backfill (celui-là ne calculait pas encore l'allure native
    // par intervalle, seulement les frontières).
    private func backfillLapMarkersIfNeeded(session: Session) async {
        let doneKey = "runsync.lapMarkersBackfillDoneV2"
        guard !UserDefaults.standard.bool(forKey: doneKey) else { return }
        syncLogger.notice("[backfill] lap_markers: début")

        let veryEarly = Date(timeIntervalSince1970: 0)
        guard let workouts = try? await healthKit.fetchWorkouts(since: veryEarly) else {
            syncLogger.error("[backfill] lap_markers: échec récupération séances")
            return
        }

        var updated = 0
        for workout in workouts where workout.workoutActivityType == .running {
            let markers = await healthKit.extractLapMarkers(workout: workout, start: workout.startDate)
            guard !markers.isEmpty else { continue }
            do {
                try await updateLapMarkers(startDate: workout.startDate, markers: markers, session: session)
                updated += 1
            } catch {
                syncLogger.error("[backfill] lap_markers: échec sur une séance: \(String(describing: error), privacy: .public)")
            }
        }

        UserDefaults.standard.set(true, forKey: doneKey)
        syncLogger.notice("[backfill] lap_markers: terminé, \(updated) séance(s) mise(s) à jour")
    }

    private func updateLapMarkers(startDate: Date, markers: [LapMarker], session: Session) async throws {
        let isoFormatter = ISO8601DateFormatter()
        let dateStr = isoFormatter.string(from: startDate)
        guard let encodedDate = dateStr.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) else { return }

        var request = URLRequest(url: URL(string: "\(Config.supabaseURL)/rest/v1/runs?user_id=eq.\(session.userId)&start_date=eq.\(encodedDate)")!)
        request.httpMethod = "PATCH"
        request.setValue(Config.supabaseAnonKey, forHTTPHeaderField: "apikey")
        request.setValue("Bearer \(session.accessToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("return=minimal", forHTTPHeaderField: "Prefer")
        request.httpBody = try JSONEncoder().encode(["lap_markers": markers])

        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let message = String(data: data, encoding: .utf8) ?? "réponse invalide"
            throw SyncServiceError.badResponse(message)
        }
    }

    // Rattrapage ponctuel de la courbe de FC (B9, 09/10/2026) : les séances déjà envoyées dont la FC était rangée « en
    // paquets » dans Apple Santé n'avaient qu'une valeur par paquet (courbe et zones fausses, « Détail incomplet » dans
    // MyRunningApp). Relues une fois avec la lecture en série : seule la colonne hr_series est mise à jour, et seulement
    // si la nouvelle lecture trouve plus de mesures (type, inclusion dans les stats, ressenti ne bougent pas). Une fois
    // par compte sur l'appareil ; s'il y a eu un échec, il sera retenté à la synchro suivante.
    private func backfillHrSeriesIfNeeded(session: Session) async {
        let doneKey = "runsync.hrSeriesBackfillDone.\(session.userId)"
        guard !UserDefaults.standard.bool(forKey: doneKey) else { return }
        syncLogger.notice("[backfill] hr_series: début")

        let veryEarly = Date(timeIntervalSince1970: 0)
        guard let workouts = try? await healthKit.fetchWorkouts(since: veryEarly) else {
            syncLogger.error("[backfill] hr_series: échec récupération séances")
            return
        }

        var updated = 0, failed = 0
        for workout in workouts {
            guard let series = await healthKit.improvedHrSeries(for: workout) else { continue }
            do {
                try await updateRunColumn("hr_series", value: series, startDate: workout.startDate, session: session)
                updated += 1
            } catch {
                failed += 1
                syncLogger.error("[backfill] hr_series: échec sur une séance: \(String(describing: error), privacy: .public)")
            }
        }

        if failed == 0 { UserDefaults.standard.set(true, forKey: doneKey) }
        syncLogger.notice("[backfill] hr_series: terminé, \(updated) séance(s) mise(s) à jour, \(failed) échec(s)")
    }

    // Rattrapage ponctuel de la courbe d'allure (B13, 12/10/2026), sur le modèle de celui de la FC : la distance rangée
    // « en paquets » ne donnait qu'un point d'allure par paquet (fractionnés impossibles à repérer). Seule la colonne
    // pace_series est mise à jour, et seulement si la nouvelle lecture donne plus de points. Une fois par compte sur
    // l'appareil ; retenté à la synchro suivante en cas d'échec.
    private func backfillPaceSeriesIfNeeded(session: Session) async {
        let doneKey = "runsync.paceSeriesBackfillDone.\(session.userId)"
        guard !UserDefaults.standard.bool(forKey: doneKey) else { return }
        syncLogger.notice("[backfill] pace_series: début")

        let veryEarly = Date(timeIntervalSince1970: 0)
        guard let workouts = try? await healthKit.fetchWorkouts(since: veryEarly) else {
            syncLogger.error("[backfill] pace_series: échec récupération séances")
            return
        }

        var updated = 0, failed = 0
        for workout in workouts {
            guard let series = await healthKit.improvedPaceSeries(for: workout) else { continue }
            do {
                try await updateRunColumn("pace_series", value: series, startDate: workout.startDate, session: session)
                updated += 1
            } catch {
                failed += 1
                syncLogger.error("[backfill] pace_series: échec sur une séance: \(String(describing: error), privacy: .public)")
            }
        }

        if failed == 0 { UserDefaults.standard.set(true, forKey: doneKey) }
        syncLogger.notice("[backfill] pace_series: terminé, \(updated) séance(s) mise(s) à jour, \(failed) échec(s)")
    }

    // Met à jour une seule colonne d'une séance déjà envoyée (repérée par son heure de départ), sans toucher au reste.
    private func updateRunColumn<Value: Encodable>(_ column: String, value: Value, startDate: Date, session: Session) async throws {
        let isoFormatter = ISO8601DateFormatter()
        let dateStr = isoFormatter.string(from: startDate)
        guard let encodedDate = dateStr.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) else { return }

        var request = URLRequest(url: URL(string: "\(Config.supabaseURL)/rest/v1/runs?user_id=eq.\(session.userId)&start_date=eq.\(encodedDate)")!)
        request.httpMethod = "PATCH"
        request.setValue(Config.supabaseAnonKey, forHTTPHeaderField: "apikey")
        request.setValue("Bearer \(session.accessToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("return=minimal", forHTTPHeaderField: "Prefer")
        request.httpBody = try JSONEncoder().encode([column: value])

        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let message = String(data: data, encoding: .utf8) ?? "réponse invalide"
            throw SyncServiceError.badResponse(message)
        }
    }

    // Séance envoyée trop tôt (12 et 19/12/2026, courses d'Omar) : la montre remonte d'abord le résumé (distance, durée),
    // puis le détail (cœur, allure) plus tard. sendBatch ne réécrit jamais une séance déjà en base (ignore-duplicates) : on
    // complète donc ici les seules MESURES d'une séance des 7 derniers jours restée sans cœur en base (avg_hr vide), jamais
    // son type, son ressenti, ses notes ni sa distance. Une séance qui a déjà son cœur (ou corrigée à la main) n'est pas
    // touchée : le filtre avg_hr=is.null ne la trouve pas. Une erreur ici ne fait jamais échouer la synchro.
    private func completeMissingMeasures(_ payloads: [WorkoutPayload], session: Session) async {
        for p in payloads {
            var parts = URLComponents(string: "\(Config.supabaseURL)/rest/v1/runs")!
            parts.queryItems = [URLQueryItem(name: "user_id", value: "eq.\(p.userId)"),
                                URLQueryItem(name: "start_date", value: "eq.\(p.startDate)"),
                                URLQueryItem(name: "avg_hr", value: "is.null")]
            guard let url = parts.url else { continue }
            var request = URLRequest(url: url)
            request.httpMethod = "PATCH"
            request.setValue(Config.supabaseAnonKey, forHTTPHeaderField: "apikey")
            request.setValue("Bearer \(session.accessToken)", forHTTPHeaderField: "Authorization")
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue("return=minimal", forHTTPHeaderField: "Prefer")
            let measures = MeasuresPatch(avgHr: p.avgHr, peakHr: p.peakHr, avgCadence: p.avgCadence, avgPower: p.avgPower,
                                         hrSeries: p.hrSeries, paceSeries: p.paceSeries, lapMarkers: p.lapMarkers)
            do {
                request.httpBody = try JSONEncoder().encode(measures)
                let (_, response) = try await URLSession.shared.data(for: request)
                if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
                    syncLogger.error("[complétion] \(p.startDate, privacy: .public) : HTTP \(http.statusCode)")
                }
            } catch {
                syncLogger.error("[complétion] \(p.startDate, privacy: .public) : \(String(describing: error), privacy: .public)")
            }
        }
    }

    private func sendBatch(_ workouts: [WorkoutPayload], session: Session) async throws {
        // on_conflict indique à PostgREST la contrainte unique à utiliser pour l'upsert
        // (par défaut il ne regarde que la clé primaire "id", toujours unique).
        var request = URLRequest(url: URL(string: "\(Config.supabaseURL)/rest/v1/runs?on_conflict=user_id,start_date")!)
        request.httpMethod = "POST"
        request.setValue(Config.supabaseAnonKey, forHTTPHeaderField: "apikey")
        request.setValue("Bearer \(session.accessToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        // ignore-duplicates (pas merge) : une séance déjà en base (même user_id+start_date)
        // n'est jamais réécrite par une resynchro, pour ne pas effacer une catégorisation
        // (type), une inclusion dans les stats, ou toute autre modification faite depuis le web.
        request.setValue("resolution=ignore-duplicates,return=minimal", forHTTPHeaderField: "Prefer")
        request.httpBody = try JSONEncoder().encode(workouts)

        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let message = String(data: data, encoding: .utf8) ?? "réponse invalide"
            throw SyncServiceError.badResponse(message)
        }
    }
}
