# Phase 4 secure integration starter

This package is a **tested integration scaffold**, not a finished production OAuth integration. It is designed to be copied into your existing project without overwriting existing Phase 1–3 files.

## Integrate
1. `npm install aws-jwt-verify`
2. Copy the `src/mcp` files to your project and copy new tests into `tests/phase4`.
3. `node --test tests/phase4/cognito-auth.test.js tests/phase4/safe-tool-executor.test.js`
4. In Cognito, create a User Pool and **public app client** for your browser application using Authorization Code + PKCE. Configure exact redirect/logout URLs; use access token for the API.
5. Set `COGNITO_USER_POOL_ID` and `COGNITO_CLIENT_ID` on EC2 as server environment variables (not secrets, but integrity-sensitive configuration).
6. Implement `resolveMembership(sub)` from MongoDB using a trusted database record mapping Cognito `sub` -> tenantId, status, permissions; never take tenantId from request body or unverified JWT fields. For SaaS, use membership keyed by tenant/user and server-selected active tenant.
7. Mount Cognito middleware on NEW `/api/mcp` routes, preserving existing API-key routes until migrated. Example:

```js
const {createCognitoMiddleware}=require('./src/mcp/auth/cognito-auth');
const verifyEmployee=createCognitoMiddleware({
 userPoolId:process.env.COGNITO_USER_POOL_ID,
 clientId:process.env.COGNITO_CLIENT_ID,
 resolveMembership:async(sub)=> db.collection('memberships').findOne({cognitoSub:sub}, {projection:{_id:0,tenantId:1,status:1,permissions:1}})
});
app.get('/api/mcp/whoami', verifyEmployee, (req,res)=>res.json({tenantId:req.mcpIdentity.tenantId,actorId:req.mcpIdentity.actorId}));
```

8. `createConnectionStore(db.collection('zoho_connections'))` reads user-bound metadata. It **cannot create/authorize** records; only a verified Zoho OAuth callback should do this.
9. Wire `createSafeToolExecutor` to the project's existing `authorizeZohoTool` policy **and** a `connectForIdentity` implementation that safely stores per-user OAuth tokens and completes OAuth authorization. **The `connectForIdentity` function is intentionally not implemented** because this requires verified app URLs, OAuth client registration, callback and token encryption configuration. Never substitute the shared `mcp-remote` cache.
10. Do not enable tool flags until end-to-end OAuth/tenant boundary tests pass. Never expose the secret Zoho MCP URL to the browser.

## Production release blockers
- Cognito login UI and user-pool/client creation in AWS (not automated by this package)
- Verified membership enrollment/admin workflow
- Full Zoho MCP OAuth client implementation with PKCE, state/issuer verification, encrypted per-user credentials and refresh, reconnect and revocation
- Real MCP session isolation tests for two employees + rate limits, timeouts, args-schema validation and sensitive-result filtering
- Durable audit backend and secure logging policy
- CRM/Desk/Projects allowlist review and tests
- Keep `MCP_WRITE_TOOLS_ENABLED=false`; human approval before writes

## Notes
- `mcp-remote` is not appropriate as a shared multi-user OAuth store.
- Zoho's Authorization on Demand and the gateway's Cognito identity are separate identity domains.
- No OAuth tokens should be passed to an LLM.
