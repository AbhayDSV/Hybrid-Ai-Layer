"use strict";
function createCognitoMiddleware({ userPoolId, clientId, resolveMembership, verifier } = {}) {
  if (!verifier && (!userPoolId || !clientId)) throw new Error('COGNITO_CONFIG_REQUIRED');
  if (typeof resolveMembership !== 'function') throw new Error('MEMBERSHIP_RESOLVER_REQUIRED');
  const tokenVerifier = verifier || require('aws-jwt-verify').CognitoJwtVerifier.create({ userPoolId, clientId, tokenUse: 'access' });
  return async function cognitoAuth(req, res, next) {
    try {
      const header = req.headers.authorization;
      if (typeof header !== 'string' || !/^Bearer [^\s]+$/.test(header)) return res.status(401).json({error:'AUTH_REQUIRED'});
      const claims = await tokenVerifier.verify(header.slice(7));
      if (!claims.sub || typeof claims.sub !== 'string') return res.status(401).json({error:'INVALID_IDENTITY'});
      // Tenant and permissions are read from a trusted server-side membership store.
      const membership = await resolveMembership(claims.sub);
      if (!membership || membership.status !== 'active' || typeof membership.tenantId !== 'string' || !membership.tenantId || !Array.isArray(membership.permissions)) {
        return res.status(403).json({error:'MEMBERSHIP_DENIED'});
      }
      req.mcpIdentity = Object.freeze({ tenantId:membership.tenantId, actorId:claims.sub, permissions:Object.freeze([...membership.permissions]), role:membership.role || 'user', email:membership.email || null, authenticated:true, issuer:claims.iss });
      next();
    } catch (error) {
      // A valid token without an organization membership is a 403, so the
      // frontend can show "no access" instead of looping back to login.
      if (/^MCP_MEMBERSHIP_/.test(String(error?.message))) return res.status(403).json({error:'MEMBERSHIP_DENIED'});
      return res.status(401).json({error:'INVALID_ACCESS_TOKEN'});
    }
  };
}
module.exports = {createCognitoMiddleware};
