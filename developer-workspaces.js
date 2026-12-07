import { createHmac } from "node:crypto";
import { Sandbox } from "@vercel/sandbox";

const MAX_COMMAND_LENGTH = 1800;
const COMMAND_TIMEOUT_MS = 120_000;
const OUTPUT_LIMIT = 2800;
const WORKDIR = "/tmp/future-whatsapp-workspace";

function getVercelConfig() {
  const token = process.env.VERCEL_TOKEN;
  const teamId = process.env.VERCEL_TEAM_ID;
  const projectId = process.env.VERCEL_PROJECT_ID;
  if (!token || !teamId || !projectId) {
    throw new Error("Developer workspaces are not configured yet. Add the Vercel access token and project settings to the bot environment.");
  }
  return { token, teamId, projectId };
}

function getWorkspaceName(ownerUserId) {
  const key = Buffer.from(process.env.AUTH_ENCRYPTION_KEY || "", "base64");
  if (key.length !== 32) throw new Error("Workspace identity key is unavailable.");
  const digest = createHmac("sha256", key).update(String(ownerUserId)).digest("hex");
  return "fwb-user-" + digest.slice(0, 24);
}

function getTaskWorkspaceName(ownerUserId, taskId) {
  const key = Buffer.from(process.env.AUTH_ENCRYPTION_KEY || "", "base64");
  if (key.length !== 32) throw new Error("Workspace identity key is unavailable.");
  const digest = createHmac("sha256", key)
    .update(String(ownerUserId) + ":devora-task:" + String(taskId))
    .digest("hex");
  return "fwb-task-" + digest.slice(0, 24);
}

async function ensureTaskWorkspace(ownerUserId, taskId) {
  if (!ownerUserId || !taskId) throw new Error("A task-specific workspace identity is required.");
  const config = getVercelConfig();
  const name = getTaskWorkspaceName(ownerUserId, taskId);
  try {
    const sandbox = await getSandboxByName(name, config);
    return {sandbox,name,created:false};
  } catch {
    let sandbox;
    try {
      sandbox = await Sandbox.create({
        name,
        ...sandboxAuth(config),
        image: "vercel/sandbox/universal",
        resources: { vcpus: 1 },
        region: "cpt1",
        timeout: 45 * 60 * 1000,
        persistent: true,
        networkPolicy: "allow-all",
        tags: { product: "future-whatsapp-bot", workspace: name, isolation: "devora-task" }
      });
    } catch (createError) {
      sandbox = await getSandboxByName(name, config).catch(() => { throw createError; });
    }
    return {sandbox,name,created:true};
  }
}

function sandboxAuth(config) {
  return { token: config.token, teamId: config.teamId, projectId: config.projectId };
}

export async function initializeDeveloperWorkspaces(pool) {
  // The runtime database role is intentionally not allowed to create schema objects.
  // The table is provisioned by the database owner; this only verifies access.
  await pool.query("SELECT owner_user_id FROM public.developer_workspaces LIMIT 0");
}

async function getWorkspaceRecord(pool, ownerUserId) {
  const result = await pool.query(
    "SELECT owner_user_id, sandbox_name, status, created_at, updated_at, last_used_at FROM developer_workspaces WHERE owner_user_id = $1",
    [ownerUserId]
  );
  return result.rows[0] || null;
}

async function getSandboxByName(name, config) {
  return Sandbox.get({ name, ...sandboxAuth(config) });
}

async function ensureWorkspace(pool, ownerUserId) {
  if (!ownerUserId) throw new Error("I could not identify your WhatsApp account.");
  const config = getVercelConfig();
  const existing = await getWorkspaceRecord(pool, ownerUserId);

  if (existing) {
    const sandbox = await getSandboxByName(existing.sandbox_name, config);
    await pool.query(
      "UPDATE developer_workspaces SET status = 'active', updated_at = NOW(), last_used_at = NOW() WHERE owner_user_id = $1",
      [ownerUserId]
    );
    return { sandbox, record: existing, created: false };
  }

  const name = getWorkspaceName(ownerUserId);
  let sandbox;
  try {
    sandbox = await getSandboxByName(name, config);
  } catch {
    try {
      sandbox = await Sandbox.create({
        name,
        ...sandboxAuth(config),
        image: "vercel/sandbox/universal",
        resources: { vcpus: 1 },
        region: "cpt1",
        timeout: 45 * 60 * 1000,
        persistent: true,
        networkPolicy: "allow-all",
        tags: { product: "future-whatsapp-bot", workspace: name }
      });
    } catch (createError) {
      sandbox = await getSandboxByName(name, config).catch(() => {
        throw createError;
      });
    }
  }

  const result = await pool.query(
    "INSERT INTO developer_workspaces (owner_user_id, sandbox_name, status) " +
    "VALUES ($1, $2, 'active') " +
    "ON CONFLICT (owner_user_id) DO UPDATE SET sandbox_name = EXCLUDED.sandbox_name, status = 'active', updated_at = NOW(), last_used_at = NOW() " +
    "RETURNING owner_user_id, sandbox_name, status, created_at, updated_at, last_used_at",
    [ownerUserId, name]
  );
  return { sandbox, record: result.rows[0], created: true };
}

