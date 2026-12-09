import { logger, COUNTED_INSTALL_STATES } from '@librechat/data-schemas';
import { ListingErrorCodes, PermissionBits, getMarketplaceConfig } from 'librechat-data-provider';
import type {
  ListingErrorCode,
  TListingInstall,
  TMarketplaceConfig,
  TListingRequirement,
} from 'librechat-data-provider';
import type { AllMethods, InstallRecord } from '@librechat/data-schemas';
import type {
  InstallContext,
  InstallerRegistry,
  DependencyResult,
  MarketplaceInstaller,
} from './types';
import type { PermissionParams } from '../publish/service';
import type { DistributedLock } from '~/cache/lock';
import type { ListingReadDeps } from '../read';
import type { ServerRequest } from '~/types';
import { getSafeErrorMetadata } from '~/utils/errors';
import { InstallPendingError } from './types';

type Methods = Pick<
  AllMethods,
  | 'getInstall'
  | 'getListing'
  | 'getInstallStatus'
  | 'getInstallableListing'
  | 'beginInstall'
  | 'setInstallState'
  | 'deleteInstall'
  | 'recountListingInstalls'
>;
/** An install row with plain string ids. */
export type Row = InstallRecord;
type Principals = Parameters<Methods['getInstallableListing']>[1]['principals'];

export interface InstallServiceDeps {
  db: Methods;
  installers: InstallerRegistry;
  lock: DistributedLock;
  /** Whether the user holds all of `requiredPermission` on a resource. */
  checkPermission: (params: PermissionParams) => Promise<boolean>;
  /** Whether the user's role holds the kind's `USE` and `CREATE`. */
  canInstall: (req: ServerRequest, kind: string) => Promise<boolean>;
}

export interface InstallCaller {
  req: ServerRequest;
  user: { id: string; name?: string; tenantId?: string };
  principals: Principals;
  config: TMarketplaceConfig;
}

/** The caller's principals for the visibility of a listing, resolved when first needed. */
export const principalsOf =
  (
    getUserPrincipals: ListingReadDeps['getUserPrincipals'],
    user: { id: string; role?: string; idOnTheSource?: string | null },
  ): InstallCaller['principals'] =>
  async () =>
    (
      await getUserPrincipals({
        userId: user.id,
        role: user.role,
        idOnTheSource: user.idOnTheSource,
      })
    ).map(({ principalType, principalId }) => ({
      principalType,
      principalId: principalId == null ? undefined : String(principalId),
    }));

export type InstallResult =
  | { ok: true; value: TListingInstall }
  | { ok: false; error: { code: ListingErrorCode } };

/** Default for `marketplace.install.lockMs`. */
export const INSTALL_LOCK_MS = 60_000;
/** The lock one user's install of one listing runs under, shared by requests and the repair sweep. */
export const installLockKey = (user: { id: string; tenantId?: string }, listingId: string) =>
  `marketplace:install:${user.tenantId ?? ''}:${user.id}:${listingId.toLowerCase()}`;
/**
 * Runs `work` under the (user, listing) lock; a second run in flight gets `busy`. Installs and
 * updates write files and can outlive the lock's expiry, so it is renewed while they run.
 */
export async function withInstallLock<T>(
  lock: DistributedLock,
  key: string,
  work: () => Promise<T>,
  busy: () => Promise<T>,
  lockMs: number = INSTALL_LOCK_MS,
): Promise<T> {
  const token = await lock.acquire(key, lockMs);
  if (!token) {
    return busy();
  }
  const heartbeat = setInterval(
    () => {
      lock
        .extend(key, token, lockMs)
        .catch((error) =>
          logger.warn('[marketplace] install lock renewal failed', getSafeErrorMetadata(error)),
        );
    },
    Math.floor(lockMs / 3),
  );
  heartbeat.unref?.();
  try {
    return await work();
  } finally {
    clearInterval(heartbeat);
    await lock.release(key, token).catch(() => false);
  }
}
const fail = (code: ListingErrorCode) => ({ ok: false, error: { code } }) as const;
const counted = (state: string): boolean =>
  (COUNTED_INSTALL_STATES as readonly string[]).includes(state);
const KEPT_STATES = ['orphaned', 'disabled'];

/** What the client sees of an install row. */
export function toInstall(row: Row, version?: number, latest?: number): TListingInstall {
  const installed = row.state !== 'failed' && row.state !== 'pending';
  return {
    installed,
    state: row.state,
    targetId: row.targetId,
    ...(version !== undefined && { version }),
    ...(row.error && { error: { code: row.error.code } }),
    ...(latest !== undefined && { latestVersion: latest }),
    updateAvailable:
      installed &&
      !KEPT_STATES.includes(row.state) &&
      version !== undefined &&
      latest !== undefined &&
      latest > version,
  };
}

