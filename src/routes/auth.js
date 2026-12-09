const express = require("express");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const db = require("../db");
const { id } = require("../utils/ids");
const { sign } = require("../utils/jwt");
const { isValidEthAddress } = require("../utils/payout");

const router = express.Router();

function creatorPublic(row) {
  return {
    id: row.id, name: row.name, email: row.email, authProvider: row.auth_provider,
    walletAddress: row.wallet_address, totalEarned: row.total_earned,
    socials: { twitter: row.social_twitter, tiktok: row.social_tiktok, instagram: row.social_instagram, youtube: row.social_youtube },
  };
}
function projectPublic(row) {
  return { id: row.id, name: row.name, email: row.email, authProvider: row.auth_provider };
}

/* ---------------------------------------------------------
   Email + password signup / login. Creators must provide a real-looking
   ETH wallet address at signup — that's where campaign payments go.
--------------------------------------------------------- */
router.post("/signup", async (req, res) => {
  const { role, name, email, password, walletAddress } = req.body || {};
  if (!["creator", "project"].includes(role)) return res.status(400).json({ error: "role must be 'creator' or 'project'." });
  if (!String(name || "").trim() || !String(email || "").trim() || !password) return res.status(400).json({ error: "name, email and password are required." });
  if (password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters." });
  if (role === "creator" && !isValidEthAddress(walletAddress)) {
    return res.status(400).json({ error: "A valid ETH wallet address (0x followed by 40 hex characters) is required to sign up as a creator." });
  }

  const emailLower = String(email).trim().toLowerCase();
  const existing = db.findCreatorByEmail(emailLower) || db.findProjectByEmail(emailLower);
  if (existing) return res.status(409).json({ error: "An account with that email already exists." });

  const hash = await bcrypt.hash(password, 12);
  const newId = id(role === "creator" ? "cr" : "pr");
  const now = Date.now();

  if (role === "creator") {
    db.insertCreator({ id: newId, name: String(name).trim(), email: emailLower, passwordHash: hash, authProvider: "password", walletAddress: walletAddress.trim(), createdAt: now });
  } else {
    db.insertProject({ id: newId, name: String(name).trim(), email: emailLower, passwordHash: hash, authProvider: "password", createdAt: now });
  }

  const token = sign({ role, id: newId });
  res.status(201).json({ token, role, id: newId });
});

router.post("/login", async (req, res) => {
  const { role, email, password } = req.body || {};
  const emailLower = String(email || "").trim().toLowerCase();

  if (role) {
    if (!["creator", "project"].includes(role)) return res.status(400).json({ error: "role must be 'creator' or 'project'." });
  }

  const candidates = role
    ? [[role, role === "creator" ? db.findCreatorByEmail(emailLower) : db.findProjectByEmail(emailLower)]]
    : [["creator", db.findCreatorByEmail(emailLower)], ["project", db.findProjectByEmail(emailLower)]];

  for (const [candidateRole, row] of candidates) {
    if (!row || !row.password_hash) continue;
    const ok = await bcrypt.compare(password || "", row.password_hash);
    if (!ok) continue;
    const token = sign({ role: candidateRole, id: row.id });
    return res.json({ token, role: candidateRole, id: row.id, profile: candidateRole === "creator" ? creatorPublic(row) : projectPublic(row) });
  }

  return res.status(401).json({ error: "Invalid email or password." });
});

/* ---------------------------------------------------------
   Admin login — real credential check, not hardcoded in
   client-visible code. Configure ADMIN_EMAIL / ADMIN_PASSWORD
   in .env; the password is bcrypt-hashed on first boot and
   never stored or compared in plaintext.
--------------------------------------------------------- */
router.post("/admin-login", async (req, res) => {
  const { email, password } = req.body || {};
  const row = db.findAdminByEmail((email || "").toLowerCase());
  if (!row) return res.status(401).json({ error: "Invalid email or password." });
  const ok = await bcrypt.compare(password || "", row.password_hash);
  if (!ok) return res.status(401).json({ error: "Invalid email or password." });
  const token = sign({ role: "admin", id: row.id }, "12h");
  res.json({ token, role: "admin", id: row.id });
});

/* ---------------------------------------------------------
   Google OAuth 2.0 — real authorization-code exchange. Needs
   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET from a real Google Cloud
   OAuth client to actually complete (see README).

   Google doesn't give us a wallet address, so a NEW creator signing up
   this way has walletAddress = null; the front end gates their dashboard
   behind a "add your wallet address" screen until they set one via
   PUT /creators/me/wallet.
--------------------------------------------------------- */
const googleStates = new Map();

router.get("/google", (req, res) => {
  const role = req.query.role === "project" ? "project" : "creator";
  if (!process.env.GOOGLE_CLIENT_ID) return res.status(501).json({ error: "GOOGLE_CLIENT_ID is not configured yet — see README." });
  const state = crypto.randomBytes(24).toString("hex");
  googleStates.set(state, { role, issuedAt: Date.now() });
  setTimeout(() => googleStates.delete(state), 10 * 60 * 1000);

  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: process.env.GOOGLE_REDIRECT_URI || "http://localhost:4000/auth/google/callback",
    response_type: "code",
    scope: "openid email profile",
    state,
    access_type: "online",
    prompt: "select_account",
  });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});

