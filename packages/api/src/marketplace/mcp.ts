import { logger } from '@librechat/data-schemas';
import {
  ResourceType,
  PrincipalType,
  AccessRoleIds,
  ListingErrorCodes,
} from 'librechat-data-provider';
import type { AllMethods } from '@librechat/data-schemas';
import type { MCPOptions } from 'librechat-data-provider';
import type { AddServerResult, ParsedServerConfig } from '~/mcp/types';
import type { ApprovalCommit, ApprovedListing } from './approval';
import type { TakedownStepHandler } from './moderation/jobs';
import type { DistributedLock } from '~/cache/lock';
import { isMCPDomainNotAllowedError, MCPCommittedWriteError } from '~/mcp/errors';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createDistributedLock } from '~/cache/lock';

type Methods = Pick<
  AllMethods,
  | 'getListing'
  | 'getListingVersion'
  | 'setListingMaterialized'
  | 'setListingMaterializedVersion'
  | 'setListingVersionTools'
  | 'findMCPServerByObjectId'
  | 'findMCPServerByListingId'
  | 'findMCPServerViewerEntries'
  | 'findMCPServerViewerUserIds'
  | 'findMCPServerOAuthTokenUserIds'
  | 'orphanListingInstalls'
>;

/** The registry operations a marketplace server goes through, the same ones a user server does. */
export interface ListingMCPRegistry {
  addListingServer(
    config: MCPOptions,
    authorId: string,
    listingId: string,
    reservedServerNames?: Iterable<string>,
  ): Promise<AddServerResult>;
  inspectServerUpdate(
    serverName: string,
    config: MCPOptions,
    storageLocation: 'DB',
    userId?: string,
  ): Promise<ParsedServerConfig>;
  commitDBServerUpdate(
    serverName: string,
    parsedConfig: ParsedServerConfig,
    userId: string,
  ): Promise<unknown>;
  removeServer(serverName: string, storageLocation: 'DB', userId?: string): Promise<boolean>;
  invalidateServerAccess(serverName: string, userId: string): Promise<void>;
}

export interface ListingMCPDeps {
  db: Methods;
  getRegistry: () => ListingMCPRegistry;
  /** Moves the shared tool-catalog fence, so every replica drops its connection on next use. */
  invalidateCachedTools: (options: { userId: string; serverName: string }) => Promise<unknown>;
  /** This process's connection manager; closing a user's connection is what server deletion does. */
  getMCPManager: () =>
    | { disconnectUserConnection: (userId: string, serverName: string) => Promise<unknown> }
    | null
    | undefined;
  grantPermission: (params: {
    principalType: string;
    principalId: string;
    resourceType: string;
    resourceId: string;
    accessRoleId: string;
    grantedBy: string;
  }) => Promise<unknown>;
  deleteAclEntries: (filter: Record<string, unknown>) => Promise<unknown>;
  /**
   * The base app config: the MCP server names it defines are reserved, so a listing's server
   * never takes one, as a user server's create path reserves them.
   */
  getAppConfig?: () => Promise<{ mcpConfig?: Record<string, unknown> | null } | null | undefined>;
  /** Serializes server creation and repair per listing across replicas; in-process when omitted. */
  lock?: DistributedLock;
}

/** How long one listing's server work may hold its lock. */
const MATERIALIZE_LOCK_MS = 60_000;

