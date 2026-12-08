import OpenAI from "openai";
import { randomUUID } from "node:crypto";
import { listPlatformActions, executePlatformAction } from "./platform-integrations.js";

const PENDING_PREFIX = "jasper_pending:";
const MAX_TOOL_ROUNDS = 4;

async function getPending(pool, ownerUserId) {
  const result = await pool.query("SELECT setting_value FROM bot_settings WHERE setting_key=$1", [PENDING_PREFIX + ownerUserId]);
  return result.rows[0]?.setting_value || null;
}

async function setPending(pool, ownerUserId, value) {
  await pool.query(
    "INSERT INTO bot_settings (setting_key,setting_value) VALUES ($1,$2::jsonb) ON CONFLICT (setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,updated_at=NOW()",
    [PENDING_PREFIX + ownerUserId, JSON.stringify(value)]
  );
}

async function clearPending(pool, ownerUserId) {
  await pool.query("DELETE FROM bot_settings WHERE setting_key=$1", [PENDING_PREFIX + ownerUserId]);
}

async function send(sock, jid, msg, text) {
  await sock.sendMessage(jid, { text }, msg ? { quoted: msg } : {});
}

function isSensitiveAction(call) {
  const provider = String(call?.provider || "").toLowerCase();
  const action = String(call?.action || "").toLowerCase();
  return (provider === "google" && /^(?:calendar_create_event|calendar_update_event|calendar_delete_event)$/.test(action)) ||
    (provider === "google" && action === "gmail_send");
}

function parseToolArguments(raw) {
  const value = JSON.parse(raw || "{}");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("JASPER returned invalid action arguments.");
  return value;
}

export async function handlePendingJasperAction({pool,sock,msg,text,jid,ownerUserId}) {
  if (!ownerUserId || jid?.endsWith("@g.us")) return false;
  const pending = await getPending(pool, ownerUserId);
  if (!pending) return false;
  if (Date.now() - Number(pending.createdAt || 0) > 10 * 60 * 1000) {
    await clearPending(pool, ownerUserId);
    await send(sock,jid,msg,"⌛ That JASPER confirmation expired. Please repeat the request.");
    return true;
  }
  const input = String(text || "").trim();
  if (!/^(?:jasper\s+)?(?:confirm|yes|go ahead|proceed|cancel|no|stop)[.! ]*$/i.test(input)) return false;
  await clearPending(pool, ownerUserId);
  if (/^(?:jasper\s+)?(?:cancel|no|stop)/i.test(input)) {
    await send(sock,jid,msg,"JASPER: Cancelled. No changes were made.");
    return true;
  }
  try {
    const result = await executePlatformAction(pool, ownerUserId, pending.action);
    await send(sock,jid,msg,"✅ JASPER completed the confirmed action.\n\n" + JSON.stringify(result.result).slice(0,1800));
  } catch (error) {
    console.error("[JASPER] Confirmed action failed:", error?.message || error);
    await send(sock,jid,msg,"❌ JASPER couldn't complete that action: " + String(error?.message || error).slice(0,350));
  }
  return true;
}