const xStates = new Map();

router.get("/x", (req, res) => {
  const role = req.query.role === "project" ? "project" : "creator";
  const flow = req.query.flow === "login" ? "login" : "signup";
  if (!process.env.X_CLIENT_ID) return res.status(501).json({ error: "X_CLIENT_ID is not configured yet." });

  const state = crypto.randomBytes(24).toString("hex");
  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  xStates.set(state, { role, verifier, flow, issuedAt: Date.now() });
  setTimeout(() => xStates.delete(state), 10 * 60 * 1000);

  const params = new URLSearchParams({
    response_type: "code",
    client_id: process.env.X_CLIENT_ID,
    redirect_uri: process.env.X_REDIRECT_URI || "http://localhost:4000/auth/x/callback",
    scope: "tweet.read users.read",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  res.redirect(`https://twitter.com/i/oauth2/authorize?${params.toString()}`);
});

router.get("/x/callback", async (req, res) => {
  const state = xStates.get(req.query.state);
  if (!state || Date.now() - state.issuedAt > 10 * 60 * 1000) {
    xStates.delete(req.query.state);
    return res.status(400).json({ error: "Invalid or expired X sign-in state." });
  }
  xStates.delete(req.query.state);

  const { code } = req.query;
  if (!code) return res.status(400).json({ error: "Missing authorization code." });
  if (!process.env.X_CLIENT_ID) return res.status(501).json({ error: "X OAuth is not configured." });

  try {
    const redirectUri = process.env.X_REDIRECT_URI || "http://localhost:4000/auth/x/callback";
    const tokenBody = new URLSearchParams({
      code,
      grant_type: "authorization_code",
      client_id: process.env.X_CLIENT_ID,
      redirect_uri: redirectUri,
      code_verifier: state.verifier,
    });
    const tokenHeaders = { "Content-Type": "application/x-www-form-urlencoded" };
    if (process.env.X_CLIENT_SECRET) {
      tokenHeaders.Authorization = "Basic " + Buffer.from(`${process.env.X_CLIENT_ID}:${process.env.X_CLIENT_SECRET}`).toString("base64");
    }

    const tokenRes = await fetch("https://api.twitter.com/2/oauth2/token", {
      method: "POST",
      headers: tokenHeaders,
      body: tokenBody,
    });
    const tokenData = await tokenRes.json();
    if (!tokenRes.ok) throw new Error(tokenData.error_description || tokenData.detail || "X token exchange failed.");

    const profileRes = await fetch("https://api.x.com/2/users/me", {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    const profileData = await profileRes.json();
    if (!profileRes.ok) throw new Error(profileData.detail || "Could not load your X profile.");

    const profile = profileData.data;
    if (!profile) throw new Error("X did not return a profile.");

    const preferredRole = state.role;
    const emailLower = `x-${profile.id}@nexora.local`;
    const existingCreator = db.findCreatorByXId(profile.id);
    const existingProject = db.findProjectByXId(profile.id);
    let role = preferredRole;
    let row;
    let accountStatus = "new";

    if (preferredRole === "creator" && existingCreator) {
      role = "creator";
      row = existingCreator;
      accountStatus = "existing";
    } else if (preferredRole === "project" && existingProject) {
      role = "project";
      row = existingProject;
      accountStatus = "existing";
    } else if (existingCreator) {
      role = "creator";
      row = existingCreator;
      accountStatus = "existing";
    } else if (existingProject) {
      role = "project";
      row = existingProject;
      accountStatus = "existing";
    }

    if (!row) {
      const newId = id(role === "creator" ? "cr" : "pr");
      if (role === "creator") {
        row = db.insertCreator({ id: newId, name: profile.name || `@${profile.username}`, email: emailLower, authProvider: "x", xUserId: profile.id, walletAddress: null, createdAt: Date.now() });
        db.updateCreatorSocials(row.id, { twitter: `@${profile.username}`, tiktok: "", instagram: "", youtube: "" });
      } else {
        row = db.insertProject({ id: newId, name: profile.name || `@${profile.username}`, email: emailLower, authProvider: "x", xUserId: profile.id, createdAt: Date.now() });
      }
    }

    const token = sign({ role, id: row.id });
    const front = process.env.FRONTEND_URL || "";
    res.redirect(`${front}/#/oauth-complete?token=${encodeURIComponent(token)}&role=${role}&provider=x&account=${accountStatus}`);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get("/google/callback", async (req, res) => {
  const { code, state: stateValue } = req.query;
  const oauthState = googleStates.get(stateValue);
  if (!oauthState || Date.now() - oauthState.issuedAt > 10 * 60 * 1000) {
    googleStates.delete(stateValue);
    return res.status(400).json({ error: "Invalid or expired Google sign-in state." });
  }
  googleStates.delete(stateValue);
  const role = oauthState.role;
  if (!code) return res.status(400).json({ error: "Missing authorization code." });
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
    return res.status(501).json({ error: "Google OAuth is not fully configured — see README." });
  }
  try {
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: process.env.GOOGLE_CLIENT_ID,
        client_secret: process.env.GOOGLE_CLIENT_SECRET,
        redirect_uri: process.env.GOOGLE_REDIRECT_URI || "http://localhost:4000/auth/google/callback",
        grant_type: "authorization_code",
      }),
    });
    const tokenData = await tokenRes.json();
    if (!tokenRes.ok) throw new Error(tokenData.error_description || "Token exchange failed.");

    const profileRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    const profile = await profileRes.json();
    const emailLower = String(profile.email || "").trim().toLowerCase();
    if (!emailLower) throw new Error("Google did not return an email address.");

    const existingCreator = db.findCreatorByEmail(emailLower);
    const existingProject = db.findProjectByEmail(emailLower);
    if (existingCreator) role = "creator";
    else if (existingProject) role = "project";

    let row = role === "creator" ? db.findCreatorByEmail(emailLower) : db.findProjectByEmail(emailLower);
    if (!row) {
      const newId = id(role === "creator" ? "cr" : "pr");
      if (role === "creator") {
        row = db.insertCreator({ id: newId, name: profile.name || profile.email, email: emailLower, authProvider: "google", walletAddress: null, createdAt: Date.now() });
      } else {
        row = db.insertProject({ id: newId, name: profile.name || profile.email, email: emailLower, authProvider: "google", createdAt: Date.now() });
      }
    }
    const token = sign({ role, id: row.id });
    // Same-origin by default, since the front end is served by this same
    // app. Only set FRONTEND_URL if you deploy the front end separately.
    const front = process.env.FRONTEND_URL || "";
    res.redirect(`${front}/#/oauth-complete?token=${encodeURIComponent(token)}&role=${role}&provider=google`);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = { router, creatorPublic, projectPublic };
