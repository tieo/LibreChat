import { Types } from 'mongoose';
import type { ListingCapability, ListingKind, TListingCard } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type {
  IListingDocument,
  IListingJobDocument,
  IListingReportDocument,
  IListingVersionDocument,
} from '~/types/marketplace';

export type Id = string | Types.ObjectId;

const toId = (id: Id): Types.ObjectId | null =>
  Types.ObjectId.isValid(id) ? new Types.ObjectId(id.toString()) : null;

/** One pending version in the moderation queue, with what a reviewer compares it against. */
export interface ReviewQueueItem {
  versionId: string;
  version: number;
  createdAt?: Date;
  changelog?: string;
  card: TListingCard;
  capabilities: ListingCapability[];
  scanWarnings: Array<{ path: string; rule: string }>;
  listing: {
    id: string;
    kind: ListingKind;
    slug: string;
    state: string;
    ownerId: string;
    reports: number;
  };
  /** Capabilities of the latest approved version; empty for a first version. */
  approvedCapabilities: ListingCapability[];
}

export interface ReviewQueuePage {
  items: ReviewQueueItem[];
  /** The `createdAt` and id of the last item; pass it back for the next page. */
  next: { at: string; id: string } | null;
}

/** The pending version a moderator acts on, with the fields the decision needs. */
export interface PendingVersion {
  versionId: string;
  listingId: string;
  ownerId: string;
  name: string;
  kind: ListingKind;
}

/** Everything a reviewer reads about one version; file contents are fetched one at a time. */
export interface VersionForReview {
  versionId: string;
  version: number;
  state: string;
  createdAt?: Date;
  changelog?: string;
  card: TListingCard;
  payload: Record<string, unknown>;
  files: Array<{ path: string; size: number; sha256: string }>;
  capabilities: ListingCapability[];
  scanWarnings: Array<{ path: string; rule: string }>;
  listing: { id: string; kind: ListingKind; slug: string; state: string; ownerId: string };
}

/** A listing with open reports, for the moderators' reported list. */
export interface ReportedListing {
  id: string;
  kind: ListingKind;
  slug: string;
  state: string;
  ownerId: string;
  card: TListingCard;
  reports: number;
}

