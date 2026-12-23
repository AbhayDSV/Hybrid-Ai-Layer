"use strict";

const { createTenantRepository } = require("./repositories/tenant.repository");
const { createMemberRepository } = require("./repositories/member.repository");
const { createQueryLogRepository } = require("./repositories/query-log.repository");
const { createActivityLogRepository } = require("./repositories/activity-log.repository");
const { createPendingActionRepository } = require("./repositories/pending-action.repository");

const { createCognitoDirectory } = require("./services/cognito-directory");
const { createMemberService } = require("./services/member.service");
const { createDocumentAdminService } = require("./services/document-admin.service");

const { createAssistant } = require("../assistant/assistant.service");

const { requireActiveTenant } = require("./middleware");
const { createAppRouter } = require("./routes/app.routes");
const { createAdminRouter } = require("./routes/admin.routes");
const { createPlatformRouter } = require("./routes/platform.routes");

// Builds the Cognito-authenticated application API:
//   /api/app       every member (session info, chatbot)
//   /api/admin     organization admins (documents, members, logs)
//   /api/platform  super admins (organizations, cross-tenant logs)
async function createApplicationRoutes(db, {
  cognitoAuth,
  connectionStore,
  zohoService
}) {
  if (
    !db?.collection ||
    typeof cognitoAuth !== "function" ||
    !connectionStore ||
    !zohoService
  ) {
    throw new Error("APPLICATION_ROUTES_CONFIG_INVALID");
  }

  const tenants = createTenantRepository(db);
  const members = createMemberRepository(db);
  const queryLogs = createQueryLogRepository(db);
  const activity = createActivityLogRepository(db);
  const pendingActions = createPendingActionRepository(db);

  await Promise.all([
    tenants.indexes(),
    members.indexes(),
    queryLogs.indexes(),
    activity.indexes(),
    pendingActions.indexes()
  ]);

  const memberService = createMemberService({
    members,
    directory: createCognitoDirectory(),
    activity
  });

  const assistant = createAssistant({
    connectionStore,
    zohoService,
    queryLogs,
    pendingActions
  });

  const authenticated = [cognitoAuth, requireActiveTenant(tenants)];

  return {
    authenticated,
    app: createAppRouter({ assistant, connectionStore }),
    admin: createAdminRouter({
      documentsAdmin: createDocumentAdminService(db),
      memberService,
      members,
      queryLogs,
      activity
    }),
    platform: createPlatformRouter({
      tenants,
      members,
      memberService,
      queryLogs,
      activity
    })
  };
}

module.exports = {
  createApplicationRoutes
};