export async function getDeveloperSandbox(pool, ownerUserId, taskId = null) {
  if (taskId) {
    const workspace = await ensureTaskWorkspace(ownerUserId, taskId);
    return workspace.sandbox;
  }
  const workspace = await ensureWorkspace(pool, ownerUserId);
  return workspace.sandbox;
}

export async function stopDeveloperSandbox(pool, ownerUserId, taskId = null) {
  if (taskId) {
    const name = getTaskWorkspaceName(ownerUserId, taskId);
    const sandbox = await getSandboxByName(name, getVercelConfig()).catch(() => null);
    if (!sandbox) return false;
    await sandbox.stop();
    return true;
  }
  const record = await getWorkspaceRecord(pool, ownerUserId);
  if (!record) return false;
  const sandbox = await getSandboxByName(record.sandbox_name, getVercelConfig());
  await sandbox.stop();
  await pool.query(
    "UPDATE developer_workspaces SET status = 'stopped', updated_at = NOW(), last_used_at = NOW() WHERE owner_user_id = $1",
    [ownerUserId]
  );
  return true;
}

function clipOutput(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  return text.length <= OUTPUT_LIMIT ? text : text.slice(0, OUTPUT_LIMIT) + "\n… output truncated.";
}

async function sendReply(sock, jid, msg, text) {
  await sock.sendMessage(jid, { text }, { quoted: msg });
}

