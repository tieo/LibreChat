const { CacheKeys } = require('librechat-data-provider');
const {
  createListingMCP,
  createSkillInstaller,
  createPromptInstaller,
  createInstallerRegistry,
  createMCPServerInstaller,
  createSkillFileRemover,
  createPromptCacheHooks,
  createSkillCacheHooks,
} = require('@librechat/api');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { getSkillManagementFileSaver } = require('~/server/services/Endpoints/agents/skillDeps');
const { grantPermission, checkPermission } = require('~/server/services/PermissionService');
const { getMCPManager, getMCPServersRegistry } = require('~/config');
const { invalidateCachedTools, getAppConfig } = require('~/server/services/Config');
const { deleteSkillById } = require('~/server/services/Skills/deletion');
const { getLogStores } = require('~/cache');
const { distributedLock } = require('~/cache/distributedLock');
const db = require('~/models');

/** The marketplace-owned MCP servers: materialized on approval, removed by a takedown. */
const listingMCP = createListingMCP({
  db,
  getRegistry: getMCPServersRegistry,
  getMCPManager,
  invalidateCachedTools,
  grantPermission,
  deleteAclEntries: db.deleteAclEntries,
  lock: distributedLock,
  getAppConfig,
});

/** The Marketplace v2 installer for each kind, shared by the install routes and the repair sweep. */
const installers = createInstallerRegistry([
  createPromptInstaller({
    ...db,
    grantPermission,
    ...createPromptCacheHooks(getLogStores(CacheKeys.AGENT_LINKED_INSTRUCTIONS)),
  }),
  createSkillInstaller({
    ...db,
    grantPermission,
    deleteSkill: deleteSkillById,
    saveSkillFile: getSkillManagementFileSaver(),
    removeSkillFile: createSkillFileRemover({ getStrategyFunctions, ...db }),
    ...createSkillCacheHooks(getLogStores(CacheKeys.AUTH_USER_DOC)),
  }),
  createMCPServerInstaller({ listingMCP, checkPermission }),
]);

module.exports = { installers, listingMCP };
