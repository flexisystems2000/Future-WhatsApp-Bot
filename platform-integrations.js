import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";

const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_RESPONSE_BYTES = 12000;

function encryptionKey() {
  const key = Buffer.from(process.env.AUTH_ENCRYPTION_KEY || "", "base64");
  if (key.length !== 32) throw new Error("Platform integration encryption is not configured.");
  return key;
}

function encrypt(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return [iv.toString("base64"), cipher.getAuthTag().toString("base64"), data.toString("base64")].join(".");
}

function decrypt(payload) {
  const [iv, tag, data] = String(payload || "").split(".");
  if (!iv || !tag || !data) throw new Error("Saved platform connection is invalid.");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8"));
}

function providerId(value) {
  const id = String(value || "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{1,39}$/.test(id)) throw new Error("Invalid integration provider ID.");
  return id;
}

function safeHttpsUrl(value, label) {
  const url = new URL(String(value || ""));
  if (url.protocol !== "https:" || url.username || url.password) throw new Error(label + " must be a secure HTTPS URL.");
  return url;
}

function defaultProductivityProviders() {
  return [
    {
      id:"google", name:"Google (Calendar, Gmail and Drive)", authType:"oauth2",
      apiBaseUrl:"https://www.googleapis.com", allowedHosts:["www.googleapis.com"],
      authorizeUrl:"https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl:"https://oauth2.googleapis.com/token", clientIdEnv:"GOOGLE_CLIENT_ID", clientSecretEnv:"GOOGLE_CLIENT_SECRET",
      scopes:["https://www.googleapis.com/auth/calendar.events","https://www.googleapis.com/auth/gmail.compose","https://www.googleapis.com/auth/gmail.send","https://www.googleapis.com/auth/drive.file"],
      actions:[
        {id:"calendar_list_events",description:"List events from the primary Google Calendar",method:"GET",path:"/calendar/v3/calendars/primary/events",queryKeys:["timeMin","timeMax","maxResults","orderBy"]},
        {id:"calendar_create_event",description:"Create an event in the primary Google Calendar",method:"POST",path:"/calendar/v3/calendars/primary/events",bodyKeys:["summary","description","location","start","end","attendees","reminders"]},
        {id:"gmail_create_draft",description:"Create an email draft in Gmail",method:"POST",path:"/gmail/v1/users/me/drafts",bodyKeys:["to","subject","body"],mode:"google_gmail_draft"},
        {id:"gmail_send",description:"Send an email through Gmail",method:"POST",path:"/gmail/v1/users/me/messages/send",bodyKeys:["to","subject","body"],mode:"google_gmail_send"},
        {id:"drive_list_files",description:"Search files in Google Drive",method:"GET",path:"/drive/v3/files",queryKeys:["q","pageSize","orderBy","fields"]},
        {id:"drive_upload_text",description:"Save text content as a new file in Google Drive",method:"POST",path:"/upload/drive/v3/files",queryKeys:["uploadType"],bodyKeys:["name","mimeType","content","contentBase64","parents"],mode:"google_drive_text",apiHost:"www.googleapis.com"}
      ]
    },
    {
      id:"dropbox", name:"Dropbox", authType:"oauth2",
      apiBaseUrl:"https://api.dropboxapi.com", allowedHosts:["api.dropboxapi.com","content.dropboxapi.com"],
      authorizeUrl:"https://www.dropbox.com/oauth2/authorize", tokenUrl:"https://api.dropbox.com/oauth2/token",
      clientIdEnv:"DROPBOX_CLIENT_ID", clientSecretEnv:"DROPBOX_CLIENT_SECRET",
      scopes:["files.content.read","files.content.write","account_info.read"],
      actions:[
        {id:"dropbox_list_files",description:"List files in a Dropbox folder",method:"POST",path:"/2/files/list_folder",bodyKeys:["path","recursive","limit"]},
        {id:"dropbox_upload_text",description:"Upload text content as a file to Dropbox",method:"POST",path:"/2/files/upload",bodyKeys:["path","content","contentBase64"],mode:"dropbox_upload",apiHost:"content.dropboxapi.com"}
      ]
    }
  ];
}

function loadProviders() {
  let raw = [];
  try { raw = JSON.parse(process.env.DEVORA_PLATFORM_PROVIDERS_JSON || "[]"); }
  catch { throw new Error("DEVORA_PLATFORM_PROVIDERS_JSON must contain valid JSON."); }
  if (!Array.isArray(raw)) throw new Error("DEVORA_PLATFORM_PROVIDERS_JSON must be a JSON array.");
  const defaults = defaultProductivityProviders();
  const configuredIds = new Set(raw.map(item => String(item?.id || "").toLowerCase()));
  raw = [...defaults.filter(item => !configuredIds.has(item.id)), ...raw];
  const seen = new Set();
  return raw.map(item => {
    const id = providerId(item?.id);
    if (seen.has(id)) throw new Error("Duplicate platform integration provider: " + id);
    seen.add(id);
    const authType = item.authType === "bearer" ? "bearer" : "oauth2";
    const apiBase = item.apiBaseUrl ? safeHttpsUrl(item.apiBaseUrl, id + " API base URL") : null;
    if (apiBase && (apiBase.search || apiBase.hash)) throw new Error(id + " API base URL cannot contain query parameters or fragments.");
    const allowedHosts = Array.isArray(item.allowedHosts) ? item.allowedHosts.map(value => String(value).toLowerCase()) : [];
    if (!apiBase && (!allowedHosts.length || authType !== "bearer")) throw new Error(id + " requires apiBaseUrl, or bearer auth with allowedHosts.");
    const apiKeyHeader = String(item.apiKeyHeader || "");
    const validationPath = String(item.validationPath || "");
    if (validationPath && (!validationPath.startsWith("/") || validationPath.startsWith("//") || validationPath.includes("..") || validationPath.includes("\\") || /[?#]/.test(validationPath))) throw new Error(id + " has an unsafe token validation path.");
    const authHeader = String(item.authHeader || "Authorization");
    const provider = {
      id,
      name: String(item.name || id).slice(0, 60),
      authType,
      apiBaseUrl: apiBase ? apiBase.toString().replace(/\/$/, "") : "",
      allowedHosts,
      apiKeyHeader,
      validationPath,
      authHeader,
      actions: Array.isArray(item.actions) ? item.actions : [],
      scopes: Array.isArray(item.scopes) ? item.scopes.map(String) : [],
      authorizeUrl: item.authorizeUrl ? safeHttpsUrl(item.authorizeUrl, id + " authorization URL").toString() : "",
      tokenUrl: item.tokenUrl ? safeHttpsUrl(item.tokenUrl, id + " token URL").toString() : "",
      clientIdEnv: String(item.clientIdEnv || ""),
      clientSecretEnv: String(item.clientSecretEnv || ""),
      tokenAuthMethod: item.tokenAuthMethod === "client_secret_basic" ? "client_secret_basic" : "client_secret_post",
      tokenRequestFormat: item.tokenRequestFormat === "json" ? "json" : "form",
      redirectUri: String(item.redirectUri || process.env.DEVORA_INTEGRATIONS_REDIRECT_URI ||
        ((process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || (() => { throw new Error("Set PUBLIC_BASE_URL or RENDER_EXTERNAL_URL before starting platform OAuth."); })()).replace(/\/$/, "") + "/integrations/callback"))
    };
    if (authType === "oauth2" && (!provider.authorizeUrl || !provider.tokenUrl || !provider.clientIdEnv || !provider.clientSecretEnv)) {
      throw new Error("OAuth provider " + id + " requires authorizeUrl, tokenUrl, clientIdEnv and clientSecretEnv.");
    }
    provider.actions = provider.actions.map(action => {
      const method = String(action.method || "GET").toUpperCase();
      if (!/^(GET|POST|PUT|PATCH|DELETE)$/.test(method)) throw new Error("Unsupported HTTP method in " + id + " action.");
      const path = String(action.path || "");
      if (!path.startsWith("/") || path.startsWith("//") || path.includes("..") || path.includes("\\") || /[?#]/.test(path)) {
        throw new Error("Integration action paths must be safe relative API paths.");
      }
      const actionId = String(action.id || "");
      if (!/^[a-z0-9][a-z0-9_-]{1,49}$/.test(actionId)) throw new Error("Invalid action ID in " + id + ".");
      const mapped = {
        id: actionId,
        description: String(action.description || actionId).slice(0, 300),
        method,
        path,
        pathParams: Array.isArray(action.pathParams) ? action.pathParams.map(String) : [],
        queryKeys: Array.isArray(action.queryKeys) ? action.queryKeys.map(String) : [],
        bodyKeys: Array.isArray(action.bodyKeys) ? action.bodyKeys.map(String) : [],
        allowDestructive: action.allowDestructive === true,
        mode: String(action.mode || ""),
        apiHost: String(action.apiHost || "").toLowerCase()
      };
      if (mapped.apiHost && !allowedHosts.includes(mapped.apiHost)) throw new Error("Action API host is not allowlisted for " + id + ".");
      return mapped;
    });
    return provider;
  });
}

async function exchangeOAuthToken(provider, values) {
  const clientId = process.env[provider.clientIdEnv];
  const clientSecret = process.env[provider.clientSecretEnv];
  if (!clientId || !clientSecret) throw new Error("OAuth credentials are not configured for " + provider.name + ".");
  const params = new URLSearchParams({...values,client_id:clientId});
  const headers = {Accept:"application/json"};
  let body;
  if (provider.tokenAuthMethod === "client_secret_basic") {
    headers.Authorization = "Basic " + Buffer.from(clientId + ":" + clientSecret).toString("base64");
  } else {
    params.set("client_secret",clientSecret);
  }
  if (provider.tokenRequestFormat === "json") {
    headers["Content-Type"] = "application/json";
    const payload = Object.fromEntries(params.entries());
    if (provider.tokenAuthMethod === "client_secret_basic") delete payload.client_secret;
    body = JSON.stringify(payload);
  } else {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = params.toString();
  }
  const response = await fetch(provider.tokenUrl,{method:"POST",headers,body,signal:AbortSignal.timeout(20000)});
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) throw new Error("The provider did not grant an access token.");
  return data;
}

async function getSetting(pool, key) {
  const result = await pool.query("SELECT setting_value FROM bot_settings WHERE setting_key=$1", [key]);
  return result.rows[0]?.setting_value || null;
}

async function setSetting(pool, key, value) {
  await pool.query(
    "INSERT INTO bot_settings (setting_key,setting_value) VALUES ($1,$2::jsonb) ON CONFLICT (setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,updated_at=NOW()",
    [key, JSON.stringify(value)]
  );
}

async function reply(sock, jid, msg, text) {
  await sock.sendMessage(jid, { text }, msg ? { quoted: msg } : {});
}

function connectionKey(ownerUserId, id) {
  return "platform_connection:" + ownerUserId + ":" + id;
}

function pendingTokenKey(ownerUserId) {
  return "platform_token_setup:" + ownerUserId;
}

function platformAuthError(provider, message) {
  const error = new Error(message || (provider.name + " needs secure reconnection."));
  error.code = "PLATFORM_REAUTH_REQUIRED";
  error.status = 401;
  error.providerId = provider.id;
  return error;
}

async function recordPlatformAuthEvent(pool, ownerUserId, provider, event, status, detail = "") {
  const key = "platform_auth_audit:" + ownerUserId + ":" + provider.id + ":" + Date.now() + ":" + randomBytes(3).toString("hex");
  await pool.query(
    "INSERT INTO bot_settings (setting_key,setting_value) VALUES ($1,$2::jsonb)",
    [key,JSON.stringify({provider:provider.id,event,status,detail:String(detail).slice(0,300),createdAt:new Date().toISOString()})]
  ).catch(() => {});
}

async function resumeBlockedPlatformTasks(pool, ownerUserId, providerIdValue) {
  const result = await pool.query(
    "UPDATE bot_settings SET setting_value = setting_value || jsonb_build_object(" +
    "'status','queued','authRecoveryRequired',false,'authRecoveryProvider',NULL,'authRecoveryReason',NULL," +
    "'finalAnswer',NULL,'finishedAt',NULL,'leaseToken',NULL,'leaseUntil',NULL,'lastError',NULL," +
    "'notificationStatus','none','availableAt',to_jsonb($3::text)) || jsonb_build_object(" +
    "'messages',COALESCE(setting_value->'messages','[]'::jsonb) || jsonb_build_array(" +
    "jsonb_build_object('role','system','content',$4::text))) " +
    "WHERE setting_key LIKE 'github_agent_task:%' AND setting_value->>'ownerUserId'=$1 " +
    "AND setting_value->>'status'='blocked' AND setting_value->>'authRecoveryRequired'='true' " +
    "AND setting_value->>'authRecoveryProvider'=$2 RETURNING setting_key",
    [ownerUserId,providerIdValue,new Date().toISOString(),
      "The " + providerIdValue + " connection has been securely restored and verified. Resume the saved mission from its persisted progress; do not ask the owner to repeat the original request."]
  );
  for (const row of result.rows) {
    const taskId=String(row.setting_key).split(":").at(-1);
    await pool.query(
      "INSERT INTO bot_settings (setting_key,setting_value) VALUES ($1,$2::jsonb) ON CONFLICT (setting_key) DO NOTHING",
      ["devora_audit:"+ownerUserId+":"+taskId+":"+providerIdValue+"-reconnected",JSON.stringify({
        tool:"platform_auth_recovery",risk:"read",status:"verified_and_resumed",
        provider:providerIdValue,createdAt:new Date().toISOString()
      })]
    );
  }
  return result.rowCount;
}

async function validateAndSaveBearerToken(pool, ownerUserId, provider, token) {
  if (!provider.apiBaseUrl || !provider.validationPath) {
    throw new Error("This connector needs an administrator-configured API base URL and validationPath before token sign-in.");
  }
  const validationUrl = new URL(provider.validationPath, provider.apiBaseUrl + "/");
  const baseUrl = new URL(provider.apiBaseUrl);
  if (validationUrl.origin !== baseUrl.origin) throw new Error("The token validation endpoint is outside the connector API host.");
  const headers = {Accept:"application/json"};
  headers[provider.authHeader || "Authorization"] = (provider.authHeader === "Authorization" ? "Bearer " : "") + token;
  if (provider.apiKeyHeader) headers[provider.apiKeyHeader] = token;
  const response = await fetch(validationUrl, {method:"GET",headers,signal:AbortSignal.timeout(15000),redirect:"error"});
  if (!response.ok) throw new Error("The platform rejected this access token (HTTP " + response.status + "). Check its permissions and try again.");
  await setSetting(pool, connectionKey(ownerUserId,provider.id), {
    encryptedCredentials:encrypt({accessToken:token,apiBaseUrl:provider.apiBaseUrl}),
    providerId:provider.id, connectedAt:new Date().toISOString()
  });
  await recordPlatformAuthEvent(pool,ownerUserId,provider,"bearer_reconnect","succeeded","The replacement bearer credential passed its validation endpoint.");
  const resumed=await resumeBlockedPlatformTasks(pool,ownerUserId,provider.id);
  return resumed;
}

export async function handlePendingPlatformToken({pool,sock,msg,text,jid,ownerUserId}) {
  if (!ownerUserId || !text || jid?.endsWith("@g.us")) return false;
  const key = pendingTokenKey(ownerUserId);
  const pending = await getSetting(pool,key);
  if (!pending) return false;
  if (Number(pending.expiresAt || 0) < Date.now()) {
    await pool.query("DELETE FROM bot_settings WHERE setting_key=$1",[key]);
    await reply(sock,jid,msg,"⌛ Your platform connection request expired. Send > Connect my platform to start again.");
    return true;
  }
  const token = String(text).trim();
  if (!token || token.startsWith(">") || token.startsWith(".")) return false;
  await pool.query("DELETE FROM bot_settings WHERE setting_key=$1",[key]);
  try {
    const provider = loadProviders().find(item => item.id === providerId(pending.providerId));
    if (!provider || provider.authType !== "bearer") throw new Error("That connector is no longer available.");
    if (token.length < 8 || token.length > 8000 || /\s/.test(token)) throw new Error("That doesn't look like a valid access token. Start the connection again and send only the token.");
    await validateAndSaveBearerToken(pool,ownerUserId,provider,token);
    await reply(sock,jid,msg,"✅ " + provider.name + " connected successfully. The access token was validated and encrypted before storage. JASPER and DEVORA can now use its registered actions.");
  } catch (error) {
    console.warn("[Integrations] Token connection failed:",error?.message || error);
    await reply(sock,jid,msg,"❌ I couldn't connect that platform: " + String(error?.message || error).slice(0,260));
  }
  return true;
}

export async function listPlatformConnections(pool, ownerUserId) {
  const providers = loadProviders();
  const connected = [];
  for (const provider of providers) {
    const saved = await getSetting(pool, connectionKey(ownerUserId, provider.id));
    connected.push({ id:provider.id, name:provider.name, connected:Boolean(saved?.encryptedCredentials), authType:provider.authType });
  }
  for (const [id, name] of [["github","GitHub"],["vercel","Vercel"]]) {
    const key = id + "_connection:" + ownerUserId;
    const saved = await getSetting(pool, key);
    connected.push({ id, name, connected:Boolean(saved?.encryptedToken), native:true });
  }
  return connected;
}

export async function listPlatformActions() {
  return loadProviders().map(provider => ({
    provider:provider.id,
    name:provider.name,
    actions:provider.actions.map(({id,description,method,pathParams,queryKeys,bodyKeys,allowDestructive}) => ({id,description,method,pathParams,queryKeys,bodyKeys,requiresExplicitIntent:method === "DELETE" || allowDestructive}))
  }));
}

export async function handleIntegrationsCommand({ pool, sock, msg, text, jid, ownerUserId }) {
  const input = String(text || "").trim();
  if (!/^\.integrations(?:\s|$)/i.test(input)) return false;
  if (jid.endsWith("@g.us")) {
    await reply(sock, jid, msg, "🔒 Platform connections are private. Please DM me to manage integrations.");
    return true;
  }
  if (!ownerUserId) {
    await reply(sock, jid, msg, "I couldn't identify your WhatsApp account safely.");
    return true;
  }
  const parts = input.replace(/^\.integrations\s*/i, "").trim().split(/\s+/).filter(Boolean);
  const action = (parts.shift() || "help").toLowerCase();
  try {
    const providers = loadProviders();
    if (action === "help" || action === "list") {
      const lines = providers.map(p => p.id + " — " + p.name + " (" + p.authType + ")");
      await reply(sock, jid, msg, [
        "🔌 JASPER / DEVORA PLATFORM INTEGRATIONS",
        "",
        lines.length ? lines.join("\n") : "No custom providers are configured yet.",
        "",
        ".integrations connect <provider> — Connect with secure OAuth",
        ".integrations token <provider> <token> — Save a private API token",
        ".integrations status — View connected platforms",
        ".integrations disconnect <provider> — Remove a connection",
        "",
        "Available providers and actions are configured by the administrator. Credentials are encrypted before storage."
      ].join("\n"));
      return true;
    }
    if (action === "status") {
      const items = await listPlatformConnections(pool, ownerUserId);
      await reply(sock, jid, msg, "🔌 YOUR PLATFORM CONNECTIONS\n\n" + items.map(p => (p.connected ? "✅ " : "⚪ ") + p.name + (p.native ? " (built-in)" : "")).join("\n"));
      return true;
    }
    if (action === "connect") {
      const id = providerId(parts[0]);
      const provider = providers.find(p => p.id === id);
      if (!provider) throw new Error("That provider is not configured.");
      if (provider.authType === "bearer") {
        if (!provider.apiBaseUrl || !provider.validationPath) throw new Error("This connector needs an administrator-configured API base URL and validationPath before users can connect with an access token.");
        await setSetting(pool,pendingTokenKey(ownerUserId),{providerId:id,expiresAt:Date.now() + 5 * 60 * 1000});
        await reply(sock,jid,msg,"🔐 To connect " + provider.name + ", send your Access Token as your next private message. I will validate it before saving it. Do not send tokens in groups. This request expires in 5 minutes.");
        return true;
      }
      const clientId = process.env[provider.clientIdEnv];
      if (!clientId) throw new Error("The administrator has not configured the OAuth client ID for " + provider.name + ".");
      const state = randomBytes(32).toString("hex");
      await setSetting(pool, "platform_oauth_state:" + state, {
        ownerUserId, providerId:id, expiresAt:Date.now() + STATE_TTL_MS
      });
      const url = new URL(provider.authorizeUrl);
      url.searchParams.set("client_id", clientId);
      url.searchParams.set("redirect_uri", provider.redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("state", state);
      if (provider.scopes.length) url.searchParams.set("scope", provider.scopes.join(" "));
      if (id === "google") {
        url.searchParams.set("access_type","offline");
        url.searchParams.set("prompt","consent");
      }
      if (id === "dropbox") url.searchParams.set("token_access_type","offline");
      await sock.sendMessage(jid, {
        text:"🔐 Connect " + provider.name + " using the secure authorisation page. This link expires in 10 minutes.",
        footer:"DEVORA Integrations",
        nativeFlow:[{text:"Connect " + provider.name,url:url.toString()}]
      }, msg ? { quoted:msg } : {});
      return true;
    }
    if (action === "token") {
      const id = providerId(parts.shift());
      const provider = providers.find(p => p.id === id);
      const token = parts.join(" ").trim();
      if (!provider || provider.authType !== "bearer") throw new Error("That provider is not configured for API-token authentication.");
      if (!token || token.length < 8 || token.length > 8000 || /\s/.test(token)) throw new Error("Provide only a valid API token.");
      await validateAndSaveBearerToken(pool,ownerUserId,provider,token);
      await reply(sock,jid,msg,"✅ " + provider.name + " token validated and saved securely.");
      return true;
    }
    if (action === "disconnect") {
      const id = providerId(parts[0]);
      const provider = providers.find(p => p.id === id);
      if (!provider) throw new Error("That provider is not configured.");
      await pool.query("DELETE FROM bot_settings WHERE setting_key=$1", [connectionKey(ownerUserId,id)]);
      await reply(sock, jid, msg, "🔌 " + provider.name + " has been disconnected.");
      return true;
    }
    await reply(sock, jid, msg, "Unknown integration action. Send .integrations help.");
    return true;
  } catch (error) {
    console.error("[Integrations] Command failed:", error?.message || error);
    await reply(sock, jid, msg, "❌ Integration error: " + String(error?.message || error).slice(0,300));
    return true;
  }
}

export async function handlePlatformCallback({ pool, req, res, sock }) {
  // Google/Dropbox can keep the original Render redirect URI registered while
  // the browser is forwarded to the current branded domain. Keep the original
  // redirect_uri for the token exchange: OAuth providers require an exact match.
  const forwardBase = String(process.env.OAUTH_CALLBACK_FORWARD_BASE_URL || "").trim();
  if (forwardBase) {
    let target;
    try {
      target = new URL(forwardBase);
      if (target.protocol !== "https:" || target.username || target.password ||
          (target.pathname !== "/" && target.pathname !== "") || target.search || target.hash) {
        throw new Error("OAUTH_CALLBACK_FORWARD_BASE_URL must be an HTTPS origin without a path, query or fragment.");
      }
    } catch (error) {
      console.error("[Integrations] Invalid OAuth callback forwarding URL:", error?.message || error);
      return res.status(500).send("OAuth callback forwarding is not configured correctly.");
    }
    const incomingHost = String(req.get("host") || "").toLowerCase();
    if (target.host.toLowerCase() !== incomingHost) {
      const incomingPath = String(req.originalUrl || req.url || "/integrations/callback");
      let destination;
      try {
        destination = new URL(incomingPath, target.origin);
      } catch {
        return res.status(400).send("Invalid OAuth callback URL.");
      }
      if (destination.pathname !== "/integrations/callback") {
        return res.status(400).send("Invalid OAuth callback path.");
      }
      res.set("Cache-Control", "no-store");
      return res.redirect(302, destination.toString());
    }
  }

  const state = String(req.query.state || "");
  const code = String(req.query.code || "");
  if (!/^[a-f0-9]{64}$/.test(state) || !code) return res.status(400).send("Invalid integration authorisation response.");
  const consumed = await pool.query(
    "DELETE FROM bot_settings WHERE setting_key=$1 RETURNING setting_value",
    ["platform_oauth_state:" + state]
  );
  const stateData = consumed.rows[0]?.setting_value;
  if (!stateData?.ownerUserId || Number(stateData.expiresAt) < Date.now()) return res.status(400).send("This one-time integration link has expired.");
  try {
    const provider = loadProviders().find(p => p.id === providerId(stateData.providerId));
    if (!provider || provider.authType !== "oauth2") throw new Error("Integration provider is no longer configured.");
    const data = await exchangeOAuthToken(provider,{grant_type:"authorization_code",code,redirect_uri:provider.redirectUri});
    const credentials = {
      accessToken:data.access_token,
      apiBaseUrl:provider.apiBaseUrl,
      refreshToken:data.refresh_token || null,
      tokenType:data.token_type || "Bearer",
      expiresAt:data.expires_in ? Date.now() + Number(data.expires_in) * 1000 : null
    };
    await setSetting(pool, connectionKey(stateData.ownerUserId,provider.id), {
      encryptedCredentials:encrypt(credentials),
      providerId:provider.id, connectedAt:new Date().toISOString()
    });
    await recordPlatformAuthEvent(pool,stateData.ownerUserId,provider,"oauth_reconnect","succeeded","OAuth authorization completed and credentials were encrypted.");
    const resumedTasks=await resumeBlockedPlatformTasks(pool,stateData.ownerUserId,provider.id);
    if (sock) await sock.sendMessage(stateData.ownerUserId,{text:"✅ " + provider.name + " is now connected to JASPER and DEVORA." + (resumedTasks ? "\n\nI verified the connection and resumed " + resumedTasks + " saved mission(s)." : "")}).catch(() => {});
    return res.status(200).send('<!doctype html><html><meta name="viewport" content="width=device-width"><title>Connected</title><body style="font-family:system-ui;background:#0b1220;color:#e5e7eb;padding:48px;text-align:center"><h1>✓ ' + provider.name.replace(/[&<>"]/g,"") + ' connected</h1><p>You can return to WhatsApp.</p></body></html>');
  } catch (error) {
    console.error("[Integrations] OAuth callback failed:",error?.message || error);
    return res.status(500).send("Could not complete the platform connection. Return to WhatsApp and try again.");
  }
}

async function getCredentials(pool, ownerUserId, provider, options = {}) {
  const saved = await getSetting(pool, connectionKey(ownerUserId,provider.id));
  if (!saved?.encryptedCredentials) throw new Error("Connect " + provider.name + " first using .integrations connect " + provider.id + ".");
  const credentials = decrypt(saved.encryptedCredentials);
  const needsRefresh = options.forceRefresh === true ||
    (credentials.expiresAt && Number(credentials.expiresAt) <= Date.now() + 60000);
  if (needsRefresh) {
    if (!credentials.refreshToken || provider.authType !== "oauth2") {
      await recordPlatformAuthEvent(pool,ownerUserId,provider,"refresh","reauthorization_required","No usable OAuth refresh credential is available.");
      throw platformAuthError(provider,"The " + provider.name + " access credential was rejected and cannot be refreshed automatically. Secure reconnection is required.");
    }
    let refreshed;
    try {
      refreshed = await exchangeOAuthToken(provider,{grant_type:"refresh_token",refresh_token:credentials.refreshToken});
    } catch {
      await recordPlatformAuthEvent(pool,ownerUserId,provider,"refresh","failed","The provider rejected or could not renew the stored refresh credential.");
      throw platformAuthError(provider,"The " + provider.name + " refresh credential is no longer valid. Secure reconnection is required.");
    }
    const nextCredentials = {
      ...credentials,
      accessToken:refreshed.access_token,
      refreshToken:refreshed.refresh_token || credentials.refreshToken,
      tokenType:refreshed.token_type || credentials.tokenType || "Bearer",
      expiresAt:refreshed.expires_in ? Date.now() + Number(refreshed.expires_in) * 1000 : null
    };
    await setSetting(pool,connectionKey(ownerUserId,provider.id),{
      ...saved,encryptedCredentials:encrypt(nextCredentials)
    });
    await recordPlatformAuthEvent(pool,ownerUserId,provider,"refresh","succeeded","OAuth access credentials were renewed securely.");
    return nextCredentials;
  }
  return credentials;
}

function selectKeys(source, allowedKeys, label) {
  if (!source || typeof source !== "object" || Array.isArray(source)) throw new Error(label + " must be an object.");
  const output = {};
  for (const [key,value] of Object.entries(source)) {
    if (!allowedKeys.includes(key)) throw new Error(label + " contains an unsupported field: " + key);
    if (key === "contentBase64" && typeof value === "string") {
      if (value.length > 14 * 1024 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new Error(label + " file content is invalid or too large.");
      if (Buffer.from(value,"base64").length > 10 * 1024 * 1024) throw new Error(label + " file content exceeds the 10 MB limit.");
    } else if (typeof value === "string" && value.length > 4000) throw new Error(label + " values are too large.");
    output[key] = value;
  }
  return output;
}

export async function executePlatformAction(pool, ownerUserId, args) {
  const provider = loadProviders().find(p => p.id === providerId(args.provider));
  if (!provider) throw new Error("That platform integration is not configured.");
  const action = provider.actions.find(item => item.id === String(args.action || ""));
  if (!action) throw new Error("That action is not enabled for " + provider.name + ".");
  if ((action.method === "DELETE" || action.allowDestructive) && args.explicit_user_intent !== true) {
    throw new Error("This operation requires a clear, explicit request from the user. Do not infer permission for destructive platform changes.");
  }
  let credentials = await getCredentials(pool,ownerUserId,provider);
  let endpoint = action.path.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match,key) => {
    if (!action.pathParams.includes(key) || args.pathParams?.[key] === undefined) throw new Error("Missing allowed path parameter: " + key);
    return encodeURIComponent(String(args.pathParams[key]));
  });
  if (/[{}]/.test(endpoint)) throw new Error("The action path contains an unresolved parameter.");
  const apiBaseUrl = credentials.apiBaseUrl || provider.apiBaseUrl;
  if (!apiBaseUrl) throw new Error("This platform connection has no API base URL.");
  const targetOrigin = action.apiHost ? "https://" + action.apiHost : apiBaseUrl;
  if (action.apiHost && !provider.allowedHosts.includes(action.apiHost)) throw new Error("The action API host is not allowlisted.");
  const url = new URL(targetOrigin + endpoint);
  const allowedOrigins = [new URL(apiBaseUrl).origin,...provider.allowedHosts.map(host=>"https://"+host)];
  if (!allowedOrigins.includes(url.origin)) throw new Error("The platform API destination is not allowed.");
  const query = selectKeys(args.query || {},action.queryKeys,"Query");
  for (const [key,value] of Object.entries(query)) url.searchParams.set(key,String(value));
  const body = selectKeys(args.body || {},action.bodyKeys,"Body");
  const measuredBody = {...body}; delete measuredBody.contentBase64;
  if (Buffer.byteLength(JSON.stringify(measuredBody),"utf8") > 20000) throw new Error("The platform request body is too large.");
  let requestBody = null;
  let contentType = "application/json";
  let extraHeaders = {};
  if (action.mode === "google_gmail_send" || action.mode === "google_gmail_draft") {
    const clean = value => String(value || "").replace(/[\\r\\n]+/g," ").trim();
    if (!body.to || !body.subject || !body.body) throw new Error("Email recipient, subject and body are required.");
    const mime = "To: " + clean(body.to) + "\\r\\nSubject: " + clean(body.subject) + "\\r\\nMIME-Version: 1.0\\r\\nContent-Type: text/plain; charset=UTF-8\\r\\nContent-Transfer-Encoding: 8bit\\r\\n\\r\\n" + String(body.body);
    const raw = Buffer.from(mime,"utf8").toString("base64url");
    requestBody = JSON.stringify(action.mode === "google_gmail_draft" ? {message:{raw}} : {raw});
  } else if (action.mode === "google_drive_text") {
    if (!body.name || (typeof body.content !== "string" && typeof body.contentBase64 !== "string")) throw new Error("A file name and file content are required.");
    const boundary = "jasper_" + randomBytes(12).toString("hex");
    const metadata = {name:String(body.name).slice(0,180),mimeType:String(body.mimeType || "text/plain").slice(0,120)};
    if (Array.isArray(body.parents)) metadata.parents = body.parents.slice(0,5).map(String);
    const fileBytes = typeof body.contentBase64 === "string" ? Buffer.from(body.contentBase64,"base64") : Buffer.from(body.content,"utf8");
    requestBody = Buffer.concat([
      Buffer.from("--"+boundary+"\\r\\nContent-Type: application/json; charset=UTF-8\\r\\n\\r\\n"+JSON.stringify(metadata)+"\\r\\n--"+boundary+"\\r\\nContent-Type: "+metadata.mimeType+"\\r\\n\\r\\n"),
      fileBytes,
      Buffer.from("\\r\\n--"+boundary+"--")
    ]);
    contentType = "multipart/related; boundary="+boundary;
    if (!url.searchParams.has("uploadType")) url.searchParams.set("uploadType","multipart");
  } else if (action.mode === "dropbox_upload") {
    if (!body.path || (typeof body.content !== "string" && typeof body.contentBase64 !== "string")) throw new Error("A Dropbox path and file content are required.");
    const filePath = String(body.path);
    if (!filePath.startsWith("/") || filePath.includes("..")) throw new Error("Use a safe absolute Dropbox file path.");
    extraHeaders["Dropbox-API-Arg"] = JSON.stringify({path:filePath,mode:"add",autorename:true,mute:false});
    requestBody = typeof body.contentBase64 === "string" ? Buffer.from(body.contentBase64,"base64") : Buffer.from(body.content,"utf8");
    contentType = "application/octet-stream";
  } else if (action.method !== "GET" && action.method !== "DELETE") {
    requestBody = JSON.stringify(body);
  }
  const sendRequest = activeCredentials => {
    const headers = {Accept:"application/json"};
    headers[provider.authHeader || "Authorization"] = (provider.authHeader === "Authorization" ? (activeCredentials.tokenType || "Bearer") + " " : "") + activeCredentials.accessToken;
    if (provider.apiKeyHeader) headers[provider.apiKeyHeader] = activeCredentials.accessToken;
    Object.assign(headers,extraHeaders);
    if (requestBody !== null) headers["Content-Type"] = contentType;
    return fetch(url,{
      method:action.method,
      headers,
      ...(requestBody === null ? {} : {body:requestBody}),
      signal:AbortSignal.timeout(20000),
      redirect:"error"
    });
  };
  let response = await sendRequest(credentials);
  if (response.status === 401) {
    credentials = await getCredentials(pool,ownerUserId,provider,{forceRefresh:true});
    response = await sendRequest(credentials);
  }
  if (response.status === 401) throw platformAuthError(provider,"The " + provider.name + " service rejected the renewed credential. Secure reconnection is required.");
  if (response.status === 403) throw new Error(provider.name + " authenticated the account but denied this action. Check the account's permissions for this operation.");
  const declaredLength = Number(response.headers.get("content-length") || 0);
  if (declaredLength > MAX_RESPONSE_BYTES) throw new Error("The platform response was too large to process.");
  const raw = await response.text();
  if (Buffer.byteLength(raw,"utf8") > MAX_RESPONSE_BYTES) throw new Error("The platform response was too large to process.");
  let result;
  try { result = raw ? JSON.parse(raw) : {ok:true}; } catch { result = {text:raw.slice(0,MAX_RESPONSE_BYTES)}; }
  if (!response.ok) throw new Error(provider.name + " API returned HTTP " + response.status + ": " + String(result?.message || result?.error || raw).slice(0,300));
  return {provider:provider.name,action:action.id,method:action.method,result};
}
