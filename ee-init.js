const fs = require('fs');
const path = require('path');
const { OAuth2Client } = require('google-auth-library');
const ee = require('@google/earthengine');

const TOKEN_FILE =
  process.env.GEE_TOKEN_FILE || path.join(__dirname, '.gee-oauth.json');

const SCOPES = [
  'https://www.googleapis.com/auth/earthengine',
  'https://www.googleapis.com/auth/devstorage.read_only'
];

let cachedTokens = {
  access_token: null,
  refresh_token: null,
  expiry_date: 0
};
let initialized = false;
let initPromise = null;

function getRequiredEnv(name) {
  const value = process.env[name];
  if (!value || !String(value).trim()) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return String(value).trim();
}

function createOAuthClient() {
  const clientId = getRequiredEnv('GOOGLE_CLIENT_ID');
  const clientSecret = getRequiredEnv('GOOGLE_CLIENT_SECRET');
  const redirectUri =
    process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3000/auth/gee/callback';

  return new OAuth2Client(clientId, clientSecret, redirectUri);
}

function loadTokensFromDisk() {
  if (!fs.existsSync(TOKEN_FILE)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
    cachedTokens = {
      access_token: raw.access_token || null,
      refresh_token: raw.refresh_token || null,
      expiry_date: Number(raw.expiry_date) || 0
    };
    return cachedTokens;
  } catch {
    return null;
  }
}

function saveTokensToDisk(tokens) {
  const next = {
    access_token: tokens.access_token ?? cachedTokens.access_token ?? null,
    refresh_token: tokens.refresh_token ?? cachedTokens.refresh_token ?? null,
    expiry_date: Number(tokens.expiry_date) || cachedTokens.expiry_date || 0
  };
  cachedTokens = next;
  fs.writeFileSync(TOKEN_FILE, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

function seedRefreshTokenFromEnv() {
  const envToken = process.env.GEE_OAUTH_REFRESH_TOKEN;
  if (!envToken || !String(envToken).trim()) return false;
  const existing = loadTokensFromDisk() || {};
  saveTokensToDisk({
    ...existing,
    refresh_token: String(envToken).trim()
  });
  return true;
}

function getAuthUrl() {
  const client = createOAuthClient();
  return client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: SCOPES
  });
}

async function exchangeCodeForTokens(code) {
  const client = createOAuthClient();
  const { tokens } = await client.getToken(code);
  const existing = loadTokensFromDisk() || {};
  const saved = saveTokensToDisk({
    ...existing,
    ...tokens,
    refresh_token: tokens.refresh_token || existing.refresh_token || null
  });

  if (!saved.refresh_token) {
    throw new Error(
      'Google did not return a refresh_token. Revoke app access in your Google Account and retry /auth/gee.'
    );
  }

  initialized = false;
  initPromise = null;
  return saved;
}

function hasRefreshToken() {
  seedRefreshTokenFromEnv();
  const tokens = loadTokensFromDisk();
  return Boolean(tokens && tokens.refresh_token);
}

async function getAccessToken({ forceRefresh = false } = {}) {
  seedRefreshTokenFromEnv();
  const diskTokens = loadTokensFromDisk();
  const now = Date.now();

  if (
    !forceRefresh &&
    diskTokens &&
    diskTokens.access_token &&
    diskTokens.expiry_date > now + 60_000
  ) {
    return diskTokens.access_token;
  }

  const refreshToken = diskTokens?.refresh_token;
  if (!refreshToken) {
    throw new Error(
      `No saved OAuth refresh_token in ${TOKEN_FILE}. Seed it once via /auth/gee (or GEE_OAUTH_REFRESH_TOKEN env).`
    );
  }

  const client = createOAuthClient();
  client.setCredentials({ refresh_token: refreshToken });
  const { credentials } = await client.refreshAccessToken();

  const saved = saveTokensToDisk({
    access_token: credentials.access_token || diskTokens.access_token,
    refresh_token: credentials.refresh_token || refreshToken,
    expiry_date: credentials.expiry_date || now + 55 * 60_000
  });

  return saved.access_token;
}

async function initEarthEngine({ forceRefresh = false } = {}) {
  if (initialized && !forceRefresh) return;
  if (initPromise && !forceRefresh) return initPromise;

  initPromise = (async () => {
    const accessToken = await getAccessToken({ forceRefresh });
    const project = process.env.GEE_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || null;
    const expiresInSeconds = 3599;

    // Node.js equivalent: inject the OAuth bearer token without loading browser gapi/DOM scripts
    ee.data.setAuthToken(
      process.env.GOOGLE_CLIENT_ID || null,
      'Bearer',
      accessToken,
      expiresInSeconds,
      SCOPES,
      undefined,
      false
    );

    await new Promise((resolve, reject) => {
      ee.initialize(
        null,
        null,
        () => resolve(),
        (err) => reject(new Error(err?.message || String(err))),
        null,
        project
      );
    });

    initialized = true;
  })().finally(() => {
    initPromise = null;
  });

  return initPromise;
}

module.exports = {
  TOKEN_FILE,
  getAuthUrl,
  exchangeCodeForTokens,
  hasRefreshToken,
  getAccessToken,
  initEarthEngine
};
