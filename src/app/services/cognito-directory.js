"use strict";

// Finds or creates users in the Cognito user pool so admins can
// add members by email. Cognito emails new users a temporary
// password. Requires cognito-idp:AdminGetUser and
// cognito-idp:AdminCreateUser on the gateway's AWS role.

const {
  CognitoIdentityProviderClient,
  AdminGetUserCommand,
  AdminCreateUserCommand
} = require("@aws-sdk/client-cognito-identity-provider");

const EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@]{1,190}\.[A-Za-z]{2,}$/;

function readSub(attributes = []) {
  return attributes.find(attribute => attribute.Name === "sub")?.Value || null;
}

function createCognitoDirectory({
  userPoolId = process.env.COGNITO_USER_POOL_ID,
  region = process.env.COGNITO_REGION || process.env.AWS_REGION,
  client = null
} = {}) {
  if (!userPoolId) {
    throw new Error("COGNITO_CONFIG_REQUIRED");
  }

  const cognito = client || new CognitoIdentityProviderClient({
    region,
    maxAttempts: 2
  });

  async function findOrCreateUser(email) {
    if (typeof email !== "string" || !EMAIL_PATTERN.test(email.trim())) {
      throw new Error("MEMBER_EMAIL_INVALID");
    }

    const username = email.trim().toLowerCase();

    try {
      const existing = await cognito.send(new AdminGetUserCommand({
        UserPoolId: userPoolId,
        Username: username
      }));

      const sub = readSub(existing.UserAttributes);
      if (!sub) throw new Error("COGNITO_USER_INVALID");

      return { sub, email: username, created: false };
    } catch (error) {
      if (error?.name !== "UserNotFoundException") {
        throw error;
      }
    }

    const created = await cognito.send(new AdminCreateUserCommand({
      UserPoolId: userPoolId,
      Username: username,
      UserAttributes: [
        { Name: "email", Value: username },
        { Name: "email_verified", Value: "true" }
      ],
      DesiredDeliveryMediums: ["EMAIL"]
    }));

    const sub = readSub(created.User?.Attributes);
    if (!sub) throw new Error("COGNITO_USER_INVALID");

    return { sub, email: username, created: true };
  }

  return Object.freeze({ findOrCreateUser });
}

module.exports = {
  createCognitoDirectory
};
