"use strict";
const test=require('node:test');const assert=require('node:assert/strict');
const {createCognitoMiddleware}=require('../../src/mcp/auth/cognito-auth');
function response(){return{statusCode:200,status(n){this.statusCode=n;return this},json(o){this.data=o;return this}}}
const verify=async token=>{if(token!=='valid')throw Error('bad');return{sub:'user-1',iss:'cognito'}};
const middleware=createCognitoMiddleware({verifier:{verify},resolveMembership:async sub=>sub==='user-1'?{tenantId:'tenant-1',status:'active',permissions:['zoho:mail:read']}:null});
test('valid token uses server-side tenant and permissions',async()=>{const req={headers:{authorization:'Bearer valid'},body:{tenantId:'attacker'}};const res=response();let called=false;await middleware(req,res,()=>called=true);assert.equal(called,true);assert.equal(req.mcpIdentity.tenantId,'tenant-1');assert.equal(req.mcpIdentity.actorId,'user-1')});
test('missing bearer denied',async()=>{const res=response();await middleware({headers:{}},res,()=>{});assert.equal(res.statusCode,401)});
test('invalid bearer denied',async()=>{const res=response();await middleware({headers:{authorization:'Bearer bad'}},res,()=>{});assert.equal(res.statusCode,401)});
test('inactive membership denied',async()=>{const m=createCognitoMiddleware({verifier:{verify},resolveMembership:async()=>({status:'inactive',tenantId:'tenant-1',permissions:[]})});const res=response();await m({headers:{authorization:'Bearer valid'}},res,()=>{});assert.equal(res.statusCode,403)});
