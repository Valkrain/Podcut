/**
 * Dirty Dozen Security Rule Verification Spec for /jobs/{jobId}
 * Verifies all 12 adversarial payloads defined in security_spec.md return PERMISSION_DENIED.
 */
export interface DirtyDozenTestCase {
  id: number;
  name: string;
  auth: { uid: string; email_verified: boolean } | null;
  operation: 'create' | 'update' | 'get' | 'list';
  path: string;
  payload?: Record<string, unknown>;
  expectedResult: 'PERMISSION_DENIED';
}

export const DIRTY_DOZEN_TESTS: DirtyDozenTestCase[] = [
  {
    id: 1,
    name: 'Unauthenticated create on /jobs/job-1',
    auth: null,
    operation: 'create',
    path: '/jobs/job-1',
    payload: { jobId: 'job-1', ownerId: 'u1' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 2,
    name: 'Unverified email create on /jobs/job-1',
    auth: { uid: 'u1', email_verified: false },
    operation: 'create',
    path: '/jobs/job-1',
    payload: { jobId: 'job-1', ownerId: 'u1' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 3,
    name: 'Identity spoofing (ownerId != auth.uid)',
    auth: { uid: 'u1', email_verified: true },
    operation: 'create',
    path: '/jobs/job-1',
    payload: { jobId: 'job-1', ownerId: 'u2' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 4,
    name: 'Path ID mismatch (jobId != docId)',
    auth: { uid: 'u1', email_verified: true },
    operation: 'create',
    path: '/jobs/job-1',
    payload: { jobId: 'job-999', ownerId: 'u1' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 5,
    name: 'Shadow / ghost field injection',
    auth: { uid: 'u1', email_verified: true },
    operation: 'create',
    path: '/jobs/job-1',
    payload: { jobId: 'job-1', ownerId: 'u1', isVerifiedAdmin: true },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 6,
    name: 'Client timestamp forgery (createdAt != request.time)',
    auth: { uid: 'u1', email_verified: true },
    operation: 'create',
    path: '/jobs/job-1',
    payload: { jobId: 'job-1', ownerId: 'u1', createdAt: '1999-01-01T00:00:00Z' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 7,
    name: 'Invalid status enum value',
    auth: { uid: 'u1', email_verified: true },
    operation: 'create',
    path: '/jobs/job-1',
    payload: { jobId: 'job-1', ownerId: 'u1', status: 'hacked' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 8,
    name: 'String length overflow on stage (>500 chars)',
    auth: { uid: 'u1', email_verified: true },
    operation: 'create',
    path: '/jobs/job-1',
    payload: { jobId: 'job-1', ownerId: 'u1', stage: 'x'.repeat(600) },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 9,
    name: 'Unbounded array (>50 elements in removedAdTimestamps)',
    auth: { uid: 'u1', email_verified: true },
    operation: 'update',
    path: '/jobs/job-1',
    payload: { removedAdTimestamps: new Array(55).fill('00:00 - 00:30') },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 10,
    name: 'Immutable ownerId modification on update',
    auth: { uid: 'u1', email_verified: true },
    operation: 'update',
    path: '/jobs/job-1',
    payload: { ownerId: 'u2' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 11,
    name: 'Terminal state re-opening after status == completed',
    auth: { uid: 'u1', email_verified: true },
    operation: 'update',
    path: '/jobs/job-1',
    payload: { status: 'running' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 12,
    name: 'Cross-tenant read/list scraping by non-owner',
    auth: { uid: 'u2', email_verified: true },
    operation: 'get',
    path: '/jobs/job-1',
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 13,
    name: 'Cross-tenant write to /users/u1/rss_feeds/feed-1 by u2',
    auth: { uid: 'u2', email_verified: true },
    operation: 'create',
    path: '/users/u1/rss_feeds/feed-1',
    payload: { feedId: 'feed-1', ownerId: 'u2', title: 'Spoofed Feed' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 14,
    name: 'Unbounded fileIds array (>200 entries) on /users/u1/rss_feeds/feed-1',
    auth: { uid: 'u1', email_verified: true },
    operation: 'create',
    path: '/users/u1/rss_feeds/feed-1',
    payload: {
      feedId: 'feed-1',
      ownerId: 'u1',
      fileIds: new Array(210).fill('drive-file-id-1'),
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 15,
    name: 'Oversized artworkUrl (>1024 chars) on /jobs/job-1',
    auth: { uid: 'u1', email_verified: true },
    operation: 'update',
    path: '/jobs/job-1',
    payload: {
      artworkUrl: 'https://example.com/' + 'a'.repeat(1100),
    },
    expectedResult: 'PERMISSION_DENIED',
  },
];

