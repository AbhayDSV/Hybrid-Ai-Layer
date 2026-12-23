"use strict";

// Generic access to every tool the organization's Zoho MCP server
// exposes (Mail, CRM, Desk, Calendar, ...). Nothing here is specific
// to one Zoho app: tools are discovered from the server, and Zoho's
// own tool annotations decide which ones are read-only.

const CATALOG_TTL_MS = 10 * 60 * 1000;
const MAX_RESULT_CHARS = 6000;

const catalogCache = new Map();
const mailAccountCache = new Map();

// Zoho marks safe tools with readOnlyHint. Anything not explicitly
// read-only is treated as a change that needs user confirmation.
function isReadOnly(tool) {
  return tool?.annotations?.readOnlyHint === true;
}

// "ZohoMail_listEmails" -> "Mail", "ZohoCRM_getRecords" -> "CRM"
function appOf(toolName) {
  const prefix = String(toolName).split("_")[0];
  return prefix.replace(/^Zoho/, "") || "Zoho";
}

function properties(schema) {
  return schema && typeof schema === "object" && schema.properties
    ? schema.properties
    : {};
}

// Fills required arguments that the schema gives a default for,
// e.g. listEmails' mandatory "fields" parameter.
function fillRequiredDefaults(schema, args) {
  const result = { ...(args || {}) };

  for (const [key, child] of Object.entries(properties(schema))) {
    const required = (schema.required || []).includes(key);

    if (child?.type === "object" || child?.properties) {
      if (required || result[key] !== undefined) {
        result[key] = fillRequiredDefaults(child, result[key]);
      }
    } else if (required && result[key] === undefined && child?.default !== undefined) {
      result[key] = child.default;
    }
  }

  return result;
}

// Returns the dotted paths of required arguments that are missing.
function missingRequired(schema, args, prefix = "") {
  const missing = [];

  for (const key of schema?.required || []) {
    const child = properties(schema)[key];
    const value = args?.[key];
    const path = `${prefix}${key}`;

    if (value === undefined || value === null || value === "") {
      missing.push(path);
    } else if (child?.properties) {
      missing.push(...missingRequired(child, value, `${path}.`));
    }
  }

  return missing;
}

// Compact, model-friendly description of a tool's arguments.
function describeArguments(schema, prefix = "", lines = []) {
  for (const [key, child] of Object.entries(properties(schema))) {
    if (lines.length >= 40) break;

    const path = `${prefix}${key}`;
    const required = (schema.required || []).includes(key);

    if (child?.properties) {
      describeArguments(child, `${path}.`, lines);
      continue;
    }

    const details = [
      child?.type || "any",
      required ? "required" : "optional",
      child?.enum ? `one of ${child.enum.join("|")}` : null,
      child?.default !== undefined ? `default ${JSON.stringify(child.default)}` : null
    ].filter(Boolean).join(", ");

    const description = String(child?.description || "").replace(/\s+/g, " ").slice(0, 140);
    lines.push(`- ${path} (${details})${description ? `: ${description}` : ""}`);
  }

  return lines;
}

// Zoho CRM returns only the fields requested, and models tend to ask
// for just "id". Always include the fields people expect per module.
const CRM_DEFAULT_FIELDS = {
  Deals: ["Deal_Name", "Amount", "Stage", "Closing_Date", "Account_Name", "Contact_Name", "Owner", "Probability"],
  Leads: ["First_Name", "Last_Name", "Company", "Email", "Phone", "Lead_Status", "Lead_Source", "Owner"],
  Contacts: ["First_Name", "Last_Name", "Email", "Phone", "Account_Name", "Title", "Owner"],
  Accounts: ["Account_Name", "Phone", "Website", "Industry", "Billing_City", "Owner"],
  Tasks: ["Subject", "Due_Date", "Status", "Priority", "What_Id", "Owner"],
  Calls: ["Subject", "Call_Type", "Call_Start_Time", "Call_Duration", "Owner"],
  Products: ["Product_Name", "Product_Code", "Unit_Price", "Qty_in_Stock"],
  Quotes: ["Subject", "Quote_Stage", "Grand_Total", "Account_Name", "Owner"],
  Invoices: ["Subject", "Status", "Grand_Total", "Invoice_Date", "Account_Name"],
  Cases: ["Subject", "Status", "Priority", "Case_Origin", "Owner"]
};

// "ZohoCRM_getDealsRecords" -> "Deals"
function crmModuleOf(toolName) {
  const match = String(toolName).match(/^ZohoCRM_[a-z]+([A-Z][A-Za-z]*?)(Records?|Record)?$/);
  const module = match?.[1];
  if (!module) return null;
  if (CRM_DEFAULT_FIELDS[module]) return module;
  // Singular names such as getLeadRecord.
  return CRM_DEFAULT_FIELDS[`${module}s`] ? `${module}s` : null;
}

function withCrmFields(tool, args) {
  const module = crmModuleOf(tool.name);
  const fieldsSchema = properties(properties(tool.inputSchema).query_params).fields;

  if (!module || !fieldsSchema) return args;

  const requested = String(args?.query_params?.fields || "")
    .split(",")
    .map(field => field.trim())
    .filter(Boolean);

  const fields = [...new Set(["id", ...CRM_DEFAULT_FIELDS[module], ...requested])].slice(0, 50);

  return {
    ...args,
    query_params: { ...(args.query_params || {}), fields: fields.join(",") }
  };
}

