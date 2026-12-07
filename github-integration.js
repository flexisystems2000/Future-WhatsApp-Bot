import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";

const STATE_TTL_MS = 10 * 60 * 1000;

function getEncryptionKey() {
  const key = Buffer.from(process.env.AUTH_ENCRYPTION_KEY || "", "base64");
  if (key.length !== 32) throw new Error("GitHub token encryption is not configured.");
  return key;
}

function encryptToken(token) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", getEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return [iv.toString("base64"), cipher.getAuthTag().toString("base64"), encrypted.toString("base64")].join(".");
}

function decryptToken(payload) {
  const [iv, tag, data] = String(payload || "").split(".");
  if (!iv || !tag || !data) throw new Error("Saved GitHub connection is invalid.");
  const decipher = createDecipheriv("aes-256-gcm", getEncryptionKey(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
}

export async function getGitHubAccessToken(pool, ownerUserId) {
  if (!ownerUserId) throw new Error("Your WhatsApp account could not be identified.");
  const connection = await getConnection(pool, ownerUserId);
  if (!connection?.encryptedToken) throw new Error("Connect GitHub first with .github connect.");
  return decryptToken(connection.encryptedToken);
}

function getRedirectUri() {
  if (process.env.GITHUB_REDIRECT_URI) return process.env.GITHUB_REDIRECT_URI;
  const base = process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL;
  if (!base) throw new Error("Set PUBLIC_BASE_URL or RENDER_EXTERNAL_URL before starting GitHub OAuth.");
  return base.replace(/\/$/, "") + "/github/callback";
}

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

function renderGitHubPage({ success, title, message, username = "" }) {
  const heading = escapeHtml(title);
  const description = escapeHtml(message);
  const account = username
    ? `<div class="account">@${escapeHtml(username)}</div>`
    : "";
  const symbol = success ? "✓" : "!";
  const accent = success ? "#22c55e" : "#f59e0b";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="theme-color" content="#080d18">
  <title>${heading} · Alexa AI</title>
  <style>
    *{box-sizing:border-box}body{margin:0;min-height:100vh;padding:24px;display:grid;place-items:center;background:#080d18;color:#e5e7eb;font-family:Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
    .card{width:min(100%,460px);padding:36px 28px;border:1px solid #263247;border-radius:24px;background:#111a2b;box-shadow:0 24px 80px #0008;text-align:center}
    .brand{font-size:13px;font-weight:700;letter-spacing:.16em;text-transform:uppercase;color:#a7f3d0}
    .mark{width:64px;height:64px;margin:28px auto 20px;border-radius:50%;display:grid;place-items:center;background:${accent}20;color:${accent};font-size:34px;font-weight:800}
    h1{margin:0 0 12px;font-size:25px;line-height:1.25;color:#fff}p{margin:0;color:#aab6c8;font-size:15px;line-height:1.7}.account{margin-top:18px;color:#6ee7b7;font-weight:700;font-size:18px}
    .foot{margin-top:30px;padding-top:18px;border-top:1px solid #263247;color:#748198;font-size:12px}
  </style>
</head>
<body>
  <main class="card">
    <div class="brand">Alexa AI</div>
    <div class="mark" aria-hidden="true">${symbol}</div>
    <h1>${heading}</h1>
    <p>${description}</p>
    ${account}
    <div class="foot">You can safely return to your WhatsApp chat.</div>
  </main>
</body>
</html>`;
}

async function getConnection(pool, ownerUserId) {
  const result = await pool.query(
    "SELECT setting_value FROM bot_settings WHERE setting_key = $1",
    ["github_connection:" + ownerUserId]
  );
  const value = result.rows[0]?.setting_value;
  return value && typeof value === "object" ? value : null;
}

async function sendReply(sock, jid, msg, message) {
  await sock.sendMessage(jid, { text: message }, { quoted: msg });
}

export async function handleGitHubCommand({ pool, sock, msg, text, jid, ownerUserId }) {
  const trimmed = String(text || "").trim();
  if (!/^\.github(?:\s|$)/i.test(trimmed)) return false;

  if (jid.endsWith("@g.us")) {
    await sendReply(sock, jid, msg, "🔒 GitHub connections are private. Please DM me to manage your GitHub account.");
    return true;
  }
  if (!ownerUserId) {
    await sendReply(sock, jid, msg, "I couldn't identify your WhatsApp account safely.");
    return true;
  }

  const args = trimmed.replace(/^\.github\s*/i, "").trim();
  const [subcommand = "help"] = args.split(/\s+/);
  const action = subcommand.toLowerCase();

  try {
    if (action === "help" || action === "menu") {
      await sendReply(sock, jid, msg, [
        "🐙 GITHUB CONNECTION FOR DEVORA",
        "",
        ".github connect — Connect your GitHub account",
        ".github status — Check your connection",
        ".github repos — List your repositories",
        ".devora ask <task> — Ask DEVORA AI to work on a development task",
        ".github publish — Review sandbox changes before publishing",
        ".github publish confirm — Push reviewed changes to a new branch",
        ".github disconnect — Remove your saved connection",
        "",
        "Your GitHub account is private to your WhatsApp account."
      ].join("\n"));
      return true;
    }

    if (action === "connect") {
      const clientId = process.env.GITHUB_CLIENT_ID;
      const clientSecret = process.env.GITHUB_CLIENT_SECRET;
      if (!clientId || !clientSecret) throw new Error("GitHub OAuth credentials are missing from the bot environment.");

      const state = randomBytes(32).toString("hex");
      const stateKey = "github_oauth_state:" + state;
      const stateValue = { ownerUserId, expiresAt: Date.now() + STATE_TTL_MS };
      await pool.query(
        "INSERT INTO bot_settings (setting_key, setting_value) VALUES ($1, $2::jsonb)",
        [stateKey, JSON.stringify(stateValue)]
      );

      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: getRedirectUri(),
        scope: "repo read:user",
        state
      });
      const url = "https://github.com/login/oauth/authorize?" + params.toString();
      const reply = [
        "🐙 *CONNECT YOUR GITHUB ACCOUNT*",
        "Tap the button below to securely connect your GitHub account.",
        "This one-time button expires in 10 minutes."
      ].join("\n");

      try {
        // Keep the OAuth URL inside the native button; never print it as message text.
        await sock.sendMessage(jid, {
          text: reply,
          footer: "Alexa AI",
          nativeFlow: [{
            text: "Connect GitHub",
            url
          }]
        }, { quoted: msg });
        console.log("[GitHub] Native-flow GitHub URL button sent.");
      } catch (buttonError) {
        console.error("[GitHub] Native-flow button failed:", buttonError?.message || buttonError);
        await sendReply(sock, jid, msg, "❌ I couldn't create the Connect GitHub button. Please send .github connect again in a moment.");
      }
      return true;
    }

    if (action === "status") {
      const connection = await getConnection(pool, ownerUserId);
      await sendReply(sock, jid, msg, connection
        ? "✅ GitHub is connected as @" + connection.username + ".\nUse .github repos to view your repositories."
        : "GitHub is not connected yet. Send .github connect to begin.");
      return true;
    }

    if (action === "repos") {
      const connection = await getConnection(pool, ownerUserId);
      if (!connection?.encryptedToken) {
        await sendReply(sock, jid, msg, "Connect GitHub first with .github connect.");
        return true;
      }

      const token = decryptToken(connection.encryptedToken);
      const response = await fetch("https://api.github.com/user/repos?per_page=15&sort=updated&visibility=all", {
        headers: {
          Authorization: "Bearer " + token,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "Alexa AI"
        }
      });
      if (!response.ok) {
        if (response.status === 401) {
          await pool.query("DELETE FROM bot_settings WHERE setting_key = $1", ["github_connection:" + ownerUserId]);
          await sendReply(sock, jid, msg, "Your GitHub authorisation has expired or been revoked. Please connect again with .github connect.");
          return true;
        }
        throw new Error("GitHub could not list repositories (HTTP " + response.status + ").");
      }
      const repositories = await response.json();
      if (!repositories.length) {
        await sendReply(sock, jid, msg, "No repositories were found for @" + connection.username + ".");
        return true;
      }
      const lines = repositories.map((repo, index) =>
        (index + 1) + ". " + repo.full_name + (repo.private ? " 🔒 Private" : " 🌍 Public")
      );
      await sendReply(sock, jid, msg, "🐙 YOUR GITHUB REPOSITORIES\n\n" + lines.join("\n") + "\n\nShowing your 15 most recently updated repositories.");
      return true;
    }

    if (action === "disconnect") {
      await pool.query("DELETE FROM bot_settings WHERE setting_key = $1", ["github_connection:" + ownerUserId]);
      await sendReply(sock, jid, msg, "🔌 Your GitHub connection has been removed from Alexa AI.");
      return true;
    }

    await sendReply(sock, jid, msg, "Unknown GitHub command. Send .github help to see the available commands.");
    return true;
  } catch (error) {
    console.error("[GitHub] Command failed:", error?.message || error);
    await sendReply(sock, jid, msg, "❌ GitHub error: " + String(error?.message || error).slice(0, 300));
    return true;
  }
}

export async function handleGitHubCallback({ pool, req, res, sock }) {
  const state = String(req.query.state || "");
  const code = String(req.query.code || "");
  const oauthError = String(req.query.error_description || req.query.error || "");

  if (oauthError) return res.status(400).send(renderGitHubPage({ success:false, title:"Authorisation cancelled", message:"GitHub authorisation was cancelled or denied. Return to WhatsApp and tap Connect GitHub to try again." }));
  if (!/^[a-f0-9]{64}$/.test(state) || !code) {
    return res.status(400).send(renderGitHubPage({ success:false, title:"Invalid connection link", message:"This authorisation response is incomplete. Return to WhatsApp and start a fresh GitHub connection." }));
  }

  try {
    // Consume state once, before exchanging the code, to prevent callback replay.
    const stateResult = await pool.query(
      "DELETE FROM bot_settings WHERE setting_key = $1 RETURNING setting_value",
      ["github_oauth_state:" + state]
    );
    const stateValue = stateResult.rows[0]?.setting_value;
    if (!stateValue || !stateValue.ownerUserId || Number(stateValue.expiresAt) < Date.now()) {
      return res.status(400).send(renderGitHubPage({ success:false, title:"Link expired", message:"This one-time authorisation link has expired or was already used. Return to WhatsApp and tap Connect GitHub again." }));
    }

    const clientId = process.env.GITHUB_CLIENT_ID;
    const clientSecret = process.env.GITHUB_CLIENT_SECRET;
    if (!clientId || !clientSecret) throw new Error("GitHub OAuth credentials are missing.");

    const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "Alexa AI" },
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code })
    });
    const tokenData = await tokenResponse.json();
    if (!tokenResponse.ok || tokenData.error || !tokenData.access_token) {
      throw new Error("GitHub did not grant an access token. Please restart the connection from WhatsApp.");
    }

    const profileResponse = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: "Bearer " + tokenData.access_token,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "Alexa AI"
      }
    });
    if (!profileResponse.ok) throw new Error("GitHub could not verify the connected account.");
    const profile = await profileResponse.json();

    const connection = {
      username: profile.login,
      githubUserId: profile.id,
      encryptedToken: encryptToken(tokenData.access_token),
      connectedAt: new Date().toISOString()
    };
    await pool.query(
      "INSERT INTO bot_settings (setting_key, setting_value) VALUES ($1, $2::jsonb) ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = NOW()",
      ["github_connection:" + stateValue.ownerUserId, JSON.stringify(connection)]
    );

    if (sock) {
      await sock.sendMessage(stateValue.ownerUserId, {
        text: "✅ GitHub successfully connected as @" + profile.login + ".\n\nTry .github repos to see your repositories."
      }).catch(error => console.error("[GitHub] WhatsApp confirmation failed:", error?.message || error));
    }

    return res.status(200).send(renderGitHubPage({ success:true, title:"GitHub connected successfully", message:"Your GitHub account is now securely linked to your WhatsApp account. A confirmation has also been sent to your chat.", username:profile.login }));
  } catch (error) {
    console.error("[GitHub] OAuth callback failed:", error?.message || error);
    return res.status(500).send(renderGitHubPage({ success:false, title:"Something went wrong", message:"GitHub could not finish connecting your account. Return to WhatsApp and tap Connect GitHub to try again." }));
  }
}
