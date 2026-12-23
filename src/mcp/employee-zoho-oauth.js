
"use strict";

const crypto = require("node:crypto");

const {
  Client
} = require("@modelcontextprotocol/sdk/client/index.js");

const {
  StreamableHTTPClientTransport
} = require("@modelcontextprotocol/sdk/client/streamableHttp.js");

const {
  UnauthorizedError
} = require("@modelcontextprotocol/sdk/client/auth.js");

const {
  createVault
} = require("../auth/zoho-vault");

// ---------------------------------------------
// Configuration
// ---------------------------------------------

const MAX_AGE = 5 * 60 * 1000;
const PRODUCT = "mail";
const REQUIRED_PERMISSION = "zoho:mail:read";

// ---------------------------------------------
// Utilities
// ---------------------------------------------

function digest(value) {
  return crypto
    .createHash("sha256")
    .update(value)
    .digest("hex");
}

function random() {
  return crypto
    .randomBytes(32)
    .toString("base64url");
}

function safeHost(value) {
  const url = new URL(value);

  if (
    url.protocol !== "https:" ||
    !url.hostname.endsWith(".zohomcp.com") ||
    !/^\/mcp\/[a-zA-Z0-9_-]+\/message$/.test(
      url.pathname
    ) ||
    url.search ||
    url.hash
  ) {
    throw new Error("MCP_URL_INVALID");
  }

  return url;
}

function identityOK(identity) {
  return (
    identity?.authenticated === true &&
    typeof identity.tenantId === "string" &&
    identity.tenantId.length > 0 &&
    typeof identity.actorId === "string" &&
    identity.actorId.length > 0 &&
    Array.isArray(identity.permissions) &&
    identity.permissions.includes(
      REQUIRED_PERMISSION
    )
  );
}

function makeClient() {
  return new Client({
    name: "hybrid-ai-gateway-employee",
    version: "1.0.0"
  });
}

// ---------------------------------------------
// OAuth provider
// ---------------------------------------------

function makeProvider(callback, existing = {}, onTokensSaved = null) {
  return {
    redirectUrl: callback,

    clientMetadata: {
  client_name: "Hybrid AI Gateway Employee OAuth",
  application_type: "native",
  redirect_uris: [callback],
  grant_types: [
    "authorization_code",
    "refresh_token"
  ],
  response_types: ["code"],
  token_endpoint_auth_method: "none"
},

    registration: existing.registration,
    verifier: existing.verifier,
    authorizationState:
      existing.authorizationState,

    savedTokens: existing.tokens,
    authorizationUrl: undefined,

    state() {
      this.authorizationState = random();
      return this.authorizationState;
    },

    clientInformation() {
      return this.registration;
    },

    saveClientInformation(value) {
      this.registration = value;
    },

    tokens() {
      return this.savedTokens;
    },

    saveTokens(value) {
      this.savedTokens = value;
      if (onTokensSaved) onTokensSaved(value);
    },

    saveCodeVerifier(value) {
      this.verifier = value;
    },

    codeVerifier() {
      if (!this.verifier) {
        throw new Error("PKCE_MISSING");
      }

      return this.verifier;
    },

    redirectToAuthorization(value) {
      this.authorizationUrl = value;
    }
  };
}

// ---------------------------------------------
// Safe diagnostics
// ---------------------------------------------

function classifyOAuthError(error) {
  const name = String(
    error?.name || "UnknownError"
  );

  let category = "OAUTH_EXCHANGE_ERROR";

  if (name === "InvalidRequestError") {
    category =
      "ZOHO_INVALID_AUTHENTICATION_REQUEST";
  } else if (name === "TypeError") {
    category = "JAVASCRIPT_TYPE_ERROR";
  } else if (/timeout|abort/i.test(name)) {
    category = "OAUTH_TIMEOUT";
  } else if (
    /unauthorized/i.test(name)
  ) {
    category = "OAUTH_UNAUTHORIZED";
  }

  return {
    errorName: name,
    category,
    hasCause: Boolean(error?.cause),
    causeName:
      typeof error?.cause?.name === "string"
        ? error.cause.name
        : null
  };
}