export async function handleJasperRequest({pool,sock,msg,text,jid,ownerUserId,downloadMedia,attachmentAvailable=false}) {
  const input = String(text || "").trim();
  if (!/^(?:jasper\b|\.jasper\b)/i.test(input)) return false;
  if (!ownerUserId) {
    await send(sock,jid,msg,"JASPER couldn't identify your WhatsApp account. Please try again in a private chat.");
    return true;
  }
  if (jid?.endsWith("@g.us")) {
    await send(sock,jid,msg,"🔒 JASPER handles Calendar, email and cloud files privately. Please DM me with the same request.");
    return true;
  }
  const prompt = input.replace(/^(?:jasper\b|\.jasper\b)[,: ]*/i,"").trim();
  if (!prompt || /^(?:help|menu)$/i.test(prompt)) {
    await send(sock,jid,msg,[
      "✨ JASPER — PERSONAL PRODUCTIVITY AGENT",
      "",
      "• Schedule and manage Google Calendar events",
      "• Draft emails and send them after your confirmation",
      "• Save and find documents in Google Drive",
      "• Upload and find files in Dropbox",
      "",
      "Connect accounts with: .integrations connect google",
      "Connect Dropbox with: .integrations connect dropbox",
      "Check connections: .integrations status",
      "",
      "Example: JASPER, draft an email to my lecturer about tomorrow's class."
    ].join("\n"));
    return true;
  }

  const apiKey = (process.env.XKIRO_API_KEY || "").trim();
  if (!apiKey) {
    await send(sock,jid,msg,"JASPER is not configured yet. The administrator must add XKIRO_API_KEY to the Render environment.");
    return true;
  }

  try {
    const actions = await listPlatformActions();
    const available = actions.flatMap(provider => provider.actions.map(action => ({
      provider:provider.provider, action:action.id, description:action.description,
      method:action.method, pathParams:action.pathParams, queryKeys:action.queryKeys,
      bodyKeys:action.bodyKeys, requiresExplicitIntent:action.requiresExplicitIntent
    })));
    if (!available.length) {
      await send(sock,jid,msg,"JASPER's productivity connectors are not configured yet. The administrator must configure Google and Dropbox OAuth providers and their allowed actions on Render.");
      return true;
    }

    const client = new OpenAI({apiKey,baseURL:"https://api.xkiro.com/v1"});
    const tool = {
      type:"function",
      function:{
        name:"platform_action",
        description:"Execute one registered action on a connected Google or Dropbox account. Only use actions listed in the supplied allowlist. Never claim success unless the tool returns success.",
        parameters:{
          type:"object",
          additionalProperties:false,
          properties:{
            provider:{type:"string",enum:[...new Set(available.map(a=>a.provider))]},
            action:{type:"string",enum:available.map(a=>a.action)},
            pathParams:{type:"object",additionalProperties:{type:"string"}},
            query:{type:"object",additionalProperties:{type:["string","number","boolean"]}},
            body:{type:"object",additionalProperties:true},
            explicit_user_intent:{type:"boolean"}
          },
          required:["provider","action"]
        }
      }
    };
    const completion = await client.chat.completions.create({
      model:process.env.JASPER_MODEL || process.env.XKIRO_CHAT_MODEL || "qwen/qwen3.8-omni-flash:free",
      temperature:0.1,
      max_tokens:900,
      tools:[tool],
      tool_choice:"auto",
      messages:[
        {role:"system",content:[
          "You are JASPER, the personal productivity agent inside Future WhatsApp Bot.",
          "Help the user with Google Calendar, Gmail, Google Drive and Dropbox using only the registered platform actions.",
          "Never invent connected accounts, events, emails, documents, files, or successful results.",
          "Only call an action when the user's intent and required details are clear. Ask one concise follow-up if required fields are missing.",
          "For Nigerian users, interpret unspecified local event times in Africa/Lagos and include an ISO 8601 date-time with the +01:00 offset. Ask for a missing date, start time or duration instead of guessing.",
          "For email, create a draft first if a draft action exists. Never send an email without asking the user to review the recipient, subject and body and then confirm.",
          "Every calendar create/update/delete action requires confirmation before execution. The host will enforce this.",
          "Do not expose credentials, access tokens, OAuth state, or internal provider errors.",
          "Use only the allowlisted action IDs and allowed fields below. Never fabricate API paths or tool names.",
          "If a WhatsApp file attachment is available, use the relevant Google Drive or Dropbox upload action when the user asks to save it. The host securely supplies the file bytes; never ask the model to invent or encode file bytes.",
          "If the user asks to save a WhatsApp attachment but no attachment is available, ask them to send the file."
        ].join("\n")},
        {role:"user",content:"Available actions (authoritative allowlist):\n"+JSON.stringify(available)+"\n\nUser request: "+prompt}
      ]
    });

    const message = completion.choices?.[0]?.message;
    const calls = message?.tool_calls || [];
    if (!calls.length) {
      await send(sock,jid,msg,String(message?.content || "I need a little more information to do that.").slice(0,2500));
      return true;
    }
    if (calls.length > MAX_TOOL_ROUNDS) throw new Error("JASPER requested too many actions at once.");
    for (const call of calls) {
      if (call.type !== "function" || call.function?.name !== "platform_action") throw new Error("JASPER returned an unsupported tool call.");
      const args = parseToolArguments(call.function.arguments);
      const registered = available.find(item=>item.provider===args.provider && item.action===args.action);
      if (!registered) throw new Error("That action is not registered.");
      if (registered.requiresExplicitIntent && args.explicit_user_intent !== true) throw new Error("Please clearly confirm that you want this change.");
      if (["drive_upload_text","dropbox_upload_text"].includes(args.action) && attachmentAvailable && typeof downloadMedia === "function") {
        const media = await downloadMedia();
        if (!media?.buffer?.length) throw new Error("I couldn't download the attached WhatsApp file.");
        if (media.buffer.length > 10 * 1024 * 1024) throw new Error("JASPER supports WhatsApp file uploads up to 10 MB.");
        const safeName = String(media.fileName || "whatsapp-file").split(/[\\\\/]/).pop().replace(/[^a-zA-Z0-9._-]/g,"_").slice(0,120) || "whatsapp-file";
        args.body = args.body && typeof args.body === "object" ? args.body : {};
        args.body.contentBase64 = media.buffer.toString("base64");
        if (args.action === "drive_upload_text") {
          args.body.name = safeName;
          args.body.mimeType = String(media.mimeType || "application/octet-stream").slice(0,120);
        }
        if (args.action === "dropbox_upload_text") args.body.path = "/" + safeName;
      }
      if (isSensitiveAction(args)) {
        await setPending(pool,ownerUserId,{id:randomUUID(),action:args,createdAt:Date.now()});
        const details = args.body || {};
        await send(sock,jid,msg,"⚠️ JASPER needs your confirmation before making this change.\n\n"+JSON.stringify(details).slice(0,1400)+"\n\nReply CONFIRM to proceed or CANCEL to stop.");
        return true;
      }
      const result = await executePlatformAction(pool,ownerUserId,args);
      await send(sock,jid,msg,"✅ JASPER completed "+result.provider+" action: "+result.action+".\n\n"+JSON.stringify(result.result).slice(0,1600));
    }
  } catch (error) {
    console.error("[JASPER] Request failed:",error?.message || error);
    const message = String(error?.message || error);
    await send(sock,jid,msg,"❌ JASPER couldn't complete that request: "+message.slice(0,400));
  }
  return true;
}