export async function handleDeveloperCommand({ pool, sock, msg, text, jid, ownerUserId }) {
  const trimmed = String(text || "").trim();
  if (!/^\.dev(?:\s|$)/i.test(trimmed)) return false;

  if (jid.endsWith("@g.us")) {
    await sendReply(sock, jid, msg, "🔒 Developer workspaces are private. Please DM me to use .dev commands.");
    return true;
  }
  if (!ownerUserId) {
    await sendReply(sock, jid, msg, "I couldn't identify your WhatsApp account, so I can't safely assign a private workspace.");
    return true;
  }

  const args = trimmed.replace(/^\.dev\s*/i, "").trim();
  const [subcommand = "help"] = args.split(/\s+/);
  const action = subcommand.toLowerCase();

  if (action === "help" || action === "menu") {
    await sendReply(sock, jid, msg, [
      "🛠️ DEVORA WORKSPACE",
      "",
      ".dev start — Create your private Linux microVM workspace",
      ".dev status — Check your workspace",
      ".dev run <command> — Run a command inside your workspace",
      ".dev preview — Start your app and return a public preview URL (port 3000)",
      ".dev stop — Stop the VM and preserve its files",
      "",
      "Examples:",
      ".dev run node --version",
      ".dev run python --version",
      ".dev run git clone https://github.com/user/repo.git",
      ".dev run ls -la",
      "",
      "Commands run inside your isolated workspace, not on the bot's Render server. Keep passwords and access tokens out of command messages."
    ].join("\n"));
    return true;
  }

  try {
    if (action === "start") {
      const { created } = await ensureWorkspace(pool, ownerUserId);
      await sendReply(sock, jid, msg, created
        ? "✅ Your private developer workspace is ready. It has its own isolated Linux microVM.\n\nTry .dev run node --version or .dev run ls -la.\n\nUse .dev stop when you finish; your files will be preserved."
        : "✅ Your existing developer workspace is available again. Your saved files are preserved.\n\nUse .dev run <command> to continue.");
      return true;
    }

    if (action === "status") {
      const record = await getWorkspaceRecord(pool, ownerUserId);
      if (!record) {
        await sendReply(sock, jid, msg, "You don't have a developer workspace yet. Send .dev start to create one.");
        return true;
      }
      await sendReply(sock, jid, msg, [
        "🛠️ YOUR DEVORA WORKSPACE",
        "Status: " + record.status,
        "Workspace: " + record.sandbox_name,
        "Last activity: " + new Date(record.last_used_at).toLocaleString("en-NG", { timeZone: "Africa/Lagos" }),
        "",
        "Your files are stored in the persistent sandbox snapshot."
      ].join("\n"));
      return true;
    }

    if (action === "preview") {
      const record = await getWorkspaceRecord(pool, ownerUserId);
      if (!record) {
        await sendReply(sock, jid, msg, "Start your private workspace first with .dev start.");
        return true;
      }

      await sock.sendMessage(jid, { react: { text: "🌐", key: msg.key } }).catch(() => {});
      const sandbox = await getSandboxByName(record.sandbox_name, getVercelConfig());

      // Register port 3000 on an existing persistent sandbox, then ensure the app is running.
      await sandbox.update({ ports: [3000] });
      const probeCode = "fetch('http://127.0.0.1:3000').then(r=>{console.log('HTTP '+r.status);process.exit(r.ok?0:1)}).catch(()=>process.exit(1))";
      let probe = await sandbox.runCommand({
        cmd: "node",
        args: ["-e", probeCode],
        cwd: WORKDIR,
        timeoutMs: 10_000
      });

      if (probe.exitCode !== 0) {
        // Detached processes remain alive after this WhatsApp command returns.
        await sandbox.runCommand({
          cmd: "node",
          args: ["server.js"],
          cwd: WORKDIR,
          detached: true
        });

        let ready = false;
        for (let attempt = 0; attempt < 20; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 1000));
          probe = await sandbox.runCommand({
            cmd: "node",
            args: ["-e", probeCode],
            cwd: WORKDIR,
            timeoutMs: 10_000
          });
          if (probe.exitCode === 0) {
            ready = true;
            break;
          }
        }
        if (!ready) {
          throw new Error("No app responded on port 3000. Make sure server.js exists and listens on 0.0.0.0:3000, then try .dev preview again.");
        }
      }

      const previewUrl = sandbox.domain(3000);
      await pool.query(
        "UPDATE developer_workspaces SET status = 'active', updated_at = NOW(), last_used_at = NOW() WHERE owner_user_id = $1",
        [ownerUserId]
      );
      await sendReply(sock, jid, msg, [
        "🌐 YOUR PUBLIC PREVIEW IS READY",
        previewUrl,
        "",
        "Anyone with this link can open the preview. Keep private data and secrets out of the app.",
        "The preview is available while this sandbox session and server are running."
      ].join("\n"));
      return true;
    }

    if (action === "stop") {
      const record = await getWorkspaceRecord(pool, ownerUserId);
      if (!record) {
        await sendReply(sock, jid, msg, "You don't have a workspace to stop. Send .dev start first.");
        return true;
      }
      const sandbox = await getSandboxByName(record.sandbox_name, getVercelConfig());
      await sandbox.stop();
      await pool.query(
        "UPDATE developer_workspaces SET status = 'stopped', updated_at = NOW(), last_used_at = NOW() WHERE owner_user_id = $1",
        [ownerUserId]
      );
      await sendReply(sock, jid, msg, "⏸️ Your workspace has been stopped. Its files are preserved and it can be resumed with .dev run.");
      return true;
    }

    if (action === "run") {
      const commandText = trimmed.replace(/^\.dev\s+run\s*/i, "");
      if (!commandText) {
        await sendReply(sock, jid, msg, "Usage: .dev run <command>\nExample: .dev run npm --version");
        return true;
      }
      if (commandText.length > MAX_COMMAND_LENGTH) {
        await sendReply(sock, jid, msg, "That command is too long. Please keep it under " + MAX_COMMAND_LENGTH + " characters.");
        return true;
      }
      const record = await getWorkspaceRecord(pool, ownerUserId);
      if (!record) {
        await sendReply(sock, jid, msg, "Start your private workspace first with .dev start.");
        return true;
      }

      await sock.sendMessage(jid, { react: { text: "⚙️", key: msg.key } }).catch(() => {});
      const sandbox = await getSandboxByName(record.sandbox_name, getVercelConfig());
      // The universal image does not guarantee /vercel/sandbox exists.
      // Create a stable per-sandbox working directory from the filesystem root.
      await sandbox.runCommand({
        cmd: "mkdir",
        args: ["-p", WORKDIR],
        cwd: "/",
        timeoutMs: 10_000
      });
      const result = await sandbox.runCommand({
        cmd: "bash",
        args: ["-lc", commandText],
        cwd: WORKDIR,
        timeoutMs: COMMAND_TIMEOUT_MS
      });
      const stdout = clipOutput(await result.stdout());
      const stderr = clipOutput(await result.stderr());
      const sections = [
        "🧑‍💻 Workspace command finished",
        "Exit code: " + result.exitCode,
        stdout ? "\nOutput:\n" + stdout : "",
        stderr ? "\nErrors:\n" + stderr : "",
        !stdout && !stderr ? "\nNo output." : ""
      ].filter(Boolean);
      await pool.query(
        "UPDATE developer_workspaces SET status = 'active', updated_at = NOW(), last_used_at = NOW() WHERE owner_user_id = $1",
        [ownerUserId]
      );
      await sendReply(sock, jid, msg, sections.join("\n"));
      return true;
    }

    await sendReply(sock, jid, msg, "Unknown developer command. Send .dev help to see the available commands.");
    return true;
  } catch (error) {
    console.error("[Developer Workspace] Command failed:", error);
    const message = String(error?.message || error).slice(0, 500);
    await sendReply(sock, jid, msg, "❌ Developer workspace error: " + message);
    return true;
  }
}
