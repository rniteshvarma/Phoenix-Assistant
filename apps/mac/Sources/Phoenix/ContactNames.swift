import Contacts

/// Names from the user's Contacts, for speech recognition hints only. Read only when Phoenix
/// already has Contacts access; nothing is stored or sent anywhere.
enum ContactNames {
    static func load(limit: Int = 300) -> [String] {
        let status = CNContactStore.authorizationStatus(for: .contacts)
        guard status == .authorized else { return [] }
        let keys = [CNContactGivenNameKey, CNContactFamilyNameKey, CNContactNicknameKey] as [CNKeyDescriptor]
        var names: [String] = []
        try? CNContactStore().enumerateContacts(with: CNContactFetchRequest(keysToFetch: keys)) { c, stop in
            if !c.nickname.isEmpty { names.append(c.nickname) }
            let full = "\(c.givenName) \(c.familyName)".trimmingCharacters(in: .whitespaces)
            if !full.isEmpty { names.append(full) }
            if !c.givenName.isEmpty, c.givenName != full { names.append(c.givenName) }
            if names.count >= limit { stop.pointee = true }
        }
        return names.filter { $0.count >= 2 && $0.count <= 30 }
    }
}