// ---------------------------------------------
// Employee-specific Zoho OAuth service
// ---------------------------------------------


function createSafeOAuthFetch() {
  return async (input, init) => {
    // Supports string, URL and Request inputs.
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url
    );

    const isTokenRequest =
      /\/token\/?$/i.test(url.pathname);

    if (isTokenRequest) {
      let params = null;

      try {
        let body = init?.body;

        if (
          body === undefined &&
          input instanceof Request
        ) {
          body = await input.clone().text();
        }

        if (body instanceof URLSearchParams) {
          params = body;
        } else if (typeof body === "string") {
          params = new URLSearchParams(body);
        }
      } catch {
        // Diagnostic parsing must never
        // interrupt the actual OAuth request.
      }

     console.log("ZOHO_TOKEN_REQUEST", {
  method: init?.method || "POST",

  clientIdPresent:
    Boolean(params?.get("client_id")),

  codePresent:
    Boolean(params?.get("code")),

  verifierPresent:
    Boolean(params?.get("code_verifier")),

  redirectUriPresent:
    Boolean(params?.get("redirect_uri")),

  resourcePresent:
    Boolean(params?.get("resource")),

  grantType:
    params?.get("grant_type") || "not_detected",

  // NEW: Verify exact redirect URI
  redirectMatchesConfigured:
    params?.get("redirect_uri") ===
    process.env.ZOHO_MCP_CALLBACK_URL,

  // NEW: Verify exact MCP resource
  resourceMatchesConfigured:
    params?.get("resource") ===
    process.env.ZOHO_MCP_URL
});
    }

    // Preserve the exact input and options
    // supplied by the SDK.
    const response = await fetch(input, init);

  if (isTokenRequest) {
  const diagnostic = {
    status: response.status,
    success: response.ok,
    oauthError: "not_available",
    rejectionCategory: "UNKNOWN"
  };

  if (!response.ok) {
    try {
      // Read a copy; the MCP SDK still receives
      // the original response unchanged.
      const payload = await response.clone().json();

      const allowedErrors = new Set([
        "invalid_request",
        "invalid_client",
        "invalid_grant",
        "unauthorized_client",
        "invalid_scope",
        "unsupported_grant_type",
        "invalid_target"
      ]);

      if (
        typeof payload.error === "string" &&
        allowedErrors.has(payload.error)
      ) {
        diagnostic.oauthError = payload.error;
      }

      const description = String(
        payload.error_description || ""
      ).toLowerCase();

      // Log a category, never Zoho's raw error text.
      if (/redirect/.test(description)) {
        diagnostic.rejectionCategory =
          "REDIRECT_URI";
      } else if (/client/.test(description)) {
        diagnostic.rejectionCategory =
          "CLIENT_REGISTRATION";
      } else if (/code_verifier|pkce|challenge/.test(description)) {
        diagnostic.rejectionCategory =
          "PKCE";
      } else if (/resource|audience/.test(description)) {
        diagnostic.rejectionCategory =
          "RESOURCE";
      } else if (/scope/.test(description)) {
        diagnostic.rejectionCategory =
          "SCOPE";
      } else if (/authorization code|invalid code/.test(description)) {
        diagnostic.rejectionCategory =
          "AUTHORIZATION_CODE";
      } else if (
        /authentication request/.test(description)
      ) {
        diagnostic.rejectionCategory =
          "AUTHENTICATION_REQUEST";
      }
    } catch {
      diagnostic.rejectionCategory =
        "NON_JSON_RESPONSE";
    }
  }

  console.log("ZOHO_TOKEN_RESPONSE", diagnostic);
}

    return response;
  };
}



