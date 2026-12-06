# Firestore Security Specification — PodCut Studio

## 1. Authentication & Authorization Model
- **Authentication Provider**: Google Sign-In via Firebase Authentication (`request.auth != null && request.auth.token.email_verified == true`).
- **Ownership Scoping**:
  - Every `PodcastJob` document in `/jobs/{jobId}` is strictly owned by a single user (`ownerId == request.auth.uid`).
  - Every `AdSignature` document in `/users/{uid}/ad_signatures/{signatureId}` is strictly owned by the user matching path wildcard `{uid}` (`request.auth.uid == uid && ownerId == uid`).

## 2. Collection-by-Collection Access Rules
### `/jobs/{jobId}`
- **Read (`get`, `list`)**: Allowed only for authenticated users where `resource.data.ownerId == request.auth.uid`.
- **Create (`create`)**: Allowed only for authenticated users where `request.resource.data.ownerId == request.auth.uid`, `request.resource.data.jobId == jobId`, all required fields exist, no undocumented keys exist (`hasOnly`), and `createdAt == request.time`, `updatedAt == request.time`. Optional `artworkUrl` is bounded to `<= 1024` chars.
- **Update (`update`)**: Allowed only for the owner (`resource.data.ownerId == request.auth.uid`). Immutable fields (`jobId`, `ownerId`, `inputType`, `createdAt`) cannot be modified. `updatedAt` must equal `request.time`.
- **Delete (`delete`)**: Allowed only for the owner (`resource.data.ownerId == request.auth.uid`).

### `/users/{uid}/ad_signatures/{signatureId}`
- **Read (`get`, `list`)**: Allowed only for authenticated users where `request.auth.uid == uid` and `resource.data.ownerId == request.auth.uid`.
- **Create (`create`)**: Allowed only when `request.auth.uid == uid`, `isValidId(uid)`, `isValidId(signatureId)`, `isValidAdSignature(incoming(), uid)`, `incoming().signatureId == signatureId`, and `createdAt == request.time`, `updatedAt == request.time`, `lastMatchedAt == request.time`.
- **Update (`update`)**: Allowed only when `request.auth.uid == uid`, `existing().ownerId == request.auth.uid`, immutable identity/fingerprint fields (`signatureId`, `ownerId`, `fingerprintHash`, `createdAt`) are unchanged, `updatedAt == request.time`, and `affectedKeys().hasOnly(['hitCount', 'lastMatchedAt', 'label', 'showName', 'networkName', 'driveSignatureFileLink', 'updatedAt'])`.
- **Delete (`delete`)**: Allowed only when `request.auth.uid == uid` and `existing().ownerId == request.auth.uid` (for removing false positives in the Saved Ad Signatures UI).

### `/users/{uid}/rss_feeds/{feedId}`
- **Read (`get`, `list`)**: Allowed only for authenticated users where `request.auth.uid == uid` and `resource.data.ownerId == request.auth.uid`.
- **Create (`create`)**: Allowed only when `request.auth.uid == uid`, `isValidId(uid)`, `isValidId(feedId)`, `isValidCustomRssFeed(incoming(), uid)`, `incoming().feedId == feedId`, and `createdAt == request.time`, `updatedAt == request.time`.
- **Update (`update`)**: Allowed only when `request.auth.uid == uid`, `existing().ownerId == request.auth.uid`, immutable identity fields (`feedId`, `ownerId`, `createdAt`) are unchanged, `updatedAt == request.time`, and `affectedKeys().hasOnly(['title', 'description', 'author', 'category', 'language', 'artworkUrl', 'folderId', 'folderName', 'selectionMode', 'fileIds', 'episodeCount', 'rssFileName', 'driveFileId', 'driveFileLink', 'driveDirectDownloadUrl', 'updatedAt'])`.
- **Delete (`delete`)**: Allowed only for the owner (`resource.data.ownerId == request.auth.uid`).

### `/users/{uid}/saved_source_feeds/{sourceFeedId}`
- **Read (`get`, `list`)**: Allowed only for authenticated users where `request.auth.uid == uid` and `resource.data.ownerId == request.auth.uid`.
- **Create (`create`)**: Allowed only when `request.auth.uid == uid`, `isValidId(uid)`, `isValidId(sourceFeedId)`, `isValidSavedSourceFeed(incoming(), uid)`, and `lastBrowsedAt == request.time`, `createdAt == request.time`, `updatedAt == request.time`. Optional `artworkUrl` is bounded to `<= 1024` chars.
- **Update (`update`)**: Allowed only when `request.auth.uid == uid`, `existing().ownerId == request.auth.uid`, immutable identity fields (`sourceFeedId`, `ownerId`, `createdAt`) are unchanged, `updatedAt == request.time`, and `affectedKeys().hasOnly(['feedUrl', 'showName', 'feedDescription', 'artworkUrl', 'episodeCount', 'processedEpisodeIds', 'lastBrowsedAt', 'updatedAt'])`.
- **Delete (`delete`)**: Allowed only when `request.auth.uid == uid` and `existing().ownerId == request.auth.uid`.

### `/users/{uid}/show_profiles/{showSlug}`
- **Read (`get`, `list`)**: Allowed only for authenticated users where `request.auth.uid == uid` and `resource.data.ownerId == request.auth.uid`.
- **Create (`create`)**: Allowed only when `request.auth.uid == uid`, `isValidId(uid)`, `isValidId(showSlug)`, `isValidShowProfile(incoming(), uid, showSlug)`, and `createdAt == request.time`, `updatedAt == request.time`. Enforces `castEmbeddings.size() <= 15` and 256-d float vectors.
- **Update (`update`)**: Allowed only when `request.auth.uid == uid`, `existing().ownerId == request.auth.uid`, immutable identity fields (`showSlug`, `ownerId`, `createdAt`) are unchanged, `updatedAt == request.time`, and `affectedKeys().hasOnly(['showName', 'castEmbeddings', 'updatedAt'])`.
- **Delete (`delete`)**: Allowed only when `request.auth.uid == uid` and `existing().ownerId == request.auth.uid`.

### `/users/{uid}/show_profiles/{showSlug}/candidate_voices/{candidateVoiceId}`
- **Read (`get`, `list`)**: Allowed only when `request.auth.uid == uid`, `isValidId(uid)`, `isValidId(showSlug)`. Single-doc `get` checks parent `/users/{uid}/show_profiles/{showSlug}` ownership via `get(...)`; `list` checks `existing().ownerId == request.auth.uid`.
- **Create (`create`)**: Allowed only when `request.auth.uid == uid`, parent `show_profiles/{showSlug}` is owned by `request.auth.uid`, `isValidCandidateVoice(incoming(), uid, showSlug, candidateVoiceId)`, and `lastSeenAt == request.time`, `createdAt == request.time`, `updatedAt == request.time`.
- **Update (`update`)**: Allowed only when `request.auth.uid == uid`, parent `show_profiles/{showSlug}` is owned by `request.auth.uid`, immutable identity fields (`candidateVoiceId`, `ownerId`, `showSlug`, `createdAt`) are unchanged, `updatedAt == request.time`, and `affectedKeys().hasOnly(['label', 'vector', 'episodeCount', 'seenEpisodeKeys', 'sampleStartSec', 'sampleEndSec', 'lastSeenAt', 'updatedAt'])`.
- **Delete (`delete`)**: Allowed only when `request.auth.uid == uid`, parent `show_profiles/{showSlug}` is owned by `request.auth.uid`, and `existing().ownerId == request.auth.uid`.

