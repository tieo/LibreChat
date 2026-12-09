const { CacheKeys } = require('librechat-data-provider');
const {
  createInstallerRegistry,
  createPromptInstaller,
  createSkillInstaller,
  createSkillFileRemover,
  createPromptCacheHooks,
  createSkillCacheHooks,
} = require('@librechat/api');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { getSkillManagementFileSaver } = require('~/server/services/Endpoints/agents/skillDeps');
const { grantPermission } = require('~/server/services/PermissionService');
const { deleteSkillById } = require('~/server/services/Skills/deletion');
const { getLogStores } = require('~/cache');
const db = require('~/models');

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
]);

module.exports = { installers };
