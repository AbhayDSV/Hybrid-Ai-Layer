"use strict";
const crypto = require("node:crypto");
function createVault(base64Key = process.env.MCP_TOKEN_ENCRYPTION_KEY) {
  const key = Buffer.from(base64Key || "", "base64");
  if (key.length !== 32) throw new Error("MCP_ENCRYPTION_KEY_INVALID");
  const aadFor = (tenantId, actorId, product) => Buffer.from(JSON.stringify([tenantId, actorId, product]));
  return Object.freeze({
    seal(data, tenantId, actorId, product) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(aadFor(tenantId, actorId, product));
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(data), "utf8"), cipher.final()]);
      return {v: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: ciphertext.toString("base64")};
    },
    open(blob, tenantId, actorId, product) {
      if (blob?.v !== 1) throw new Error("MCP_CREDENTIAL_FORMAT_INVALID");
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(blob.iv, "base64"));
      decipher.setAAD(aadFor(tenantId, actorId, product));
      decipher.setAuthTag(Buffer.from(blob.tag, "base64"));
      return JSON.parse(Buffer.concat([decipher.update(Buffer.from(blob.data,"base64")), decipher.final()]).toString("utf8"));
    }
  });
}
module.exports = {createVault};