/** The caller's side of an install context: the request, the user, the listing and its kind. */
export type SettleContext = Omit<InstallContext, 'targetId' | 'version' | 'installDependency'> & {
  kind: string;
  /** The user's principals, for the visibility of a dependency; none means tenant-visible only. */
  principals?: InstallCaller['principals'];
};

export interface InstallService {
  install: (caller: InstallCaller, listingId: string, key: string) => Promise<InstallResult>;
  update: (caller: InstallCaller, listingId: string) => Promise<InstallResult>;
  status: (caller: InstallCaller, listingId: string) => Promise<TListingInstall>;
  uninstall: (
    caller: InstallCaller,
    listingId: string,
    options: { deleteCopy: boolean },
  ) => Promise<{ ok: true } | { ok: false; error: { code: ListingErrorCode } }>;
  /** Runs one stored install row through the state machine; the repair sweep calls it. */
  settle: (
    context: SettleContext,
    row: Row,
    version: InstallContext['version'],
  ) => Promise<Row['state']>;
}

export function createInstallService(deps: InstallServiceDeps): InstallService {
  const { db } = deps;

  /**
   * The state machine: make the copy under the row's pre-allocated id (the installer finishes
   * whatever an earlier attempt left), then `active`. A coded failure marks the row `failed` and
   * removes the copy when this attempt was the one that started it.
   */
  async function settle(
    base: SettleContext,
    row: Row,
    version: InstallContext['version'],
  ): Promise<Row['state']> {
    const installer = deps.installers.get(base.kind) as MarketplaceInstaller;
    const targetId = row.targetId;
    if (KEPT_STATES.includes(row.state)) {
      return row.state;
    }
    const target = { targetId, userId: base.user.id, listingId: row.listingId.toString() };
    const present = await installer.exists(target);
    if (present && row.state !== 'pending') {
      /** An earlier attempt may have stopped between the row turning active and the count moving. */
      if (counted(row.state)) {
        await db.recountListingInstalls(row.listingId);
      }
      return row.state;
    }
    let current = row.state;
    if (!present && current !== 'pending') {
      /** A deleted copy is rebuilt as a pending install, so a stop part way is retried or repaired whole. */
      const moved = await db.setInstallState({ id: row._id, state: 'pending', from: [current] });
      if (!moved) {
        return current;
      }
      if (counted(current)) {
        await db.recountListingInstalls(row.listingId);
      }
      current = 'pending';
    }
    const context: InstallContext = {
      ...base,
      targetId,
      version,
      installDependency: (listingId, minVersion) => dependency(base, row, listingId, minVersion),
    };
    let created: Awaited<ReturnType<typeof installer.create>>;
    try {
      created = await installer.create(context);
    } catch (error) {
      /** Not an outcome: the row stays as it is and the repair sweep tries again. */
      if (error instanceof InstallPendingError) {
        return current;
      }
      throw error;
    }
    /** A takedown that landed while the copy was being made must not leave a usable copy. */
    const outcome =
      created.ok && (await db.getListing(row.listingId))?.state === 'removed'
        ? ({ ok: false, code: ListingErrorCodes.REMOVED } as const)
        : created;
    const from = [current];
    if (!outcome.ok) {
      if (!present || current === 'pending') {
        /** A copy that cannot be removed leaves the row `pending`, so the repair sweep retries the cleanup. */
        const cleaned = await installer
          .exists(target)
          .then(async (left) => {
            if (left) {
              await installer.remove(target);
            }
          })
          .then(() => true)
          .catch((error) => {
            logger.warn('[marketplace] install cleanup failed', getSafeErrorMetadata(error));
            return false;
          });
        if (!cleaned) {
          return current;
        }
      }
      const prev = await db.setInstallState({
        id: row._id,
        state: 'failed',
        from,
        error: { code: outcome.code },
      });
      if (prev && counted(prev.state)) {
        await db.recountListingInstalls(row.listingId);
      }
      return 'failed';
    }
    const state = outcome.needsAuth ? 'needs_auth' : 'active';
    const prev = await db.setInstallState({
      id: row._id,
      state,
      from,
      versionId: version.id,
    });
    if (prev) {
      await db.recountListingInstalls(row.listingId);
    }
    return state;
  }

  const locked = <T>(
    key: string,
    lockMs: number,
    work: () => Promise<T>,
    busy: () => Promise<T>,
  ): Promise<T> => withInstallLock(deps.lock, key, work, busy, lockMs);

  /** The id is lowercased so the two spellings of one listing id share a lock. */
  const lockKey = (caller: InstallCaller, listingId: string) =>
    installLockKey(caller.user, listingId);

  /** Install rows say who made the copy, not what the user may still do to it: the ACL is read live. */
  const can = (caller: InstallCaller, row: Row, requiredPermission: number) =>
    deps.checkPermission({
      userId: caller.user.id,
      role: caller.req.user?.role,
      resourceType: row.targetType,
      resourceId: row.targetId,
      requiredPermission,
    });

  const base = (caller: InstallCaller, listingId: string, kind: string): SettleContext => ({
    req: caller.req,
    user: caller.user,
    principals: caller.principals,
    listingId,
    kind,
  });

  /** The install as the client sees it, with any fields its kind adds. */
  async function describe(row: Row, version?: number, latest?: number): Promise<TListingInstall> {
    const base = toInstall(row, version, latest);
    const installer = deps.installers.forResource(row.targetType);
    if (!base.installed || !installer?.describe) {
      return base;
    }
    const extra = await installer.describe({
      targetId: row.targetId,
      userId: row.userId,
      listingId: row.listingId,
    });
    return { ...base, ...extra };
  }

  /**
   * One dependency of a copy, installed for the same user through this service: an installed
   * dependency at or above `minVersion` is left alone, an older one is updated, a missing one is
   * installed under a key derived from the parent row, so a retry makes no second install. A
   * dependency that is hidden, too old, itself an agent (no nesting) or that fails is
   * `unavailable`, and the parent installs without it; one another request is still installing
   * is `pending`, and the parent waits for it.
   */
  async function dependency(
    parent: SettleContext,
    row: Row,
    listingId: string,
    minVersion: number,
  ): Promise<DependencyResult> {
    const caller: InstallCaller = {
      req: parent.req,
      user: parent.user,
      principals: parent.principals ?? (async () => []),
      config: getMarketplaceConfig(parent.req.config?.config?.marketplace),
    };
    const [found, before] = await Promise.all([
      db.getInstallableListing(listingId, {
        userId: caller.user.id,
        principals: caller.principals,
      }),
      db.getInstallStatus(caller.user.id, listingId),
    ]);
    let live = before.install?.state === 'active' || before.install?.state === 'needs_auth';
    if (live && before.install) {
      /** A row whose copy the user deleted is not installed: it falls through to install it again. */
      const kind = found.ok ? found.value.listing.kind : (await db.getListing(listingId))?.kind;
      const installer = kind ? deps.installers.get(kind) : undefined;
      live =
        !installer ||
        (await installer.exists({
          targetId: before.install.targetId,
          userId: caller.user.id,
          listingId,
        }));
    }
    const old = live && (before.version ?? 0) < minVersion;
    if (live && !old) {
      return outcomeOf(toInstall(before.install as Row, before.version));
    }
    const usable =
      found.ok && found.value.listing.kind !== 'agent' && found.value.version.version >= minVersion;
    if (!usable) {
      return { state: 'unavailable' };
    }
    const result = old
      ? await service.update(caller, listingId)
      : await service.install(caller, listingId, `dep:${row._id.toString()}:${listingId}`);
    if (!result.ok) {
      return { state: 'unavailable' };
    }
    return outcomeOf(result.value);
  }

  const DEPENDENCY_STATES: Record<string, DependencyResult['state']> = {
    active: 'ready',
    needs_auth: 'needs_auth',
    pending: 'pending',
  };
  const outcomeOf = (install: TListingInstall): DependencyResult => ({
    state: DEPENDENCY_STATES[install.state ?? ''] ?? 'unavailable',
    ...(install.targetId && { targetId: install.targetId }),
  });

  /** Where each dependency of a version stands for the caller, for the install dialog. */
  async function requirements(
    caller: InstallCaller,
    requires: Array<{ listingId: { toString(): string }; minVersion: number }>,
  ): Promise<TListingRequirement[]> {
    const viewer = { userId: caller.user.id, principals: caller.principals };
    return Promise.all(
      requires.map(async ({ listingId, minVersion }) => {
        const id = listingId.toString();
        const [found, status] = await Promise.all([
          db.getInstallableListing(id, viewer),
          db.getInstallStatus(caller.user.id, id),
        ]);
        const seen = found.ok
          ? { kind: found.value.listing.kind, name: found.value.listing.card.name }
          : {};
        let live = status.install?.state === 'active' || status.install?.state === 'needs_auth';
        if (live && status.install) {
          /** A row whose copy the user deleted is not installed. */
          const kind = found.ok ? found.value.listing.kind : (await db.getListing(id))?.kind;
          const installer = kind ? deps.installers.get(kind) : undefined;
          live =
            !installer ||
            (await installer.exists({
              targetId: status.install.targetId,
              userId: caller.user.id,
              listingId: id,
            }));
        }
        let state: TListingRequirement['state'] = 'unavailable';
        if (live && (status.version ?? 0) >= minVersion) {
          state = 'installed';
        } else if (found.ok && found.value.version.version >= minVersion) {
          state = 'installable';
        }
        return { listingId: id, minVersion, state, ...seen };
      }),
    );
  }

  async function view(row: Row): Promise<TListingInstall> {
    const status = await db.getInstallStatus(row.userId, row.listingId);
    return describe(status.install ?? row, status.version, status.latest?.version);
  }

  const service: InstallService = {
    settle,

    async install(caller, listingId, key) {
      const found = await db.getInstallableListing(listingId, {
        userId: caller.user.id,
        principals: caller.principals,
      });
      if (!found.ok) {
        return fail(ListingErrorCodes.NOT_FOUND);
      }
      const { listing, version } = found.value;
      const installer = deps.installers.get(listing.kind);
      if (!installer || !caller.config.kinds.includes(listing.kind)) {
        return fail(ListingErrorCodes.KIND_DISABLED);
      }
      if (!(await deps.canInstall(caller.req, listing.kind))) {
        return fail(ListingErrorCodes.FORBIDDEN);
      }
      const run = async () => {
        /** The row is read or created under the lock, so no other install of it is mid-flight. */
        const row = await db.beginInstall({
          userId: caller.user.id,
          listingId,
          versionId: version._id,
          targetType: installer.resourceType,
          idempotencyKey: key,
        });
        /** The version was resolved before the lock: a newer install that landed meanwhile is not rolled back by rebuilding its deleted copy at this one. */
        const latest =
          row.versionId === version._id.toString()
            ? found
            : await db.getInstallableListing(listingId, {
                userId: caller.user.id,
                principals: caller.principals,
              });
        if (!latest.ok) {
          return view(row);
        }
        const settled = latest.value.version;
        const files = (settled.files ?? []).map(({ path, sha256 }) => ({ path, sha256 }));
        await settle(base(caller, listingId, listing.kind), row, {
          id: settled._id.toString(),
          version: settled.version,
          payload: settled.payload,
          files,
        });
        return view(row);
      };
      /** Another request holds the lock: report the row it is working on, `pending` if not yet made. */
      const busy = async (): Promise<TListingInstall> => {
        const row = await db.getInstall(caller.user.id, listingId);
        return row ? view(row) : { installed: false, state: 'pending', updateAvailable: false };
      };
      return {
        ok: true,
        value: await locked(lockKey(caller, listingId), caller.config.install.lockMs, run, busy),
      };
    },

    async update(caller, listingId) {
      const found = await db.getInstallableListing(listingId, {
        userId: caller.user.id,
        principals: caller.principals,
      });
      if (!found.ok) {
        return fail(ListingErrorCodes.NOT_FOUND);
      }
      const { listing, version } = found.value;
      const installer = deps.installers.get(listing.kind);
      if (!installer || !caller.config.kinds.includes(listing.kind)) {
        return fail(ListingErrorCodes.KIND_DISABLED);
      }
      if (!(await deps.canInstall(caller.req, listing.kind))) {
        return fail(ListingErrorCodes.FORBIDDEN);
      }
      const run = async (): Promise<InstallResult> => {
        const row = await db.getInstall(caller.user.id, listingId);
        if (!row) {
          return fail(ListingErrorCodes.NOT_FOUND);
        }
        if (row.state !== 'active' && row.state !== 'needs_auth') {
          return fail(ListingErrorCodes.INVALID);
        }
        if (row.versionId === version._id.toString()) {
          return { ok: true, value: await view(row) };
        }
        /** The version was resolved before the lock: a newer update that landed meanwhile is not rolled back. */
        const current = (await db.getInstallStatus(row.userId, row.listingId)).version;
        if (current !== undefined && current >= version.version) {
          return { ok: true, value: await view(row) };
        }
        const target = row.targetId;
        if (
          !(await installer.exists({
            targetId: target,
            userId: caller.user.id,
            listingId: row.listingId,
          }))
        ) {
          return fail(ListingErrorCodes.NOT_FOUND);
        }
        /** Copies are the user's own: editing them needs EDIT now. A shared target has no copy. */
        if (!installer.sharedTarget && !(await can(caller, row, PermissionBits.EDIT))) {
          return fail(ListingErrorCodes.FORBIDDEN);
        }
        const files = (version.files ?? []).map(({ path, sha256 }) => ({ path, sha256 }));
        const settleBase = base(caller, listingId, listing.kind);
        const outcome = await installer
          .update({
            ...settleBase,
            targetId: target,
            installDependency: (id, min) => dependency(settleBase, row, id, min),
            version: {
              id: version._id.toString(),
              version: version.version,
              payload: version.payload,
              files,
            },
          })
          .catch((error) => {
            if (error instanceof InstallPendingError) {
              return { ok: false, code: ListingErrorCodes.INSTALL_CONFLICT } as const;
            }
            throw error;
          });
        if (!outcome.ok) {
          return fail(outcome.code as ListingErrorCode);
        }
        /**
         * The version is recorded only once every write has landed, so an update that dies midway
         * leaves the row on the old version and a retry applies the new one again. A takedown that
         * landed meanwhile is the takedown's to finish: the row is not moved to the removed version.
         */
        if ((await db.getListing(listingId))?.state === 'removed') {
          return fail(ListingErrorCodes.REMOVED);
        }
        /** An update that adds something needing the user's credentials moves an active copy on. */
        const moved = await db.setInstallState({
          id: row._id,
          state: outcome.needsAuth && row.state === 'active' ? 'needs_auth' : row.state,
          from: [row.state],
          versionId: version._id,
        });
        if (!moved) {
          return fail(ListingErrorCodes.INSTALL_CONFLICT);
        }
        return { ok: true, value: await view(row) };
      };
      return locked(lockKey(caller, listingId), caller.config.install.lockMs, run, async () =>
        fail(ListingErrorCodes.INSTALL_CONFLICT),
      );
    },

    async status(caller, listingId) {
      const [status, found] = await Promise.all([
        db.getInstallStatus(caller.user.id, listingId),
        db.getInstallableListing(listingId, {
          userId: caller.user.id,
          principals: caller.principals,
        }),
      ]);
      const needs = found.ok ? (found.value.version.requires ?? []) : [];
      const listed = needs.length > 0 ? { requirements: await requirements(caller, needs) } : {};
      if (!status.install) {
        return { installed: false, updateAvailable: false, ...listed };
      }
      const install = await describe(status.install, status.version, status.latest?.version);
      const installer = deps.installers.forResource(status.install.targetType);
      const target = { targetId: status.install.targetId, userId: caller.user.id, listingId };
      /** A deleted copy is reported as not installed, so the client offers a reinstall; the row is left as is. */
      if (install.installed && installer && !(await installer.exists(target))) {
        return { ...install, installed: false, updateAvailable: false, ...listed };
      }
      return { ...install, ...listed };
    },

    async uninstall(caller, listingId, options) {
      const run = async () => {
        const row = await db.getInstall(caller.user.id, listingId);
        if (!row) {
          /** An earlier uninstall may have deleted the row and died before the recount: a retry corrects the count. */
          await db.recountListingInstalls(listingId);
          return fail(ListingErrorCodes.NOT_FOUND);
        }
        const installer = deps.installers.forResource(row.targetType);
        const target = { targetId: row.targetId, userId: caller.user.id, listingId: row.listingId };
        /**
         * A shared target (an MCP grant) is always revoked. A copy is deleted only while the user
         * can still delete it; otherwise the install is untracked and the copy stays. A pending
         * row's copy is unfinished and has no grant to check, so it always goes.
         */
        const removes =
          installer?.sharedTarget === true ||
          row.state === 'pending' ||
          (options.deleteCopy && (await can(caller, row, PermissionBits.DELETE)));
        if (removes && installer) {
          /** A grant is revoked even when it is already gone: revoking also fences caches and connections. */
          if (installer.sharedTarget || (await installer.exists(target))) {
            await installer.remove(target);
          }
        }
        /**
         * The row goes before the recount, so a failed recount fails the request with the count
         * stale; a retry finds no row, recounts anyway, and any install or uninstall of the
         * listing recounts it too.
         */
        if (await db.deleteInstall(row._id)) {
          await db.recountListingInstalls(row.listingId);
        }
        return { ok: true } as const;
      };
      return locked(lockKey(caller, listingId), caller.config.install.lockMs, run, async () =>
        fail(ListingErrorCodes.INSTALL_CONFLICT),
      );
    },
  };
  return service;
}
