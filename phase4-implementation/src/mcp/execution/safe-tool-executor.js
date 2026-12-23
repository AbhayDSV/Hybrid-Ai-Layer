"use strict";
function createSafeToolExecutor({connectionStore, authorizeTool, connectForIdentity, audit} = {}) {
  if (!connectionStore?.getForIdentity || !authorizeTool || !connectForIdentity || !audit) throw new Error('EXECUTOR_CONFIG_REQUIRED');
  return async function execute({identity,product,toolName,args={}}) {
    if (!identity?.authenticated) throw new Error('TRUSTED_IDENTITY_REQUIRED');
    if (process.env.MCP_ENABLED!=='true' || process.env.MCP_READ_TOOLS_ENABLED!=='true' || process.env.MCP_WRITE_TOOLS_ENABLED==='true') throw new Error('MCP_SAFE_MODE_REQUIRED');
    const connection=await connectionStore.getForIdentity(identity,product);
    if (!connection) throw new Error('ZOHO_CONNECT_REQUIRED');
    const decision=authorizeTool({authContext:identity,connection,toolName});
    if (decision.operation!=='read') throw new Error('WRITE_TOOLS_DISABLED');
    let client;
    const started=Date.now();
    try {
      // This callback MUST obtain a separately authorized per-user OAuth session.
      // Never route via the shared mcp-remote developer cache.
      client=await connectForIdentity(identity, connection);
      const allowed=await client.listTools();
      if (!allowed.tools?.some(t=>t.name===toolName)) throw new Error('TOOL_NOT_ADVERTISED');
      const result=await client.callTool({name:toolName,arguments:args});
      await audit({tenantId:identity.tenantId,actorId:identity.actorId,product,toolName,outcome:'success',latencyMs:Date.now()-started});
      return result;
    } catch(e) {
      await audit({tenantId:identity.tenantId,actorId:identity.actorId,product,toolName,outcome:'failure',errorCode:e.message,latencyMs:Date.now()-started}).catch(()=>{});
      throw e;
    } finally { await client?.close?.(); }
  };
}
module.exports={createSafeToolExecutor};