function createEmployeeZohoOAuth({
  db,
  endpointUrl,
  callbackUrl,
  encryptionKey
}) {
  if (
    !db ||
    typeof db.collection !== "function"
  ) {
    throw new Error("MCP_DATABASE_REQUIRED");
  }

  const endpoint = safeHost(endpointUrl);
  const callback = new URL(callbackUrl);

  if (
    callback.protocol !== "https:" &&
    !(
      callback.protocol === "http:" &&
      callback.hostname === "localhost"
    )
  ) {
    throw new Error("MCP_CALLBACK_INVALID");
  }

  const vault = createVault(encryptionKey);

  const attempts = db.collection(
    "mcp_zoho_oauth_attempts_v2"
  );

  const connections = db.collection(
    "mcp_zoho_connections"
  );

  // -------------------------------------------
  // Initialize MongoDB indexes
  // -------------------------------------------

  async function indexes() {
    await attempts.createIndex(
      { stateHash: 1 },
      { unique: true }
    );

    await attempts.createIndex(
      { expiresAt: 1 },
      { expireAfterSeconds: 0 }
    );

    await connections.createIndex(
      {
        tenantId: 1,
        actorId: 1,
        product: 1
      },
      { unique: true }
    );
  }

  // -------------------------------------------
  // Start Zoho authorization
  // -------------------------------------------

  async function start(identity) {
    if (!identityOK(identity)) {
      throw new Error(
        "MCP_IDENTITY_OR_PERMISSION_DENIED"
      );
    }

    const browserNonce = random();

    const provider = makeProvider(
      callback.toString()
    );

    const client = makeClient();

    const transport =
      new StreamableHTTPClientTransport(
        endpoint,
        {
          authProvider: provider
        }
      );

    try {
      let unauthorized = false;

      try {
        await client.connect(transport);
      } catch (error) {
        if (error instanceof UnauthorizedError) {
          unauthorized = true;
        } else {
          throw error;
        }
      }

      if (!unauthorized) {
        throw new Error(
          "MCP_OAUTH_NOT_REQUIRED"
        );
      }

      if (
        !provider.authorizationUrl ||
        !provider.verifier ||
        !provider.authorizationState ||
        !provider.registration?.client_id
      ) {
        throw new Error(
          "MCP_OAUTH_STATE_INCOMPLETE"
        );
      }

      const authorize = new URL(
        provider.authorizationUrl
      );

      console.log("ZOHO_AUTHORIZATION_MATCH", {
  redirectMatches:
    authorize.searchParams.get("redirect_uri") ===
    callback.toString(),

  clientIdMatches:
    authorize.searchParams.get("client_id") ===
    provider.registration.client_id,

  resourceMatches:
    authorize.searchParams.get("resource") ===
    endpoint.toString(),

  applicationType:
    provider.registration.application_type ||
    "not_returned"
});

      if (
        authorize.protocol !== "https:" ||
        authorize.hostname !== "mcp.zoho.com"
      ) {
        throw new Error(
          "MCP_AUTHORIZATION_URL_INVALID"
        );
      }

      const state =
        provider.authorizationState;

      const authData = {
        registration: provider.registration,
        verifier: provider.verifier,
        authorizationState: state
      };

      const now = Date.now();

      await attempts.insertOne({
        stateHash: digest(state),
        browserHash: digest(browserNonce),

        tenantId: identity.tenantId,
        actorId: identity.actorId,
        product: PRODUCT,

        status: "pending",

        createdAt: new Date(now),
        expiresAt: new Date(now + MAX_AGE),

        sealed: vault.seal(
          authData,
          identity.tenantId,
          identity.actorId,
          PRODUCT
        )
      });

      console.log("MCP_ZOHO_AUTH_ATTEMPT_CREATED", {
        product: PRODUCT,
        expiresInSeconds: 300
      });

      return {
        authorizationUrl: authorize.toString(),
        browserNonce,
        expiresInSeconds: 300
      };

    } finally {
      await client.close().catch(() => {});
    }
  }

  // -------------------------------------------
  // Complete Zoho OAuth callback
  // -------------------------------------------

  async function finish({
    state,
    code,
    browserNonce,
    issuer
  }) {
    if (
      typeof state !== "string" ||
      state.length < 32 ||
      typeof code !== "string" ||
      !code ||
      typeof browserNonce !== "string" ||
      browserNonce.length < 32
    ) {
      throw new Error(
        "MCP_OAUTH_CALLBACK_INVALID"
      );
    }

    // Atomic consume prevents callback replay.
    // Browser nonce binds the original session.

    const attempt =
      await attempts.findOneAndDelete({
        stateHash: digest(state),
        browserHash: digest(browserNonce),
        status: "pending",
        expiresAt: {
          $gt: new Date()
        }
      });

    if (!attempt) {
      throw new Error(
        "MCP_OAUTH_ATTEMPT_INVALID_OR_EXPIRED"
      );
    }

    const previous = vault.open(
      attempt.sealed,
      attempt.tenantId,
      attempt.actorId,
      PRODUCT
    );

    if (
      previous.authorizationState !== state
    ) {
      throw new Error(
        "MCP_OAUTH_STATE_INVALID"
      );
    }

    const provider = makeProvider(
      callback.toString(),
      previous
    );

    // Keep the standard SDK transport.
    // Do not attach the previous diagnostic fetch
    // interceptor, which introduced a TypeError.

   const transport = new StreamableHTTPClientTransport(
  endpoint,
  {
    authProvider: provider,
    fetch: createSafeOAuthFetch()
  }
);

    // -----------------------------------------
    // Safe pre-exchange diagnostics
    // -----------------------------------------

    console.log(
      "ZOHO_OAUTH_EXCHANGE_DIAGNOSTIC",
      {
        hasClientId:
          typeof provider.registration
            ?.client_id === "string",

        registeredAuthMethod:
          provider.registration
            ?.token_endpoint_auth_method ||
          "not_reported",

        clientSecretIssued:
          Boolean(
            provider.registration
              ?.client_secret
          ),

        pkceVerifierPresent:
          Boolean(provider.verifier),

        stateMatched:
          previous.authorizationState ===
          state,

        callbackProtocol:
          callback.protocol,

        issuerProvided:
          Boolean(issuer)
      }
    );

    // -----------------------------------------
    // Exchange authorization code for tokens
    // -----------------------------------------

    if (typeof code !== "string" || !code.trim()) {
  throw new Error("MCP_AUTHORIZATION_CODE_INVALID");
}

    try {
      await transport.finishAuth(code);

      console.log(
        "ZOHO_OAUTH_TOKEN_EXCHANGE_SUCCESS"
      );

    } catch (error) {
     console.error("ZOHO_OAUTH_TOKEN_EXCHANGE_FAILED", {
    errorName: error?.name || "UnknownError",
    category:
      error?.name === "InvalidRequestError"
        ? "ZOHO_INVALID_AUTHENTICATION_REQUEST"
        : "OAUTH_EXCHANGE_ERROR"
  });

  throw new Error("ZOHO_OAUTH_TOKEN_EXCHANGE_FAILED");
    }

    // -----------------------------------------
    // Verify token availability
    // -----------------------------------------

    if (
      typeof provider.savedTokens
        ?.access_token !== "string" ||
      !provider.savedTokens.access_token
    ) {
      throw new Error(
        "MCP_OAUTH_TOKEN_MISSING"
      );
    }

    // -----------------------------------------
    // Verify MCP session and tool discovery
    // -----------------------------------------

    const client = makeClient();

    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          endpoint,
          {
            authProvider: provider
          }
        )
      );

      const listed =
        await client.listTools();

      if (!Array.isArray(listed.tools)) {
        throw new Error(
          "MCP_TOOL_DISCOVERY_FAILED"
        );
      }

      console.log(
        "MCP_ZOHO_CONNECTION_VERIFIED",
        {
          product: PRODUCT,
          discoveredTools:
            listed.tools.length
        }
      );

    } finally {
      await client.close().catch(() => {});
    }

    // -----------------------------------------
    // Store encrypted employee credentials
    // -----------------------------------------

    const record = {
      tenantId: attempt.tenantId,
      actorId: attempt.actorId,
      product: PRODUCT,

      connectionId:
        crypto.randomUUID(),

      status: "authorized",

      sealed: vault.seal(
        {
          tokens: provider.savedTokens,
          registration:
            provider.registration
        },
        attempt.tenantId,
        attempt.actorId,
        PRODUCT
      ),

      updatedAt: new Date()
    };

    await connections.updateOne(
      {
        tenantId: attempt.tenantId,
        actorId: attempt.actorId,
        product: PRODUCT
      },
      {
        $set: record
      },
      {
        upsert: true
      }
    );

    console.log(
      "MCP_ZOHO_CONNECTION_STORED",
      {
        product: PRODUCT,
        status: "authorized"
      }
    );

    return {
      status: "authorized"
    };
  }

  // -------------------------------------------
  // Connect using employee-owned credentials
  // -------------------------------------------

  async function connectForIdentity(
    identity,
    connection
  ) {
    if (
      !identityOK(identity) ||
      connection?.tenantId !==
        identity.tenantId ||
      connection?.actorId !==
        identity.actorId ||
      connection?.product !== PRODUCT ||
      connection?.status !== "authorized"
    ) {
      throw new Error(
        "MCP_CONNECTION_OWNERSHIP_DENIED"
      );
    }

    const stored =
      await connections.findOne({
        tenantId: identity.tenantId,
        actorId: identity.actorId,
        product: PRODUCT,
        status: "authorized",
        connectionId:
          connection.connectionId
      });

    if (!stored?.sealed) {
      throw new Error(
        "MCP_CREDENTIALS_NOT_FOUND"
      );
    }

    const saved = vault.open(
      stored.sealed,
      identity.tenantId,
      identity.actorId,
      PRODUCT
    );

    if (
      typeof saved.tokens
        ?.access_token !== "string"
    ) {
      throw new Error(
        "MCP_STORED_TOKEN_INVALID"
      );
    }

    // Persist any refreshed tokens, including refreshes performed inside an MCP call.
    // Updates are compare-and-swap bound to this employee's connection version.
    let persistence = Promise.resolve();
    let persistenceError = null;
    let originalSealed = stored.sealed;
    const provider = makeProvider(callback.toString(), saved, (newTokens) => {
      persistence = persistence.then(async () => {
        const nextSealed = vault.seal({
          tokens: newTokens,
          registration: provider.registration
        }, identity.tenantId, identity.actorId, PRODUCT);
        const updated = await connections.updateOne({
          tenantId: identity.tenantId,
          actorId: identity.actorId,
          product: PRODUCT,
          connectionId: connection.connectionId,
          status: "authorized",
          sealed: originalSealed
        }, { $set: { sealed: nextSealed, updatedAt: new Date() } });
        if (updated.matchedCount !== 1) {
          throw new Error("MCP_TOKEN_REFRESH_CONFLICT");
        }
        originalSealed = nextSealed;
      }).catch(error => {
        persistenceError = error;
        throw error;
      });
      // The MCP SDK's saveTokens callback is synchronous; the client wrapper below
      // awaits durable persistence before delivering any successful tool response.
      persistence.catch(() => {});
    });
    const ensurePersisted = async () => {
      await persistence;
      if (persistenceError) throw persistenceError;
    };

    const client = makeClient();

    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          endpoint,
          {
            authProvider: provider
          }
        )
      );

      await ensurePersisted();
      return {
        listTools: async (...args) => {
          const result = await client.listTools(...args);
          await ensurePersisted();
          return result;
        },
        callTool: async (...args) => {
          const result = await client.callTool(...args);
          await ensurePersisted();
          return result;
        },
        close: async () => {
          try { await ensurePersisted(); }
          finally { await client.close(); }
        }
      };

    } catch (error) {
      await client.close().catch(() => {});

      console.error(
        "MCP_EMPLOYEE_CONNECTION_FAILED",
        classifyOAuthError(error)
      );

      throw new Error(
        "MCP_EMPLOYEE_CONNECTION_FAILED"
      );
    }
  }

  return Object.freeze({
    indexes,
    start,
    finish,
    connectForIdentity,
    async disconnectForIdentity(identity) {
      if (!identityOK(identity)) throw new Error("TRUSTED_IDENTITY_REQUIRED");
      const result = await connections.updateOne({
        tenantId: identity.tenantId, actorId: identity.actorId,
        product: PRODUCT, status: "authorized"
      }, { $set: { status: "disconnected", updatedAt: new Date() },
           $unset: { sealed: "" } });
      return { disconnected: result.modifiedCount === 1 };
    }
  });
}

module.exports = {
  createEmployeeZohoOAuth
};
