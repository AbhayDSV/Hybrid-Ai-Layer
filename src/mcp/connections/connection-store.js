"use strict";
function createConnectionStore(collection) {
  if (!collection || typeof collection.findOne !== 'function') throw new Error('COLLECTION_REQUIRED');
  return Object.freeze({
    async getForIdentity(identity, product) {
      if (!identity?.authenticated || !identity.tenantId || !identity.actorId) throw new Error('TRUSTED_IDENTITY_REQUIRED');
      if (!['mail','crm','desk','projects'].includes(product)) throw new Error('INVALID_PRODUCT');
      return collection.findOne({ tenantId:identity.tenantId, actorId:identity.actorId, product, status:'authorized' },{projection:{_id:0,tenantId:1,actorId:1,product:1,status:1,connectionId:1}});
    },
    // This function deliberately does NOT mark connections 'authorized'. Only a verified
    // Zoho OAuth callback may do that after state and account binding checks.
  });
}
module.exports={createConnectionStore};