// Turns an MCP tool result into bounded text for the model.
function resultText(result) {
  let payload = result?.structuredContent;

  if (payload === undefined) {
    payload = (result?.content || [])
      .filter(item => item.type === "text")
      .map(item => item.text)
      .join("\n");
  }

  if (payload && typeof payload === "object") {
    // HTTP headers are noise for the model.
    const { headers, ...rest } = payload;
    payload = rest;
  }

  const text = typeof payload === "string" ? payload : JSON.stringify(payload);
  return text.length > MAX_RESULT_CHARS
    ? `${text.slice(0, MAX_RESULT_CHARS)}…[truncated]`
    : text;
}

// Finds the main list of records in a Zoho result (CRM records,
// emails, tickets...) so the UI can show real data even when the
// model's summary is weak. Keeps a bounded set of simple fields.
function extractRecords(result, { maxRecords = 10, maxFields = 8 } = {}) {
  const queue = [{ value: result?.structuredContent, depth: 0 }];

  while (queue.length) {
    const { value, depth } = queue.shift();

    if (Array.isArray(value)) {
      const objects = value.filter(item => item && typeof item === "object" && !Array.isArray(item));
      if (objects.length === 0) continue;

      return objects.slice(0, maxRecords).map(item => {
        const row = {};

        for (const [key, field] of Object.entries(item)) {
          if (Object.keys(row).length >= maxFields) break;
          if (key.startsWith("$")) continue;

          if (field === null || ["string", "number", "boolean"].includes(typeof field)) {
            row[key] = field;
          } else if (field && typeof field === "object" && typeof field.name === "string") {
            // Lookup fields such as Account_Name: { id, name }.
            row[key] = field.name;
          }
        }

        return row;
      }).filter(row => Object.keys(row).length > 0);
    }

    if (value && typeof value === "object" && depth < 3) {
      for (const [key, child] of Object.entries(value)) {
        if (key !== "headers") queue.push({ value: child, depth: depth + 1 });
      }
    }
  }

  return [];
}

function toolFailed(result) {
  if (result?.isError === true) return true;

  const status = result?.structuredContent?.status;
  return status === "failure" || status === "error";
}

async function openZohoToolSession({ identity, connection, zohoService }) {
  const client = await zohoService.connectForIdentity(identity, connection);
  const cacheKey = `${identity.tenantId}:${identity.actorId}`;

  async function tools() {
    const cached = catalogCache.get(cacheKey);

    if (cached && cached.expiresAt > Date.now()) {
      return cached.tools;
    }

    const response = await client.listTools();

    const list = (response.tools || []).map(tool => ({
      name: tool.name,
      app: appOf(tool.name),
      description: String(tool.description || "").replace(/\s+/g, " ").trim(),
      inputSchema: tool.inputSchema || { type: "object", properties: {} },
      readOnly: isReadOnly(tool)
    }));

    catalogCache.set(cacheKey, { tools: list, expiresAt: Date.now() + CATALOG_TTL_MS });
    return list;
  }

  async function call(name, args) {
    return client.callTool({ name, arguments: args });
  }

  // Many Zoho Mail tools need the user's accountId and sender
  // address. Resolve the signed-in user's default account instead
  // of trusting the model.
  async function defaultMailAccount() {
    const cached = mailAccountCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.account;

    const result = await call("ZohoMail_getMailAccounts", {});
    const accounts = result?.structuredContent?.data?.data;

    if (!Array.isArray(accounts)) return null;

    const usable = accounts.filter(account =>
      account?.enabled !== false && account?.mailboxStatus !== "disabled"
    );
    const found = usable.find(item => item.isDefaultAccount) || usable[0];

    const account = found?.accountId
      ? {
          accountId: String(found.accountId),
          email: found.primaryEmailAddress || found.mailboxAddress || null
        }
      : null;

    mailAccountCache.set(cacheKey, { account, expiresAt: Date.now() + CATALOG_TTL_MS });
    return account;
  }

  async function prepareArguments(tool, args) {
    let prepared = fillRequiredDefaults(tool.inputSchema, args);

    if (tool.app === "CRM") {
      return withCrmFields(tool, prepared);
    }

    if (tool.app !== "Mail") {
      return prepared;
    }

    const schema = properties(tool.inputSchema);
    const needsAccount = Boolean(properties(schema.path_variables).accountId);
    const needsSender = Boolean(properties(schema.body).fromAddress);

    if (!needsAccount && !needsSender) {
      return prepared;
    }

    const account = await defaultMailAccount();
    if (!account) return prepared;

    if (needsAccount) {
      prepared = {
        ...prepared,
        path_variables: { ...(prepared.path_variables || {}), accountId: account.accountId }
      };
    }

    // Mail is always sent from the user's own address.
    if (needsSender && account.email) {
      prepared = {
        ...prepared,
        body: { ...(prepared.body || {}), fromAddress: account.email }
      };
    }

    return prepared;
  }

  async function close() {
    await client.close?.().catch(() => {});
  }

  return Object.freeze({ tools, call, prepareArguments, close });
}

function clearToolCaches() {
  catalogCache.clear();
  mailAccountCache.clear();
}

module.exports = {
  openZohoToolSession,
  isReadOnly,
  appOf,
  fillRequiredDefaults,
  missingRequired,
  describeArguments,
  resultText,
  toolFailed,
  extractRecords,
  crmModuleOf,
  withCrmFields,
  clearToolCaches
};
