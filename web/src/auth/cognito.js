// Cognito Hosted UI with Authorization Code + PKCE.
// Tokens are kept in sessionStorage so they end with the tab.

const config = {
  domain: import.meta.env.VITE_COGNITO_DOMAIN,
  clientId: import.meta.env.VITE_COGNITO_CLIENT_ID,
  redirectUri: import.meta.env.VITE_COGNITO_REDIRECT_URI,
  logoutUri: import.meta.env.VITE_COGNITO_LOGOUT_URI
};

const TOKENS_KEY = "hag.tokens";
const PKCE_KEY = "hag.pkce";

export function isConfigured() {
  return Boolean(config.domain && config.clientId && config.redirectUri);
}

function randomString(bytes = 32) {
  const data = crypto.getRandomValues(new Uint8Array(bytes));
  return base64Url(data);
}

function base64Url(bytes) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function challengeFor(verifier) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier)
  );
  return base64Url(new Uint8Array(digest));
}

function readStorage(key) {
  try {
    return JSON.parse(sessionStorage.getItem(key) || "null");
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage may be unavailable (private mode); the session
    // then lasts only until reload.
  }
}

export async function startLogin(returnTo = "/chat") {
  const verifier = randomString(48);
  const state = randomString(24);

  writeStorage(PKCE_KEY, { verifier, state, returnTo, createdAt: Date.now() });

  const url = new URL("/oauth2/authorize", config.domain);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("scope", "openid email");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", await challengeFor(verifier));
  url.searchParams.set("code_challenge_method", "S256");

  window.location.assign(url.toString());
}

async function requestTokens(body) {
  const response = await fetch(new URL("/oauth2/token", config.domain), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body)
  });

  if (!response.ok) {
    throw new Error("COGNITO_TOKEN_REQUEST_FAILED");
  }

  return response.json();
}

function saveTokens(data, previous = null) {
  const tokens = {
    accessToken: data.access_token,
    idToken: data.id_token || previous?.idToken || null,
    // Cognito does not return a new refresh token on refresh.
    refreshToken: data.refresh_token || previous?.refreshToken || null,
    expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000
  };

  writeStorage(TOKENS_KEY, tokens);
  return tokens;
}

export async function completeLogin(search) {
  const params = new URLSearchParams(search);
  const pending = readStorage(PKCE_KEY);
  writeStorage(PKCE_KEY, null);

  if (params.get("error")) {
    throw new Error("LOGIN_DENIED");
  }

  if (
    !pending ||
    pending.state !== params.get("state") ||
    Date.now() - pending.createdAt > 10 * 60 * 1000
  ) {
    throw new Error("LOGIN_STATE_INVALID");
  }

  const data = await requestTokens({
    grant_type: "authorization_code",
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    code: params.get("code") || "",
    code_verifier: pending.verifier
  });

  saveTokens(data);
  return pending.returnTo || "/chat";
}

let refreshing = null;

// Returns a valid access token, refreshing it shortly before expiry.
export async function getAccessToken() {
  const tokens = readStorage(TOKENS_KEY);
  if (!tokens?.accessToken) return null;

  if (tokens.expiresAt - Date.now() > 60 * 1000) {
    return tokens.accessToken;
  }

  return refreshTokens();
}

export async function refreshTokens() {
  const tokens = readStorage(TOKENS_KEY);
  if (!tokens?.refreshToken) return null;

  refreshing ??= requestTokens({
    grant_type: "refresh_token",
    client_id: config.clientId,
    refresh_token: tokens.refreshToken
  })
    .then(data => saveTokens(data, tokens).accessToken)
    .catch(() => {
      writeStorage(TOKENS_KEY, null);
      return null;
    })
    .finally(() => {
      refreshing = null;
    });

  return refreshing;
}

export function hasSession() {
  return Boolean(readStorage(TOKENS_KEY)?.accessToken);
}

export function logout() {
  writeStorage(TOKENS_KEY, null);

  if (config.logoutUri) {
    const url = new URL("/logout", config.domain);
    url.searchParams.set("client_id", config.clientId);
    url.searchParams.set("logout_uri", config.logoutUri);
    window.location.assign(url.toString());
    return;
  }

  window.location.assign("/login");
}