/** The tool names inspection found, as `ParsedServerConfig.tools` lists them. */
function toolNames(config: ParsedServerConfig): string[] {
  return (config.tools ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
}

function notMaterialized(error: unknown): Error {
  const code = isMCPDomainNotAllowedError(error)
    ? ListingErrorCodes.HOST_UNRESOLVED
    : ListingErrorCodes.SERVER_UNAVAILABLE;
  return Object.assign(new Error('MCP server not materialized', { cause: error }), { code });
}

export interface ListingMCP {
  /**
   * `beforeApprove` for MCP listings: inspects the version (creating the server on a first
   * approval) and returns the step that moves the live server to it once the approval lands.
   */
  materialize(approved: ApprovedListing): Promise<ApprovalCommit | void>;
  /**
   * The server installs should use: when an earlier approval's commit failed, the latest
   * approved config is applied first, so a failed commit heals on next use. `behind` says that
   * repair failed and the server still runs an older approved config.
   */
  current(
    listingId: string,
  ): Promise<{ id: string; serverName: string; requiresOAuth?: boolean; behind?: boolean } | null>;
  /** The server a listing materialized, by name, or null before its first approval. */
  serverFor(
    listingId: string,
  ): Promise<{ id: string; serverName: string; requiresOAuth?: boolean } | null>;
  /** Lets one installer use the server: a USER VIEW row only the marketplace writes. */
  grant(serverId: string, serverName: string, userId: string): Promise<void>;
  /** Removes that row on uninstall and drops the installer's live connection. */
  revoke(serverId: string, serverName: string, userId: string): Promise<void>;
  /** The takedown job's `mcpServer` step. */
  takedown: TakedownStepHandler;
}

/**
 * One marketplace-owned MCP server per listing. The first approval creates it from the approved
 * payload through the registry, so it is inspected, domain-checked, sanitized and encrypted like
 * any user server, and it gets no owner; later approvals update it through the registry's update
 * path, which invalidates the read caches on every replica.
 */
export function createListingMCP(deps: ListingMCPDeps): ListingMCP {
  async function serverFor(listingId: string) {
    const listing = await deps.db.getListing(listingId);
    const server = listing?.materializedId
      ? await deps.db.findMCPServerByObjectId(listing.materializedId.toString())
      : /** A server created before its id was recorded on the listing is still the listing's. */
        await deps.db.findMCPServerByListingId(listingId);
    if (server && !listing?.materializedId) {
      await deps.db.setListingMaterialized(listingId, server._id.toString());
    }
    return server
      ? {
          id: server._id.toString(),
          serverName: server.serverName,
          /** Set by inspection when the server asks for OAuth it did not declare. */
          requiresOAuth:
            (server.config as { requiresOAuth?: boolean } | undefined)?.requiresOAuth === true,
        }
      : null;
  }

  async function fence(userIds: Iterable<string>, serverName: string): Promise<void> {
    await Promise.all(
      [...new Set(userIds)].map(async (userId) => {
        try {
          await deps.getRegistry().invalidateServerAccess(serverName, userId);
          await deps.invalidateCachedTools({ userId, serverName });
          await deps.getMCPManager()?.disconnectUserConnection(userId, serverName);
        } catch (error) {
          /** Best effort: with the grant or the server gone, no replica can open it again. */
          logger.warn('[marketplace] MCP connection fence failed', getSafeErrorMetadata(error));
        }
      }),
    );
  }

  const lock = deps.lock ?? createDistributedLock();

  /** Runs `work` holding the listing's server lock; a busy lock refuses with a retryable code. */
  async function locked<T>(listingId: string, work: () => Promise<T>): Promise<T> {
    const key = `marketplace:listing-mcp:${listingId}`;
    const token = await lock.acquire(key, MATERIALIZE_LOCK_MS);
    if (!token) {
      throw Object.assign(new Error('MCP server busy'), {
        code: ListingErrorCodes.SERVER_UNAVAILABLE,
      });
    }
    /** Inspection can take long: keep the lock alive until the work is done. */
    const heartbeat = setInterval(
      () => void lock.extend(key, token, MATERIALIZE_LOCK_MS).catch(() => false),
      Math.floor(MATERIALIZE_LOCK_MS / 3),
    );
    heartbeat.unref?.();
    try {
      return await work();
    } finally {
      clearInterval(heartbeat);
      await lock.release(key, token).catch(() => false);
    }
  }

  /**
   * Inspects the version, creating the server on a first approval (re-checked under the lock, so
   * two approvals never create two servers), and returns the step that moves the live server.
   */
  async function prepare({ listingId, versionId }: ApprovedListing): Promise<ApprovalCommit> {
    const [listing, version] = await Promise.all([
      deps.db.getListing(listingId),
      deps.db.getListingVersion(listingId, versionId),
    ]);
    if (!listing || !version) {
      throw Object.assign(new Error('listing unavailable'), {
        code: ListingErrorCodes.NOT_FOUND,
      });
    }
    const config = version.payload as unknown as MCPOptions;
    const authorId = listing.ownerId.toString();
    const registry = deps.getRegistry();
    const existing = await serverFor(listingId);
    let parsed: ParsedServerConfig;
    let created: { serverName: string; id: string } | undefined;
    try {
      if (existing) {
        /** Inspection only: installers keep the approved config until this approval lands. */
        parsed = await registry.inspectServerUpdate(existing.serverName, config, 'DB', authorId);
      } else {
        /** A first server has no grants yet, so nobody reaches it before the approval. */
        const reserved = Object.keys((await deps.getAppConfig?.())?.mcpConfig ?? {});
        const added = await registry.addListingServer(config, authorId, listingId, reserved);
        parsed = added.config;
        created = { serverName: added.serverName, id: added.config.dbId ?? '' };
        if (added.config.dbId) {
          await deps.db.setListingMaterialized(listingId, added.config.dbId);
        }
      }
    } catch (error) {
      throw notMaterialized(error);
    }
    return async () => {
      /**
       * Approval only moves the listing forward, so an older version approved after a newer
       * one is recorded but must not roll the shared server back to its config.
       */
      const current = await deps.db.getListing(listingId);
      const latest = current?.latestVersionId?.toString() === versionId;
      /**
       * The latest version's config is applied even to a server this step created: an older
       * approval may have committed its own config onto that server in the meantime.
       */
      const target =
        existing ?? (created ? { serverName: created.serverName, id: created.id } : null);
      if (target && latest) {
        try {
          await registry.commitDBServerUpdate(target.serverName, parsed, authorId);
        } catch (error) {
          throw notMaterialized(error);
        }
        /** Installers reconnect to the new config: their tool caches and live connections go. */
        const entries = await deps.db.findMCPServerViewerEntries(target.id);
        const [viewers, holders] = await Promise.all([
          deps.db.findMCPServerViewerUserIds(entries),
          deps.db.findMCPServerOAuthTokenUserIds(target.serverName),
        ]);
        await fence([...viewers, ...holders], target.serverName);
      }
      await deps.db.setListingVersionTools(versionId, toolNames(parsed));
      /** Only the latest version is recorded; an older one leaves the next use to repair the server. */
      if (latest) {
        await deps.db.setListingMaterializedVersion(listingId, version.version);
      }
    };
  }

  return {
    serverFor,

    /** Both halves hold the listing's lock, so a repair never interleaves with an approval. */
    materialize: async (approved) => {
      if (approved.kind !== 'mcpServer') {
        return undefined;
      }
      const commit = await locked(approved.listingId, () => prepare(approved));
      return () => locked(approved.listingId, commit);
    },

    async current(listingId) {
      const listing = await deps.db.getListing(listingId);
      const stale =
        listing?.materializedId != null &&
        listing.latestVersionId != null &&
        (listing.materializedVersion ?? 0) < (listing.latestVersion ?? 0);
      let behind = false;
      if (stale) {
        try {
          await locked(listingId, async () => {
            const commit = await prepare({
              listingId,
              versionId: listing.latestVersionId!.toString(),
              kind: 'mcpServer',
            });
            await commit();
          });
        } catch (error) {
          /** The previous config keeps serving; the next use tries again. */
          logger.warn('[marketplace] MCP server repair failed', getSafeErrorMetadata(error));
          behind = true;
        }
      }
      const server = await serverFor(listingId);
      return server && behind ? { ...server, behind } : server;
    },

    async grant(serverId, serverName, userId) {
      await deps.grantPermission({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.MCPSERVER,
        resourceId: serverId,
        accessRoleId: AccessRoleIds.MCPSERVER_VIEWER,
        grantedBy: userId,
      });
      await deps.getRegistry().invalidateServerAccess(serverName, userId);
    },

    async revoke(serverId, serverName, userId) {
      await deps.deleteAclEntries({
        resourceType: ResourceType.MCPSERVER,
        resourceId: serverId,
        principalType: PrincipalType.USER,
        principalId: userId,
      });
      await deps.getRegistry().invalidateServerAccess(serverName, userId);
      await fence([userId], serverName);
    },

    /**
     * Removes the server through the registry, which deletes every ACL row on it, tombstones its
     * name and invalidates the read caches on every replica. Then each installer's shared fence
     * moves and this process drops their connections, so no replica serves the server again.
     * Viewers are collected first; a rerun after the server is gone has nothing left to do.
     */
    async takedown({ listingId }) {
      const listing = await deps.db.getListing(listingId);
      if (listing?.kind !== 'mcpServer') {
        return;
      }
      const server = await serverFor(listingId);
      if (!server) {
        await deps.db.orphanListingInstalls(listingId);
        return;
      }
      const entries = await deps.db.findMCPServerViewerEntries(server.id);
      const [viewers, holders] = await Promise.all([
        deps.db.findMCPServerViewerUserIds(entries),
        deps.db.findMCPServerOAuthTokenUserIds(server.serverName),
      ]);
      try {
        await deps.getRegistry().removeServer(server.serverName, 'DB', listing.ownerId.toString());
      } catch (error) {
        if (!(error instanceof MCPCommittedWriteError)) {
          throw error;
        }
        /** The server row is gone but its ACL cleanup was not: finish it here, or a retry would find nothing. */
        await deps.deleteAclEntries({
          resourceType: ResourceType.MCPSERVER,
          resourceId: server.id,
        });
      }
      await fence([...viewers, ...holders], server.serverName);
      await deps.db.orphanListingInstalls(listingId);
    },
  };
}