export interface ListingReportRow {
  reason: string;
  note?: string;
  versionId?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

/** One version's review as its author reads it. */
export interface ListingReviewRow {
  versionId: string;
  version: number;
  state: string;
  notes?: string;
  reviewedAt?: Date;
  createdAt?: Date;
}

/** A listing's job as moderators see it. */
export interface ListingJobView {
  type: 'takedown';
  state: 'pending' | 'running' | 'done' | 'failed';
  disableCopies: boolean;
  steps: string[];
  attempts: number;
  lastError?: string;
  updatedAt?: Date;
}

/** A claimed takedown job, with plain ids, as the runner works on it. */
export interface ListingJobRecord {
  id: string;
  tenantId?: string;
  listingId: string;
  disableCopies: boolean;
  reason?: string;
  cursors: Record<string, string>;
  steps: string[];
  attempts: number;
}

export type ModerationResult<T = undefined> =
  | { ok: true; value: T }
  | { ok: false; code: 'not_found' | 'not_pending' | 'invalid_state' };

/** Default retry delays of a failed job; `marketplace.takedown.retryDelaysMs` overrides them. */
export const LISTING_JOB_RETRY_DELAYS_MS: readonly number[] = [
  30_000, 120_000, 600_000, 1_800_000, 3_600_000,
];
/** After this many failed attempts a job stays `failed` until a moderator retries it. */
export const MAX_LISTING_JOB_ATTEMPTS: number = LISTING_JOB_RETRY_DELAYS_MS.length;

export interface ListingModerationMethods {
  listReviewQueue(params: {
    limit: number;
    after?: { at: string; id: string } | null;
  }): Promise<ReviewQueuePage>;
  getPendingVersion(versionId: Id): Promise<ModerationResult<PendingVersion>>;
  getVersionForReview(versionId: Id): Promise<VersionForReview | null>;
  listReportedListings(params: {
    limit: number;
    after?: { reports: number; id: string } | null;
  }): Promise<{ items: ReportedListing[]; next: { reports: number; id: string } | null }>;
  listListingReports(listingId: Id, limit: number): Promise<ListingReportRow[]>;
  listListingReviews(listingId: Id, limit: number): Promise<ListingReviewRow[]>;
  rejectListingVersion(params: {
    versionId: Id;
    reviewerId: Id;
    notes: string;
  }): Promise<ModerationResult>;
  setListingListed(id: Id, listed: boolean): Promise<ModerationResult>;
  setListingPromotion(
    id: Id,
    promotion: { promoted: true; rank: number } | { promoted: false },
  ): Promise<ModerationResult>;
  reportListing(params: {
    listingId: Id;
    reporterId: Id;
    reason: string;
    note?: string;
  }): Promise<ModerationResult<{ created: boolean }>>;
  hideListing(id: Id, reason?: string): Promise<boolean>;
  takedownListing(params: {
    listingId: Id;
    reason: string;
    disableCopies: boolean;
  }): Promise<ModerationResult<{ jobId: string }>>;
  getListingJobs(id: Id): Promise<ListingJobView[]>;
  claimListingJob(owner: string, leaseMs: number): Promise<ListingJobRecord | null>;
  saveListingJobCursor(params: {
    jobId: Id;
    owner: string;
    step: string;
    cursor?: string;
    done?: boolean;
    leaseMs: number;
  }): Promise<boolean>;
  finishListingJob(params: {
    jobId: Id;
    owner: string;
    error?: string;
    /** Delay before each retry; their count is the number of attempts. */
    retryDelaysMs?: readonly number[];
    /** The attempt never ran (the listing was locked elsewhere): give it back. */
    refund?: boolean;
  }): Promise<void>;
  retryListingJob(id: Id): Promise<ModerationResult>;
}

/** An approval still moving its listing after this long is treated as interrupted. */
const LANDING_GRACE_MS = 60_000;
/** Shortest wait before a job that found its listing locked is tried again. */
const LOCKED_RETRY_MIN_MS = 5_000;

export function createListingModerationMethods(
  mongoose: typeof import('mongoose'),
): ListingModerationMethods {
  const Listing = () => mongoose.models.Listing as Model<IListingDocument>;
  const Version = () => mongoose.models.ListingVersion as Model<IListingVersionDocument>;
  const Report = () => mongoose.models.ListingReport as Model<IListingReportDocument>;
  const Job = () => mongoose.models.ListingJob as Model<IListingJobDocument>;

  /**
   * Pending versions, oldest first, on the `{tenantId, review.state, createdAt}` index. Listing
   * rows and the approved versions to diff against are read in two batched queries.
   */
  async function listReviewQueue(params: {
    limit: number;
    after?: { at: string; id: string } | null;
  }): Promise<ReviewQueuePage> {
    const after = params.after;
    const afterId = after ? toId(after.id) : null;
    const filter: Record<string, unknown> = { 'review.state': 'pending' };
    if (after && afterId) {
      const at = new Date(after.at);
      filter.$or = [{ createdAt: { $gt: at } }, { createdAt: at, _id: { $gt: afterId } }];
    }
    const fields = {
      listingId: 1,
      version: 1,
      createdAt: 1,
      changelog: 1,
      card: 1,
      capabilities: 1,
      'scan.warnings': 1,
    };
    const versions = await Version()
      .find(filter, fields)
      .sort({ createdAt: 1, _id: 1 })
      .limit(params.limit + 1)
      .lean<IListingVersionDocument[]>();
    /** Approvals that stopped before moving their listing lead the first page, so they can be finished. */
    const stalled = after
      ? []
      : await Version()
          .find(
            {
              'review.landing': true,
              'review.at': { $lt: new Date(Date.now() - LANDING_GRACE_MS) },
            },
            fields,
          )
          .sort({ createdAt: 1, _id: 1 })
          .limit(params.limit)
          .lean<IListingVersionDocument[]>();
    const page = versions.slice(0, params.limit);
    const rows = [...stalled, ...page];
    const listingIds = [...new Set(rows.map((row) => row.listingId.toString()))].map(
      (id) => new Types.ObjectId(id),
    );
    const listings = await Listing()
      .find(
        { _id: { $in: listingIds } },
        {
          kind: 1,
          slug: 1,
          state: 1,
          ownerId: 1,
          latestVersionId: 1,
          latestVersion: 1,
          'stats.reports': 1,
        },
      )
      .lean<IListingDocument[]>();
    const byId = new Map(listings.map((row) => [row._id.toString(), row]));
    const approvedIds = listings
      .map((row) => row.latestVersionId)
      .filter((id): id is Types.ObjectId => id != null);
    const approved =
      approvedIds.length === 0
        ? []
        : await Version()
            .find({ _id: { $in: approvedIds } }, { capabilities: 1 })
            .lean<IListingVersionDocument[]>();
    const approvedById = new Map(approved.map((row) => [row._id.toString(), row.capabilities]));

    /** A stalled approval whose listing already reached it only lost its marker: clear it. */
    const landed = stalled
      .filter((row) => (byId.get(row.listingId.toString())?.latestVersion ?? 0) >= row.version)
      .map((row) => row._id);
    if (landed.length > 0) {
      await Version().updateMany(
        { _id: { $in: landed }, 'review.landing': true },
        { $unset: { 'review.landing': 1 } },
      );
    }
    const cleared = new Set(landed.map((id) => id.toString()));
    const items: ReviewQueueItem[] = [];
    for (const row of rows) {
      const listing = byId.get(row.listingId.toString());
      /** Decisions refuse removed listings, so their versions are not offered. */
      if (!listing || listing.state === 'removed' || cleared.has(row._id.toString())) {
        continue;
      }
      items.push({
        versionId: row._id.toString(),
        version: row.version,
        createdAt: row.createdAt,
        changelog: row.changelog,
        card: (row as unknown as { card: TListingCard }).card,
        capabilities: row.capabilities ?? [],
        scanWarnings: row.scan?.warnings ?? [],
        listing: {
          id: listing._id.toString(),
          kind: listing.kind,
          slug: listing.slug,
          state: listing.state,
          ownerId: listing.ownerId.toString(),
          reports: listing.stats?.reports ?? 0,
        },
        approvedCapabilities: listing.latestVersionId
          ? (approvedById.get(listing.latestVersionId.toString()) ?? [])
          : [],
      });
    }
    const last = page[page.length - 1];
    const next =
      versions.length > params.limit && last?.createdAt
        ? { at: last.createdAt.toISOString(), id: last._id.toString() }
        : null;
    return { items, next };
  }

  /** Any version of a listing, in full, for a moderator deciding on it; null when unknown. */
  async function getVersionForReview(versionId: Id): Promise<VersionForReview | null> {
    const id = toId(versionId);
    if (!id) {
      return null;
    }
    const version = await Version().findById(id).lean<IListingVersionDocument>();
    if (!version) {
      return null;
    }
    const listing = await Listing()
      .findById(version.listingId, { kind: 1, slug: 1, state: 1, ownerId: 1 })
      .lean<IListingDocument>();
    if (!listing) {
      return null;
    }
    return {
      versionId: id.toString(),
      version: version.version,
      state: version.review?.state ?? 'pending',
      createdAt: version.createdAt,
      changelog: version.changelog,
      card: (version as unknown as { card: TListingCard }).card,
      payload: (version.payload ?? {}) as Record<string, unknown>,
      files: (version.files ?? []).map((file) => ({
        path: file.path,
        size: file.size,
        sha256: file.sha256,
      })),
      capabilities: version.capabilities ?? [],
      scanWarnings: version.scan?.warnings ?? [],
      listing: {
        id: listing._id.toString(),
        kind: listing.kind,
        slug: listing.slug,
        state: listing.state,
        ownerId: listing.ownerId.toString(),
      },
    };
  }

  /**
   * Live listings with at least one report, most reported first, on the
   * `{tenantId, stats.reports, _id}` index; a takedown leaves this list.
   */
  async function listReportedListings(params: {
    limit: number;
    after?: { reports: number; id: string } | null;
  }): Promise<{ items: ReportedListing[]; next: { reports: number; id: string } | null }> {
    const filter: Record<string, unknown> = {
      'stats.reports': { $gt: 0 },
      state: { $in: ['published', 'unlisted'] },
    };
    const afterId = params.after ? toId(params.after.id) : null;
    if (params.after && afterId) {
      filter.$or = [
        { 'stats.reports': { $lt: params.after.reports } },
        { 'stats.reports': params.after.reports, _id: { $gt: afterId } },
      ];
    }
    const rows = await Listing()
      .find(filter, { kind: 1, slug: 1, state: 1, ownerId: 1, card: 1, 'stats.reports': 1 })
      .sort({ 'stats.reports': -1, _id: 1 })
      .limit(params.limit + 1)
      .lean<IListingDocument[]>();
    const page = rows.slice(0, params.limit);
    const items = page.map((row) => ({
      id: row._id.toString(),
      kind: row.kind,
      slug: row.slug,
      state: row.state,
      ownerId: row.ownerId.toString(),
      card: row.card as TListingCard,
      reports: row.stats?.reports ?? 0,
    }));
    const last = items[items.length - 1];
    const next = rows.length > params.limit && last ? { reports: last.reports, id: last.id } : null;
    return { items, next };
  }

  /** A listing's open reports, newest first, with what the reporter wrote. */
  async function listListingReports(listingId: Id, limit: number): Promise<ListingReportRow[]> {
    const id = toId(listingId);
    if (!id) {
      return [];
    }
    const rows = await Report()
      .find(
        { listingId: id, state: 'open' },
        { reason: 1, note: 1, versionId: 1, createdAt: 1, updatedAt: 1 },
      )
      .sort({ updatedAt: -1, _id: -1 })
      .limit(limit)
      .lean<IListingReportDocument[]>();
    return rows.map((row) => ({
      reason: row.reason,
      note: row.note || undefined,
      versionId: row.versionId?.toString(),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));
  }

  /** A listing's versions newest first, with each review's state and the reviewer's notes. */
  async function listListingReviews(listingId: Id, limit: number): Promise<ListingReviewRow[]> {
    const id = toId(listingId);
    if (!id) {
      return [];
    }
    const rows = await Version()
      .find({ listingId: id }, { version: 1, review: 1, createdAt: 1 })
      .sort({ version: -1 })
      .limit(limit)
      .lean<IListingVersionDocument[]>();
    return rows.map((row) => ({
      versionId: row._id.toString(),
      version: row.version,
      state: row.review?.state ?? 'pending',
      notes: row.review?.notes || undefined,
      reviewedAt: row.review?.at,
      createdAt: row.createdAt,
    }));
  }

  /** A version awaiting review, or why it cannot be acted on. */
  async function getPendingVersion(versionId: Id): Promise<ModerationResult<PendingVersion>> {
    const id = toId(versionId);
    if (!id) {
      return { ok: false, code: 'not_found' };
    }
    const version = await Version()
      .findById(id, { listingId: 1, review: 1, version: 1 })
      .lean<IListingVersionDocument>();
    if (!version) {
      return { ok: false, code: 'not_found' };
    }
    const listing = await Listing()
      .findById(version.listingId, { ownerId: 1, kind: 1, card: 1, state: 1, latestVersion: 1 })
      .lean<IListingDocument>();
    if (!listing) {
      return { ok: false, code: 'not_found' };
    }
    /** Approved but never reached by its listing: an interrupted approval the moderator can finish. */
    const unfinished =
      version.review?.state === 'approved' && (listing.latestVersion ?? 0) < version.version;
    if (version.review?.state !== 'pending' && !unfinished) {
      return { ok: false, code: 'not_pending' };
    }
    if (listing.state === 'removed') {
      return { ok: false, code: 'invalid_state' };
    }
    return {
      ok: true,
      value: {
        versionId: id.toString(),
        listingId: listing._id.toString(),
        ownerId: listing.ownerId.toString(),
        name: listing.card?.name ?? '',
        kind: listing.kind,
      },
    };
  }

  /**
   * Rejects a pending version with the reviewer's notes. The version is kept for the record; a
   * listing that was never published shows as `rejected`, a published one keeps its approved
   * version and stays listed.
   */
  async function rejectListingVersion(params: {
    versionId: Id;
    reviewerId: Id;
    notes: string;
  }): Promise<ModerationResult> {
    const id = toId(params.versionId);
    if (!id) {
      return { ok: false, code: 'not_found' };
    }
    const pending = await Version()
      .findOne({ _id: id, 'review.state': 'pending' }, { listingId: 1 })
      .lean<IListingVersionDocument>();
    if (!pending) {
      return { ok: false, code: 'not_pending' };
    }
    /**
     * The listing moves first: if the request dies before the version write, the version is
     * still pending and a retried rejection finishes it. Another version still waiting keeps a
     * never-published listing in review.
     */
    const waiting = await Version().exists({
      listingId: pending.listingId,
      _id: { $ne: id },
      'review.state': 'pending',
    });
    if (!waiting) {
      await Listing().updateOne(
        { _id: pending.listingId, state: { $in: ['draft', 'pending'] } },
        { $set: { state: 'rejected' } },
      );
    }
    const version = await Version().findOneAndUpdate(
      { _id: id, 'review.state': 'pending' },
      {
        $set: {
          'review.state': 'rejected',
          'review.at': new Date(),
          'review.reviewerId': new Types.ObjectId(params.reviewerId.toString()),
          'review.notes': params.notes,
        },
      },
      { new: true, projection: { listingId: 1 } },
    );
    if (!version) {
      return { ok: false, code: 'not_pending' };
    }
    /**
     * Reconciled after the write: two rejections of the last two pending versions each saw the
     * other still pending before, and a resubmission can land between the first check and the
     * listing write. A version stored before the rejected write is seen by the check after it.
     */
    const waits = () =>
      Version().exists({ listingId: version.listingId, 'review.state': 'pending' });
    const resume = () =>
      Listing().updateOne(
        { _id: version.listingId, state: 'rejected' },
        { $set: { state: 'pending' } },
      );
    if (await waits()) {
      await resume();
      return { ok: true, value: undefined };
    }
    await Listing().updateOne(
      { _id: version.listingId, state: { $in: ['draft', 'pending'] } },
      { $set: { state: 'rejected' } },
    );
    if (await waits()) {
      await resume();
    }
    return { ok: true, value: undefined };
  }

  /**
   * Moves a listing between `published` and `unlisted`. Unlisted listings leave browse and search;
   * copies already installed keep working.
   */
  async function setListingListed(id: Id, listed: boolean): Promise<ModerationResult> {
    const listingId = toId(id);
    if (!listingId) {
      return { ok: false, code: 'not_found' };
    }
    const from = listed ? 'unlisted' : 'published';
    const to = listed ? 'published' : 'unlisted';
    /** Relisting publishes, so it needs an approved version; an unlisted draft stays unlisted. */
    const result = await Listing().updateOne(
      { _id: listingId, state: from, ...(listed && { latestVersionId: { $exists: true } }) },
      { $set: { state: to } },
    );
    if (result.matchedCount > 0) {
      return { ok: true, value: undefined };
    }
    const exists = await Listing().exists({ _id: listingId });
    return { ok: false, code: exists ? 'invalid_state' : 'not_found' };
  }

  /** Promotes a published listing to the rail at `rank` (lower first), or takes it off. */
  async function setListingPromotion(
    id: Id,
    promotion: { promoted: true; rank: number } | { promoted: false },
  ): Promise<ModerationResult> {
    const listingId = toId(id);
    if (!listingId) {
      return { ok: false, code: 'not_found' };
    }
    const result = promotion.promoted
      ? await Listing().updateOne(
          { _id: listingId, state: 'published' },
          { $set: { promoted: true, promotedRank: promotion.rank } },
        )
      : await Listing().updateOne(
          { _id: listingId },
          { $set: { promoted: false }, $unset: { promotedRank: '' } },
        );
    if (result.matchedCount > 0) {
      return { ok: true, value: undefined };
    }
    const exists = await Listing().exists({ _id: listingId });
    return { ok: false, code: exists ? 'invalid_state' : 'not_found' };
  }

  /**
   * Records one user's report. A repeat report updates the reason and note without counting
   * again, so the listing's report count is the number of distinct reporters.
   */
  async function reportListing(params: {
    listingId: Id;
    reporterId: Id;
    reason: string;
    note?: string;
  }): Promise<ModerationResult<{ created: boolean }>> {
    const listingId = toId(params.listingId);
    const reporterId = toId(params.reporterId);
    if (!listingId || !reporterId) {
      return { ok: false, code: 'not_found' };
    }
    const listing = await Listing()
      .findOne(
        { _id: listingId, state: { $in: ['published', 'unlisted'] } },
        { latestVersionId: 1 },
      )
      .lean<IListingDocument>();
    if (!listing) {
      return { ok: false, code: 'not_found' };
    }
    const result = await Report().updateOne(
      { listingId, reporterId },
      {
        /** A repeat report is about the version the user sees now. */
        $set: {
          reason: params.reason,
          note: params.note ?? '',
          state: 'open',
          ...(listing.latestVersionId ? { versionId: listing.latestVersionId } : {}),
        },
        $setOnInsert: { listingId, reporterId },
      },
      { upsert: true },
    );
    const created = result.upsertedCount > 0;
    /**
     * Recounted from the reports rather than incremented, on every report including repeats: a
     * count lost between the two writes is repaired by the next report, and the count is the
     * number of distinct reporters.
     */
    const reports = await Report().countDocuments({ listingId });
    /** `$max`: a slower recount from a concurrent report never lowers a newer, higher one. */
    await Listing().updateOne({ _id: listingId }, { $max: { 'stats.reports': reports } });
    return { ok: true, value: { created } };
  }

  /**
   * Takes a listing down: browse stops showing it at once, its promotion ends, and a takedown job
   * is queued (or re-queued) for the work that touches other resources. Pending versions are
   * rejected so nothing of it can be approved afterwards. Idempotent on a removed listing.
   */
  /**
   * Removes a listing from browse at once: state `removed`, promotion ended, pending versions
   * rejected. Idempotent; the takedown request and the job runner both call it.
   */
  async function hideListing(id: Id, reason?: string): Promise<boolean> {
    const listingId = toId(id);
    if (!listingId) {
      return false;
    }
    const now = new Date();
    /** First hide only: a later call keeps the original time and reason. */
    await Listing().updateOne(
      { _id: listingId, state: { $ne: 'removed' } },
      {
        $set: { state: 'removed', removedAt: now, removedReason: reason ?? '', promoted: false },
        $unset: { promotedRank: '' },
      },
    );
    const listing = await Listing().exists({ _id: listingId });
    if (!listing) {
      return false;
    }
    await Version().updateMany(
      { listingId, 'review.state': 'pending' },
      { $set: { 'review.state': 'rejected', 'review.at': now, 'review.notes': reason ?? '' } },
    );
    return true;
  }

  async function takedownListing(params: {
    listingId: Id;
    reason: string;
    disableCopies: boolean;
  }): Promise<ModerationResult<{ jobId: string }>> {
    const listingId = toId(params.listingId);
    if (!listingId) {
      return { ok: false, code: 'not_found' };
    }
    const now = new Date();
    if (!(await Listing().exists({ _id: listingId }))) {
      return { ok: false, code: 'not_found' };
    }
    /**
     * The job is written first: if the process stops before the listing is hidden, a retried
     * takedown finds the job already queued, and the runner hides the listing itself before its
     * first step, so no step ever runs while the listing is still live. Every write is idempotent.
     */
    /**
     * A job a worker is running keeps its claim: the takedown is noted as a rerun, which the
     * worker picks up when it finishes, instead of racing it with a reset copy.
     */
    const markRerun = () =>
      Job().findOneAndUpdate(
        { listingId, type: 'takedown', state: 'running' },
        {
          $max: { disableCopies: params.disableCopies },
          $set: { reason: params.reason, rerun: true },
        },
        { new: true, projection: { _id: 1 } },
      );
    const requeue = () =>
      Job().findOneAndUpdate(
        /** Never a running job: its worker keeps the claim and reruns when it finishes. */
        { listingId, type: 'takedown', state: { $ne: 'running' } },
        {
          /**
           * `$max` keeps "disable copies" once any takedown asked for it, in the same atomic write:
           * a later takedown without it never downgrades a security takedown.
           */
          $max: { disableCopies: params.disableCopies },
          $set: {
            state: 'pending',
            reason: params.reason,
            cursors: {},
            steps: [],
            attempts: 0,
            nextAttemptAt: now,
          },
          $unset: { leaseUntil: '', leaseOwner: '', lastError: '' },
          $setOnInsert: { listingId, type: 'takedown' },
        },
        { upsert: true, new: true, projection: { _id: 1 } },
      );
    let job = await markRerun();
    if (!job) {
      try {
        job = await requeue();
      } catch (error) {
        /** A worker claimed the job between the two writes: the upsert hit the unique index. */
        if ((error as { code?: number })?.code !== 11000) {
          throw error;
        }
        job = await markRerun();
      }
    }
    if (!job || !(await hideListing(listingId, params.reason))) {
      return { ok: false, code: 'not_found' };
    }
    return { ok: true, value: { jobId: job._id.toString() } };
  }

  /** A listing's jobs, for the moderator's view of a takedown in progress. */
  async function getListingJobs(id: Id): Promise<ListingJobView[]> {
    const listingId = toId(id);
    if (!listingId) {
      return [];
    }
    const rows = await Job()
      .find({ listingId }, { leaseOwner: 0 })
      .sort({ createdAt: -1 })
      .lean<IListingJobDocument[]>();
    return rows.map((row) => ({
      type: row.type,
      state: row.state,
      disableCopies: row.disableCopies === true,
      steps: row.steps ?? [],
      attempts: row.attempts ?? 0,
      ...(row.lastError ? { lastError: row.lastError } : {}),
      ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
    }));
  }

  /**
   * Claims one due job for `leaseMs`. Run as system work: the sweep covers every tenant, and the
   * caller processes the job inside its own tenant. A running job whose lease lapsed (its worker
   * died) is claimable again.
   */
  async function claimListingJob(owner: string, leaseMs: number): Promise<ListingJobRecord | null> {
    const now = new Date();
    const job = await Job()
      .findOneAndUpdate(
        {
          $or: [
            { state: 'pending', nextAttemptAt: { $lte: now } },
            { state: 'running', leaseUntil: { $lte: now } },
          ],
        },
        {
          $set: {
            state: 'running',
            leaseOwner: owner,
            leaseUntil: new Date(now.getTime() + leaseMs),
          },
          $inc: { attempts: 1 },
        },
        { new: true, sort: { nextAttemptAt: 1 } },
      )
      .lean<IListingJobDocument>();
    return job
      ? {
          id: job._id.toString(),
          tenantId: job.tenantId,
          listingId: job.listingId.toString(),
          disableCopies: job.disableCopies === true,
          reason: job.reason,
          cursors: job.cursors ?? {},
          steps: job.steps ?? [],
          attempts: job.attempts,
        }
      : null;
  }

  /** Saves a step's progress while the lease is held; false when the lease was lost. */
  async function saveListingJobCursor(params: {
    jobId: Id;
    owner: string;
    step: string;
    cursor?: string;
    done?: boolean;
    leaseMs: number;
  }): Promise<boolean> {
    const set: Record<string, unknown> = {
      leaseUntil: new Date(Date.now() + params.leaseMs),
      ...(params.cursor !== undefined ? { [`cursors.${params.step}`]: params.cursor } : {}),
    };
    const result = await Job().updateOne(
      { _id: params.jobId, state: 'running', leaseOwner: params.owner },
      { $set: set, ...(params.done ? { $addToSet: { steps: params.step } } : {}) },
    );
    return result.matchedCount > 0;
  }

  /**
   * Ends a claim: `done`, or back to `pending` with backoff after a failure, or `failed` once the
   * attempts are spent. Only the lease owner can end it.
   */
  async function finishListingJob(params: {
    jobId: Id;
    owner: string;
    error?: string;
    retryDelaysMs?: readonly number[];
    refund?: boolean;
  }): Promise<void> {
    const job = await Job()
      .findOne({ _id: params.jobId, leaseOwner: params.owner }, { attempts: 1 })
      /** The lease was just written: a lagging secondary would miss it. */
      .read('primary')
      .lean<IListingJobDocument>();
    if (!job) {
      return;
    }
    /** A takedown that landed during this attempt starts a fresh run, whatever the attempt did. */
    const restart = () =>
      Job().updateOne(
        { _id: params.jobId, leaseOwner: params.owner, rerun: true },
        {
          $set: {
            state: 'pending',
            steps: [],
            cursors: {},
            attempts: 0,
            nextAttemptAt: new Date(),
          },
          $unset: { leaseUntil: '', leaseOwner: '', lastError: '', rerun: '' },
        },
      );
    if (!params.error) {
      /** Done only while no rerun was asked for: a takedown landing mid-write is not lost. */
      const finished = await Job().updateOne(
        { _id: params.jobId, leaseOwner: params.owner, rerun: { $ne: true } },
        { $set: { state: 'done' }, $unset: { leaseUntil: '', leaseOwner: '', lastError: '' } },
      );
      if (finished.matchedCount === 0) {
        await restart();
      }
      return;
    }
    const delays = params.retryDelaysMs?.length
      ? params.retryDelaysMs
      : LISTING_JOB_RETRY_DELAYS_MS;
    if (params.refund) {
      await Job().updateOne(
        { _id: params.jobId, leaseOwner: params.owner },
        {
          /** Never due at once: a zero first delay would let the sweep reclaim it in a tight loop. */
          $set: {
            state: 'pending',
            nextAttemptAt: new Date(Date.now() + Math.max(delays[0] ?? 0, LOCKED_RETRY_MIN_MS)),
          },
          $inc: { attempts: -1 },
          $unset: { leaseUntil: '', leaseOwner: '' },
        },
      );
      return;
    }
    if ((await restart()).matchedCount > 0) {
      return;
    }
    const spent = job.attempts >= delays.length;
    const delay = delays[Math.min(job.attempts, delays.length) - 1] ?? 0;
    const failed = await Job().updateOne(
      { _id: params.jobId, leaseOwner: params.owner, rerun: { $ne: true } },
      {
        $set: {
          state: spent ? 'failed' : 'pending',
          lastError: params.error,
          nextAttemptAt: new Date(Date.now() + delay),
        },
        $unset: { leaseUntil: '', leaseOwner: '' },
      },
    );
    /** A takedown that landed between the two writes is still honored. */
    if (failed.matchedCount === 0) {
      await restart();
    }
  }

  /** A moderator's retry of a failed job: a fresh set of attempts, cursors kept. */
  async function retryListingJob(id: Id): Promise<ModerationResult> {
    const listingId = toId(id);
    if (!listingId) {
      return { ok: false, code: 'not_found' };
    }
    const result = await Job().updateOne(
      { listingId, state: 'failed' },
      { $set: { state: 'pending', attempts: 0, nextAttemptAt: new Date() } },
    );
    return result.matchedCount > 0
      ? { ok: true, value: undefined }
      : { ok: false, code: 'invalid_state' };
  }

  return {
    listReviewQueue,
    getPendingVersion,
    getVersionForReview,
    listReportedListings,
    listListingReports,
    listListingReviews,
    rejectListingVersion,
    setListingListed,
    setListingPromotion,
    reportListing,
    hideListing,
    takedownListing,
    getListingJobs,
    claimListingJob,
    saveListingJobCursor,
    finishListingJob,
    retryListingJob,
  };
}
