import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";

const STATE_TTL_MS = 10 * 60 * 1000;
const REDEPLOY_TTL_MS = 5 * 60 * 1000;

function encryptionKey() {
  const key = Buffer.from(process.env.AUTH_ENCRYPTION_KEY || "", "base64");
  if (key.length !== 32) throw new Error("Token encryption is not configured.");
  return key;
}
function encryptToken(token) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const data = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return [iv.toString("base64"), cipher.getAuthTag().toString("base64"), data.toString("base64")].join(".");
}
function decryptToken(payload) {
  const [iv, tag, data] = String(payload || "").split(".");
  if (!iv || !tag || !data) throw new Error("Saved Vercel connection is invalid.");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
}
function redirectUri() {
  if (process.env.VERCEL_REDIRECT_URI) return process.env.VERCEL_REDIRECT_URI;
  const base = process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL;
  if (!base) throw new Error("Set PUBLIC_BASE_URL or RENDER_EXTERNAL_URL before starting Vercel OAuth.");
  return base.replace(/\/$/, "") + "/vercel/callback";
}
function config() {
  const clientId = process.env.VERCEL_CLIENT_ID;
  const clientSecret = process.env.VERCEL_CLIENT_SECRET;
  const slug = process.env.VERCEL_INTEGRATION_SLUG;
  if (!clientId || !clientSecret || !slug) throw new Error("Vercel is not configured. The administrator must add VERCEL_CLIENT_ID, VERCEL_CLIENT_SECRET and VERCEL_INTEGRATION_SLUG in Render.");
  return { clientId, clientSecret, slug };
}
async function getSetting(pool, key) {
  const result = await pool.query("SELECT setting_value FROM bot_settings WHERE setting_key = $1", [key]);
  return result.rows[0]?.setting_value || null;
}
async function setSetting(pool, key, value) {
  await pool.query(
    "INSERT INTO bot_settings (setting_key, setting_value) VALUES ($1, $2::jsonb) ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = NOW()",
    [key, JSON.stringify(value)]
  );
}
async function deleteSetting(pool, key) {
  await pool.query("DELETE FROM bot_settings WHERE setting_key = $1", [key]);
}
async function getConnection(pool, userId) {
  return getSetting(pool, "vercel_connection:" + userId);
}
async function getAccess(pool, userId) {
  const connection = await getConnection(pool, userId);
  if (!connection?.encryptedToken) throw new Error("Connect your Vercel account first with .vercel connect.");
  return { connection, token: decryptToken(connection.encryptedToken) };
}
async function api(token, path, options = {}) {
  const url = new URL("https://api.vercel.com" + path);
  if (options.teamId) url.searchParams.set("teamId", options.teamId);
  const response = await fetch(url, {
    method: options.method || "GET",
    headers: { Authorization: "Bearer " + token, Accept: "application/json", "Content-Type": "application/json", "User-Agent": "Alexa AI" },
    ...(options.body ? { body: JSON.stringify(options.body) } : {})
  });
  const raw = await response.text();
  let data = {};
  try { data = raw ? JSON.parse(raw) : {}; } catch {}
  if (!response.ok) throw new Error(String(data?.error?.message || data?.message || "Vercel API returned HTTP " + response.status).slice(0, 240));
  return data;
}
async function reply(sock, jid, msg, text) {
  await sock.sendMessage(jid, { text }, msg ? { quoted: msg } : {});
}
function resultPage(title, message, success = true) {
  const esc = value => String(value || "").replace(/[&<>"']/g, c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c]));
  const accent = success ? "#22c55e" : "#f59e0b";
  return "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>" +
    esc(title) + "</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#080d18;color:#e5e7eb;font-family:system-ui;padding:24px;box-sizing:border-box}.card{max-width:440px;padding:32px;border:1px solid #263247;border-radius:20px;background:#111a2b;text-align:center}.mark{font-size:30px;color:" +
    accent + "}h1{font-size:24px}p{line-height:1.7;color:#aab6c8}</style></head><body><main class=\"card\"><div class=\"mark\">" +
    (success ? "✓" : "!") + "</div><h1>" + esc(title) + "</h1><p>" + esc(message) + "</p><p>You can return to WhatsApp.</p></main></body></html>";
}

export async function handleVercelCommand({ pool, sock, msg, text, jid, ownerUserId }) {
  const input = String(text || "").trim();
  if (!/^\.vercel(?:\s|$)/i.test(input)) return false;
  if (jid.endsWith("@g.us")) {
    await reply(sock, jid, msg, "🔒 Vercel connections are private. Please DM me to manage your Vercel account.");
    return true;
  }
  if (!ownerUserId) {
    await reply(sock, jid, msg, "I couldn't identify your WhatsApp account safely.");
    return true;
  }
  const parts = input.replace(/^\.vercel\s*/i, "").trim().split(/\s+/).filter(Boolean);
  const action = (parts.shift() || "help").toLowerCase();

  try {
    if (action === "help" || action === "menu") {
      await reply(sock, jid, msg, [
        "▲ VERCEL CONNECTION", "",
        ".vercel connect — Connect your Vercel account",
        ".vercel status — Check your connection",
        ".vercel projects — List your projects",
        ".vercel deployments <project> — View recent deployments",
        ".vercel redeploy <deployment-id-or-url> — Review a redeployment",
        ".vercel redeploy confirm — Confirm the pending redeployment",
        ".vercel disconnect — Remove your saved connection", "",
        "Each WhatsApp user connects their own Vercel account. Redeployments require explicit confirmation."
      ].join("\n"));
      return true;
    }

    if (action === "connect") {
      const settings = config();
      const state = randomBytes(32).toString("hex");
      await setSetting(pool, "vercel_oauth_state:" + state, { ownerUserId, expiresAt: Date.now() + STATE_TTL_MS });
      const url = "https://vercel.com/integrations/" + encodeURIComponent(settings.slug) + "/new?state=" + encodeURIComponent(state);
      await sock.sendMessage(jid, {
        text: "▲ *CONNECT YOUR VERCEL ACCOUNT*\n\nTap below to authorize Alexa AI. This one-time link expires in 10 minutes.",
        footer: "Alexa AI",
        nativeFlow: [{ text: "Connect Vercel", url }]
      }, msg ? { quoted: msg } : {});
      return true;
    }

    if (action === "status") {
      const connection = await getConnection(pool, ownerUserId);
      await reply(sock, jid, msg, connection?.encryptedToken
        ? "✅ Vercel is connected" + (connection.username ? " as " + connection.username : "") +
          (connection.teamId ? "\nTeam access is selected." : "\nPersonal account access is selected.") +
          "\nUse .vercel projects to view your projects."
        : "Vercel is not connected yet. Send .vercel connect to begin.");
      return true;
    }

    if (action === "projects") {
      const { connection, token } = await getAccess(pool, ownerUserId);
      const data = await api(token, "/v9/projects?limit=30", { teamId: connection.teamId });
      const projects = Array.isArray(data.projects) ? data.projects : [];
      if (!projects.length) {
        await reply(sock, jid, msg, "No Vercel projects were found in the connected account or team.");
        return true;
      }
      const lines = projects.map((p, i) => (i + 1) + ". *" + (p.name || "Unnamed project") + "*" +
        (p.framework ? " · " + p.framework : "") + "\n   ID: " + p.id +
        (p.link?.repo ? "\n   GitHub: " + p.link.repo : ""));
      await reply(sock, jid, msg, "▲ *YOUR VERCEL PROJECTS*\n\n" + lines.join("\n\n") + "\n\nShowing up to 30 projects.");
      return true;
    }

    if (action === "deployments") {
      const query = parts.join(" ").trim();
      if (!query) {
        await reply(sock, jid, msg, "Usage: .vercel deployments <project-name>");
        return true;
      }
      const { connection, token } = await getAccess(pool, ownerUserId);
      const found = await api(token, "/v9/projects?limit=100&search=" + encodeURIComponent(query), { teamId: connection.teamId });
      const projects = Array.isArray(found.projects) ? found.projects : [];
      const project = projects.find(p => p.id === query || String(p.name || "").toLowerCase() === query.toLowerCase()) || projects[0];
      if (!project) {
        await reply(sock, jid, msg, "I couldn't find a project matching " + query + ". Use .vercel projects to see the exact names.");
        return true;
      }
      const data = await api(token, "/v6/deployments?limit=10&projectId=" + encodeURIComponent(project.id), { teamId: connection.teamId });
      const deployments = Array.isArray(data.deployments) ? data.deployments : [];
      if (!deployments.length) {
        await reply(sock, jid, msg, "No deployments were found for " + project.name + ".");
        return true;
      }
      const lines = deployments.map((d, i) => (i + 1) + ". *" + (d.readyState || d.state || "UNKNOWN") +
        "* · " + (d.target || "preview") + "\n   " + (d.url ? "https://" + d.url : "URL unavailable") + "\n   ID: " + d.uid);
      await reply(sock, jid, msg, "▲ *RECENT DEPLOYMENTS — " + project.name + "*\n\n" + lines.join("\n\n"));
      return true;
    }

    if (action === "redeploy" && (parts[0] || "").toLowerCase() === "confirm") {
      const key = "vercel_redeploy_pending:" + ownerUserId;
      const pending = await getSetting(pool, key);
      if (!pending || Number(pending.expiresAt) < Date.now()) {
        await deleteSetting(pool, key);
        await reply(sock, jid, msg, "There is no active redeployment approval. Send .vercel redeploy <deployment-id-or-url> to review one.");
        return true;
      }
      const { connection, token } = await getAccess(pool, ownerUserId);
      const body = { name: pending.name || "deployment", project: pending.projectId, deploymentId: pending.deploymentId, withLatestCommit: true };
      if (pending.target === "production") body.target = "production";
      const result = await api(token, "/v13/deployments", { method: "POST", body, teamId: connection.teamId });
      await deleteSetting(pool, key);
      await reply(sock, jid, msg, "🚀 Redeployment started.\nProject: " + pending.name +
        "\nEnvironment: " + pending.target + "\nStatus: " + (result.readyState || result.status || "BUILDING") +
        "\nURL: " + (result.url ? "https://" + result.url : "Vercel is processing the deployment."));
      return true;
    }

    if (action === "redeploy") {
      const target = parts.join(" ").trim();
      if (!target) {
        await reply(sock, jid, msg, "Usage: .vercel redeploy <deployment-id-or-url>");
        return true;
      }
      const { connection, token } = await getAccess(pool, ownerUserId);
      const deployment = await api(token, "/v13/deployments/" + encodeURIComponent(target), { teamId: connection.teamId });
      if (!deployment.id || !deployment.projectId) throw new Error("Vercel did not return enough information to prepare this redeployment.");
      await setSetting(pool, "vercel_redeploy_pending:" + ownerUserId, {
        deploymentId: deployment.id, projectId: deployment.projectId,
        name: deployment.name || deployment.projectName || "deployment",
        target: deployment.target || "preview", expiresAt: Date.now() + REDEPLOY_TTL_MS
      });
      await reply(sock, jid, msg, "⚠️ *REDEPLOYMENT REVIEW*\n\nProject: " + (deployment.name || deployment.projectName || "Unknown") +
        "\nEnvironment: " + (deployment.target || "preview") + "\nCurrent status: " + (deployment.readyState || "Unknown") +
        "\n\nThis creates a new deployment using the latest commit on the connected branch.\n" +
        "To proceed, send .vercel redeploy confirm within 5 minutes. No deployment has started yet.");
      return true;
    }

    if (action === "disconnect") {
      await deleteSetting(pool, "vercel_connection:" + ownerUserId);
      await deleteSetting(pool, "vercel_redeploy_pending:" + ownerUserId);
      await reply(sock, jid, msg, "🔌 Your Vercel connection has been removed from Alexa AI.");
      return true;
    }

    await reply(sock, jid, msg, "Unknown Vercel command. Send .vercel help to see the available commands.");
    return true;
  } catch (error) {
    console.error("[Vercel] Command failed:", error?.message || error);
    await reply(sock, jid, msg, "❌ Vercel error: " + String(error?.message || error).slice(0, 260));
    return true;
  }
}

export async function handleVercelCallback({ pool, req, res, sock }) {
  const state = String(req.query.state || "");
  const code = String(req.query.code || "");
  const oauthError = String(req.query.error_description || req.query.error || "");
  if (oauthError) return res.status(400).send(resultPage("Authorization cancelled", "Vercel authorization was cancelled. Return to WhatsApp and send .vercel connect to try again.", false));
  if (!/^[a-f0-9]{64}$/i.test(state) || !code) {
    return res.status(400).send(resultPage("Invalid connection link", "The authorization response is incomplete. Start a fresh connection from WhatsApp.", false));
  }

  try {
    const stateResult = await pool.query("DELETE FROM bot_settings WHERE setting_key = $1 RETURNING setting_value", ["vercel_oauth_state:" + state]);
    const stateData = stateResult.rows[0]?.setting_value;
    if (!stateData?.ownerUserId || Number(stateData.expiresAt) < Date.now()) {
      return res.status(400).send(resultPage("Link expired", "This one-time authorization link has expired or was already used. Connect again from WhatsApp.", false));
    }
    const settings = config();
    const form = new URLSearchParams({
      client_id: settings.clientId, client_secret: settings.clientSecret,
      code, redirect_uri: redirectUri()
    });
    const tokenResponse = await fetch("https://api.vercel.com/v2/oauth/access_token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", "User-Agent": "Alexa AI" },
      body: form
    });
    const tokenData = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok || !tokenData.access_token) {
      console.error("[Vercel] Token exchange rejected:", tokenData?.error || tokenData?.message || tokenResponse.status);
      throw new Error("Vercel did not grant an access token. Check the integration credentials and redirect URL.");
    }
    const teamId = String(req.query.teamId || tokenData.team_id || tokenData.teamId || "");
    const profile = await api(tokenData.access_token, "/v2/user");
    const connection = {
      username: profile.user?.username || profile.username || profile.user?.name || "Vercel user",
      vercelUserId: profile.user?.id || profile.id || null,
      teamId: teamId || null,
      configurationId: String(req.query.configurationId || tokenData.configurationId || ""),
      encryptedToken: encryptToken(tokenData.access_token),
      connectedAt: new Date().toISOString()
    };
    await setSetting(pool, "vercel_connection:" + stateData.ownerUserId, connection);
    if (sock) {
      await sock.sendMessage(stateData.ownerUserId, {
        text: "✅ Vercel successfully connected" + (connection.username ? " as " + connection.username : "") +
          (teamId ? " with team access." : " with personal account access.") +
          "\n\nSend .vercel projects to view your projects."
      }).catch(error => console.error("[Vercel] WhatsApp confirmation failed:", error?.message || error));
    }
    const next = String(req.query.next || "");
    if (next) {
      try {
        const nextUrl = new URL(decodeURIComponent(next));
        if (nextUrl.protocol === "https:" && (nextUrl.hostname === "vercel.com" || nextUrl.hostname.endsWith(".vercel.com"))) return res.redirect(302, nextUrl.toString());
      } catch {}
    }
    return res.status(200).send(resultPage("Vercel connected successfully", "Your Vercel account is securely linked to your WhatsApp account. A confirmation was sent to your chat."));
  } catch (error) {
    console.error("[Vercel] OAuth callback failed:", error?.message || error);
    return res.status(500).send(resultPage("Connection could not be completed", "Vercel could not finish connecting your account. Return to WhatsApp and start a fresh connection.", false));
  }
}
