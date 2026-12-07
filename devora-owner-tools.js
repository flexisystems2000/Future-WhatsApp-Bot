import { randomUUID } from "node:crypto";

const TASK_PREFIX = "devora_saved_task:";
const EMAIL_PREFIX = "devora_email_draft:";

function ownerKey(prefix, ownerUserId, id) {
  return prefix + ownerUserId + ":" + id;
}

async function saveRecord(pool, key, value) {
  await pool.query(
    "INSERT INTO bot_settings (setting_key,setting_value) VALUES ($1,$2::jsonb) ON CONFLICT (setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,updated_at=NOW()",
    [key,JSON.stringify(value)]
  );
}

async function listRecords(pool, prefix, ownerUserId, limit=25) {
  const result = await pool.query(
    "SELECT setting_key,setting_value,updated_at FROM bot_settings WHERE setting_key LIKE $1 ORDER BY updated_at DESC LIMIT $2",
    [prefix + ownerUserId + ":%",limit]
  );
  return result.rows.map(row => ({
    id:String(row.setting_key).slice((prefix + ownerUserId + ":").length),
    ...(row.setting_value || {}),
    updatedAt:row.updated_at
  }));
}

export async function executeOwnerTool(pool, ownerUserId, name, args={}) {
  if (!ownerUserId) throw new Error("Owner identity is required.");
  if (name === "save_task") {
    const title = String(args.title || "").trim().slice(0,160);
    if (title.length < 3) throw new Error("A task title must contain at least 3 characters.");
    const task = {
      title,
      notes:String(args.notes || "").trim().slice(0,3000),
      dueDate:String(args.due_date || "").trim().slice(0,80),
      priority:["low","normal","high"].includes(args.priority) ? args.priority : "normal",
      status:"open",
      createdAt:new Date().toISOString()
    };
    const id = randomUUID();
    await saveRecord(pool,ownerKey(TASK_PREFIX,ownerUserId,id),task);
    return {saved:true,task_id:id,...task};
  }
  if (name === "list_saved_tasks") {
    const tasks = await listRecords(pool,TASK_PREFIX,ownerUserId,40);
    return {count:tasks.length,tasks};
  }
  if (name === "update_saved_task") {
    const id = String(args.task_id || "");
    if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error("Use the task ID returned when the task was saved.");
    const key = ownerKey(TASK_PREFIX,ownerUserId,id);
    const found = await pool.query("SELECT setting_value FROM bot_settings WHERE setting_key=$1",[key]);
    if (!found.rowCount) throw new Error("That saved task was not found.");
    const status = String(args.status || "");
    if (!["open","in_progress","completed"].includes(status)) throw new Error("Task status must be open, in_progress or completed.");
    const updated = {...found.rows[0].setting_value,status,updatedAt:new Date().toISOString()};
    await saveRecord(pool,key,updated);
    return {updated:true,task_id:id,...updated};
  }
  if (name === "draft_email") {
    const subject = String(args.subject || "").trim().slice(0,180);
    const body = String(args.body || "").trim().slice(0,12000);
    if (!subject || body.length < 5) throw new Error("An email subject and body are required.");
    const draft = {
      to:String(args.to || "").trim().slice(0,320),
      subject,
      body,
      createdAt:new Date().toISOString()
    };
    const id = randomUUID();
    await saveRecord(pool,ownerKey(EMAIL_PREFIX,ownerUserId,id),draft);
    return {saved:true,draft_id:id,...draft,note:"Saved as an email draft. No email has been sent."};
  }
  if (name === "list_email_drafts") {
    const drafts = await listRecords(pool,EMAIL_PREFIX,ownerUserId,25);
    return {count:drafts.length,drafts};
  }
  throw new Error("Unknown owner workspace action.");
}
