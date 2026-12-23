"use strict";

// Creates an organization (if needed) and grants a role to an
// existing Cognito user. Used to create the first super admin or
// org admin; afterwards admins manage members from the frontend.
//
// Usage:
//   node scripts/app/bootstrap-member.js \
//     --tenant-id=DSV-CORP --tenant-name="DSV Corp" \
//     --sub=<cognito sub> --email=you@company.com --role=super_admin

require("dotenv").config({ quiet: true });

const crypto = require("node:crypto");

const { connectMongoDB, closeMongoDB } = require("../../src/config/mongodb");
const { createTenantRepository } = require("../../src/app/repositories/tenant.repository");
const { createMemberRepository } = require("../../src/app/repositories/member.repository");
const { createActivityLogRepository } = require("../../src/app/repositories/activity-log.repository");
const { isRole, PLATFORM_TENANT_ID } = require("../../src/app/roles");

function parseArgs(argv) {
  const options = {};

  for (const arg of argv) {
    const match = arg.match(/^--([a-z-]+)=(.*)$/);
    if (!match) throw new Error(`INVALID_ARGUMENT: ${arg}`);
    options[match[1]] = match[2];
  }

  if (!options["tenant-id"] || !options.sub || !isRole(options.role)) {
    throw new Error(
      "Usage: --tenant-id=ID [--tenant-name=NAME] --sub=COGNITO_SUB " +
      "[--email=EMAIL] --role=user|org_admin|super_admin"
    );
  }

  if (options["tenant-id"] === PLATFORM_TENANT_ID && options.role !== "super_admin") {
    throw new Error("Only super_admin may use the platform tenant");
  }

  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const db = await connectMongoDB();

  const tenants = createTenantRepository(db);
  const members = createMemberRepository(db);
  const activity = createActivityLogRepository(db);

  await tenants.indexes();
  await members.indexes();

  const tenantId = options["tenant-id"];

  if (tenantId !== PLATFORM_TENANT_ID && !(await tenants.get(tenantId))) {
    await tenants.create({
      tenantId,
      name: options["tenant-name"] || tenantId,
      createdBy: "bootstrap"
    });

    console.log("TENANT_CREATED", { tenantId });
  }

  const member = await members.upsert({
    cognitoSub: options.sub,
    tenantId,
    email: options.email || null,
    role: options.role,
    createdBy: "bootstrap"
  });

  await activity.record({
    tenantId,
    requestId: crypto.randomUUID(),
    actor: { actorId: "bootstrap", role: "system" },
    action: "MEMBER_BOOTSTRAPPED",
    target: { cognitoSub: options.sub, email: options.email || null },
    details: { role: options.role }
  });

  console.log("MEMBER_READY", {
    tenantId: member.tenantId,
    role: member.role,
    status: member.status
  });
}

main()
  .catch(error => {
    console.error("BOOTSTRAP_FAILED", error.message);
    process.exitCode = 1;
  })
  .finally(() => closeMongoDB().catch(() => {}));
