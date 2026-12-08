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
      apiBaseUrl:"https://www.googleapis.com", authorizeUrl:"https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl:"https://oauth2.googleapis.com/token", clientIdEnv:"GOOGLE_CLIENT_ID", clientSecretEnv:"GOOGLE_CLIENT_SECRET",
      scopes:[
        "https://www.googleapis.com/auth/calendar.events",
        "https://www.googleapis.com/auth/gmail.compose",
        "https://www.googleapis.com/auth/gmail.send",
        "https://www.googleapis.com/auth/drive.file"
      ],
      actions:[
        {id:"calendar_list_events",description:"List events from the primary Google Calendar",method:"GET",path:"/calendar/v3/calendars/primary/events",queryKeys:["timeMin","timeMax","maxResults","orderBy"]},
        {id:"calendar_create_event",description:"Create an event in the primary Google Calendar",method:"POST",path:"/calendar/v3/calendars/primary/events",bodyKeys:["summary","description","location","start","end","attendees","reminders"]},
        {id:"gmail_create_draft",description:"Create an email draft in Gmail",method:"POST",path:"/gmail/v1/users/me/drafts",bodyKeys:["to","subject","body"],mode:"google_gmail_draft"},
        {id:"gmail_send",description:"Send an email through Gmail",method:"POST",path:"/gmail/v1/users/me/messages/send",bodyKeys:["to","subject","body"],mode:"google_gmail_send"},
        {id:"drive_list_files",description:"Search files in Google Drive",method:"GET",path:"/drive/v3/files",queryKeys:["q","pageSize","orderBy","fields"]},
        {id:"drive_upload_text",description:"Save text content as a new file in Google Drive",method:"POST",path:"/upload/drive/v3/files",queryKeys:["uploadType"],bodyKeys:["name","mimeType","content","parents"],mode:"google_drive_text",apiHost:"www.googleapis.com"}
      ]
    },
    {
      id:"dropbox", name:"Dropbox", authType:"oauth2",
      apiBaseUrl:"https://api.dropboxapi.com", authorizeUrl:"https://www.dropbox.com/oauth2/authorize",
      tokenUrl:"https://api.dropbox.com/oauth2/token", clientIdEnv:"DROPBOX_CLIENT_ID", clientSecretEnv:"DROPBOX_CLIENT_SECRET",
      scopes:["files.content.read","files.content.write","account_info.read"],
      actions:[
        {id:"dropbox_list_files",description:"List files in a Dropbox folder",method:"POST",path:"/2/files/list_folder",bodyKeys:["path","recursive","limit"]},
        {id:"dropbox_upload_text",description:"Upload text content as a file to Dropbox",method:"POST",path:"/2/files/upload",bodyKeys:["path","content"],mode:"dropbox_upload",apiHost:"content.dropboxapi.com"}
      ]
    }
  ];
}

function loadProviders() {
  let raw = [];
  try { raw = JSON.parse(process.env.DEVORA_PLATFORM_PROVIDERS_JSON || "[]"); }
  catch { throw new Error("DEVORA_PLATFORM_PROVIDERS_JSON must contain valid JSON."); }
  if (!Array.isArray(raw)) throw new Error("DEVORA_PLATFORM_PROVIDERS_JSON must be a JSON array.");
  if (!raw.length) raw = defaultProductivityProviders();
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
      return {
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