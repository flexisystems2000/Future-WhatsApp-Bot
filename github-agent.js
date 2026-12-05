import OpenAI from "openai";
import path from "node:path";
import { getGitHubAccessToken } from "./github-integration.js";
import { getDeveloperSandbox } from "./developer-workspaces.js";

// Continue multi-step GitHub tasks automatically within the same request.
// Keep a configurable ceiling so a faulty tool loop cannot run forever.
const MAX_TOOL_ROUNDS = Math.min(30, Math.max(10, Number.parseInt(process.env.GITHUB_AGENT_MAX_ROUNDS || "20", 10) || 20));
const MAX_TOOL_OUTPUT = 2200;
const GROQ_AGENT_MODEL = process.env.GROQ_REASONING_MODEL || process.env.GROQ_AGENT_MODEL || "openai/gpt-oss-120b";
const groqAgentKeys = (process.env.GROQ_API_KEYS || process.env.GROQ_API_KEY || "").split(",").map(key => key.trim()).filter(Boolean);

function clip(value, max = MAX_TOOL_OUTPUT) {
  const text = String(value ?? "");
  return text.length <= max ? text : text.slice(0, max) + "\n… output shortened.";
}

function safeRepo(value) {
  const repo = String(value || "").trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error("Use repository format owner/name.");
  }
  return repo;
}

function safeRepoPath(value) {
  const raw = String(value || "").trim();
  if (!raw || raw.includes("\0") || path.isAbsolute(raw)) throw new Error("Use a relative repository file path.");
  const normalized = path.posix.normalize(raw.replaceAll("\\", "/"));
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) throw new Error("That file path is not allowed.");
  return normalized;
}

async function githubRequest(token, endpoint, options = {}) {
  const response = await fetch("https://api.github.com" + endpoint, {
    ...options,
    headers: {
      Authorization: "Bearer " + token,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "Future-WhatsApp-Bot",
      ...(options.headers || {})
    }
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = body?.message || ("HTTP " + response.status);
    throw new Error("GitHub API: " + detail);
  }
  return body;
}

function gitEnvironment(token) {
  const auth = Buffer.from("x-access-token:" + token, "utf8").toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: "AUTHORIZATION: basic " + auth,
    GIT_TERMINAL_PROMPT: "0"
  };
}

async function getRepoWorkspace(pool, ownerUserId, repoFullName) {
  const sandbox = await getDeveloperSandbox(pool, ownerUserId);
  const safeName = repoFullName.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-");
  const repoPath = "/tmp/future-whatsapp-workspace/github/" + safeName;
  await sandbox.runCommand({ cmd: "mkdir", args: ["-p", "/tmp/future-whatsapp-workspace/github"], cwd: "/" });
  const check = await sandbox.runCommand({ cmd: "git", args: ["-C", repoPath, "rev-parse", "--is-inside-work-tree"], cwd: "/" });
  if (check.exitCode !== 0) {
    const token = await getGitHubAccessToken(pool, ownerUserId);
    const cloned = await sandbox.runCommand({
      cmd: "git",
      args: ["clone", "--depth", "1", "https://github.com/" + repoFullName + ".git", repoPath],
      cwd: "/",
      env: gitEnvironment(token),
      timeoutMs: 120000
    });
    if (cloned.exitCode !== 0) {
      throw new Error("Could not clone the selected repository. Check that your GitHub connection has access.");
    }
  }
  return { sandbox, repoPath };
}

async function executeTool(name, args, context) {
  const { pool, ownerUserId } = context;
  const token = await getGitHubAccessToken(pool, ownerUserId);

  if (name === "list_repositories") {
    const repos = await githubRequest(token, "/user/repos?per_page=30&sort=updated&visibility=all");
    return repos.map(r => ({ full_name:r.full_name, private:r.private, default_branch:r.default_branch, description:r.description, updated_at:r.updated_at }));
  }

  if (name === "inspect_repository") {
    const repo = safeRepo(args.repository);
    const meta = await githubRequest(token, "/repos/" + repo);
    const ref = args.ref || meta.default_branch;
    const branch = await githubRequest(token, "/repos/" + repo + "/branches/" + encodeURIComponent(ref));
    const tree = await githubRequest(token, "/repos/" + repo + "/git/trees/" + branch.commit.sha + "?recursive=1");
    return {
      full_name:meta.full_name,
      description:meta.description,
      private:meta.private,
      default_branch:meta.default_branch,
      language:meta.language,
      size:meta.size,
      tree:(tree.tree || []).filter(x => x.type === "blob").slice(0, 100).map(x => x.path),
      truncated:Boolean(tree.truncated)
    };
  }

  if (name === "read_repository_file") {
    const repo = safeRepo(args.repository);
    const filePath = safeRepoPath(args.path);
    const ref = args.ref ? "?ref=" + encodeURIComponent(args.ref) : "";
    const data = await githubRequest(token, "/repos/" + repo + "/contents/" + filePath.split("/").map(encodeURIComponent).join("/") + ref);
    if (Array.isArray(data) || !data.content || data.encoding !== "base64") throw new Error("That path is not a readable text file.");
    const content = Buffer.from(data.content, "base64").toString("utf8");
    return { path:filePath, sha:data.sha, content:clip(content, 6000) };
  }

  if (name === "search_repository") {
    const repo = safeRepo(args.repository);
    const query = String(args.query || "").trim();
    if (!query || query.length > 160) throw new Error("Provide a search term under 160 characters.");
    const { sandbox, repoPath } = await getRepoWorkspace(pool, ownerUserId, repo);
    const result = await sandbox.runCommand({
      cmd:"rg",
      args:["-n", "--hidden", "--glob", "!.git/**", "--glob", "!node_modules/**", "--glob", "!vendor/**", query, "."],
      cwd:repoPath,
      timeoutMs:20000
    });
    return { exitCode:result.exitCode, matches:clip(await result.stdout(), 3800), note:"Search output is limited; use a narrower query if needed." };
  }

  if (name === "prepare_repository_workspace") {
    const repo = safeRepo(args.repository);
    const { sandbox, repoPath } = await getRepoWorkspace(pool, ownerUserId, repo);
    const status = await sandbox.runCommand({cmd:"git",args:["status","--short"],cwd:repoPath});
    return { repository:repo, workspace_ready:true, path:repoPath, current_changes:clip(await status.stdout(),1000) };
  }

  if (name === "write_workspace_file") {
    const repo = safeRepo(args.repository);
    const filePath = safeRepoPath(args.path);
    const content = String(args.content ?? "");
    if (content.length > 30000) throw new Error("Keep each generated file under 30,000 characters.");
    const { sandbox, repoPath } = await getRepoWorkspace(pool, ownerUserId, repo);
    const absolutePath = path.posix.join(repoPath, filePath);
    await sandbox.writeFiles([{ path:absolutePath, content:Buffer.from(content, "utf8") }]);
    await pool.query(
      "INSERT INTO bot_settings (setting_key, setting_value) VALUES ($1, $2::jsonb) " +
      "ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = NOW()",
      ["github_agent_workspace:" + ownerUserId, JSON.stringify({ repository:repo, repoPath, updatedAt:new Date().toISOString() })]
    );
    return { written:true, repository:repo, path:filePath, characters:content.length, note:"Changes are only in the user's private sandbox; nothing has been pushed to GitHub." };
  }

  if (name === "run_project_check") {
    const repo = safeRepo(args.repository);
    const { sandbox, repoPath } = await getRepoWorkspace(pool, ownerUserId, repo);
    const check = String(args.check || "");
    const commands = {
      "npm test":["npm",["test","--","--runInBand"]],
      "npm build":["npm",["run","build"]],
      "npm lint":["npm",["run","lint"]],
      "node syntax check":["node",["--check",safeRepoPath(args.path)]],
      "python tests":["python",["-m","pytest","-q"]]
    };
    const selected = commands[check];
    if (!selected) throw new Error("Allowed checks: npm test, npm build, npm lint, node syntax check, python tests.");
    if (check === "node syntax check" && !args.path) throw new Error("Provide the JavaScript file path to check.");
    const result = await sandbox.runCommand({cmd:selected[0],args:selected[1],cwd:repoPath,timeoutMs:120000});
    return { check, exitCode:result.exitCode, stdout:clip(await result.stdout()), stderr:clip(await result.stderr()) };
  }

  if (name === "create_pull_request") {
    const repo = safeRepo(args.repository);
    const title = String(args.title || "").trim().slice(0, 200);
    const head = String(args.head || "").trim();
    const base = String(args.base || "").trim();
    const body = String(args.body || "").slice(0, 5000);
    if (!title || !/^[A-Za-z0-9_.-]+$/.test(head) || !/^[A-Za-z0-9_.-]+$/.test(base)) throw new Error("A title, head branch and base branch are required.");
    const pr = await githubRequest(token, "/repos/" + repo + "/pulls", {
      method:"POST",
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({title,head,base,body})
    });
    return { number:pr.number, url:pr.html_url, state:pr.state };
  }

  throw new Error("Unknown GitHub agent tool.");
}

const toolDefinitions = [
  {type:"function",function:{name:"list_repositories",description:"List repositories belonging to the connected GitHub user.",parameters:{type:"object",properties:{},additionalProperties:false}}},
  {type:"function",function:{name:"inspect_repository",description:"Inspect repository metadata and a bounded list of tracked file paths.",parameters:{type:"object",properties:{repository:{type:"string"},ref:{type:"string"}},required:["repository"],additionalProperties:false}}},
  {type:"function",function:{name:"read_repository_file",description:"Read one text file from a repository, returning a bounded excerpt.",parameters:{type:"object",properties:{repository:{type:"string"},path:{type:"string"},ref:{type:"string"}},required:["repository","path"],additionalProperties:false}}},
  {type:"function",function:{name:"search_repository",description:"Search source text in the connected user's isolated sandbox clone.",parameters:{type:"object",properties:{repository:{type:"string"},query:{type:"string"}},required:["repository","query"],additionalProperties:false}}},
  {type:"function",function:{name:"prepare_repository_workspace",description:"Clone or resume a repository in the user's private persistent sandbox.",parameters:{type:"object",properties:{repository:{type:"string"}},required:["repository"],additionalProperties:false}}},
  {type:"function",function:{name:"write_workspace_file",description:"Create or replace a file in the user's private sandbox only. Never pushes to GitHub.",parameters:{type:"object",properties:{repository:{type:"string"},path:{type:"string"},content:{type:"string"}},required:["repository","path","content"],additionalProperties:false}}},
  {type:"function",function:{name:"run_project_check",description:"Run one allowlisted project check in the user's sandbox.",parameters:{type:"object",properties:{repository:{type:"string"},check:{type:"string",enum:["npm test","npm build","npm lint","node syntax check","python tests"]},path:{type:"string"}},required:["repository","check"],additionalProperties:false}}},
  {type:"function",function:{name:"create_pull_request",description:"Create a pull request from an already-pushed branch. Only do this when the user explicitly asks.",parameters:{type:"object",properties:{repository:{type:"string"},title:{type:"string"},head:{type:"string"},base:{type:"string"},body:{type:"string"}},required:["repository","title","head","base"],additionalProperties:false}}}
];

async function runModel(messages) {
  if (!groqAgentKeys.length) throw new Error("GitHub Agent AI is not configured. Add GROQ_API_KEY (or GROQ_API_KEYS) to Render.");

  let lastError;
  for (let attempt = 0; attempt < groqAgentKeys.length; attempt++) {
    const index = attempt;
    try {
      const client = new OpenAI({ apiKey: groqAgentKeys[index], baseURL: "https://api.groq.com/openai/v1" });
      const completion = await client.chat.completions.create({
        model: GROQ_AGENT_MODEL, messages, tools: toolDefinitions,
        tool_choice: "auto", temperature: 0.1, max_tokens: 1400, reasoning_effort: "high", include_reasoning: false
      });
      console.log(`[GitHub Agent] Completed reasoning/tool request via Groq (${GROQ_AGENT_MODEL}).`);
      return completion;
    } catch (error) {
      lastError = error;
      console.error(`[GitHub Agent] Groq reasoning model failed (${GROQ_AGENT_MODEL}):`, error?.message || error);
    }
  }
  throw lastError || new Error("Groq GitHub Agent model is unavailable.");
}

export function shouldHandleGitHubIntent(text) {
  const value = String(text || "").trim();
  if (/^\.github(?:\s|$)/i.test(value)) return /^\.github\s+ask\b/i.test(value);
  return /\b(?:my|this|the)\s+(?:github\s+)?(?:repo|repository|codebase)\b.*\b(?:inspect|check|read|fix|update|change|search|test|build|review|create)\b/i.test(value) ||
    /\b(?:github|repository|repo)\b.*\b(?:connect|list|inspect|check|read|fix|update|change|search|test|build|review|create|pull request|workflow)\b/i.test(value) ||
    /\b(?:fix|inspect|review|search|test|build)\s+(?:my\s+)?(?:github\s+)?(?:repo|repository|codebase)\b/i.test(value);
}

export async function handleGitHubAgentRequest({pool,sock,msg,text,jid,ownerUserId}) {
  // Baileys can emit our own outgoing DM as an append/sync event. Never
  // interpret that outgoing response as a fresh GitHub request. Keep
  // Message Yourself commands working for the bot owner.
  const normalizeJid = value => String(value || "").trim().toLowerCase().replace(/:\\d+(?=@)/, "");
  const ownJids = [sock?.user?.id, sock?.user?.lid].map(normalizeJid).filter(Boolean);
  const isSelfChat = ownJids.includes(normalizeJid(jid));
  if (msg?.key?.fromMe && !isSelfChat) return false;

  if (!shouldHandleGitHubIntent(text)) return false;
  if (jid.endsWith("@g.us")) {
    await sock.sendMessage(jid,{text:"🔒 GitHub development requests are private. Please DM me to work with your GitHub account."},{quoted:msg});
    return true;
  }
  if (!ownerUserId) {
    await sock.sendMessage(jid,{text:"I couldn't identify your WhatsApp account safely."},{quoted:msg});
    return true;
  }
  try {
    await getGitHubAccessToken(pool,ownerUserId);
    const userRequest = String(text).replace(/^\.github\s+ask\s*/i,"").trim();
    const messages = [
      {role:"system",content:[
        "You are the GitHub Developer Assistant inside Future WhatsApp Bot.",
        "Use the available tools for factual repository operations; never pretend a tool ran.",
        "The connected user's GitHub account is private. Never reveal credentials or another user's data.",
        "Inspect only the files needed for the request. Prefer search_repository and read_repository_file over loading whole repositories.",
        "For coding work, prepare the private sandbox, inspect relevant files, make focused edits with write_workspace_file only when the user explicitly asks to change code, then run the closest available project check.",
        "Sandbox edits are not published. Never claim a change is on GitHub unless a publish operation actually succeeded.",
        "Do not delete repositories, change permissions, expose secrets, or run arbitrary shell commands.",
        "Ask before creating a pull request unless the user explicitly requested one.",
        "Keep tool outputs concise and explain any checks that could not be run."
      ].join("\n")},
      {role:"user",content:userRequest}
    ];
    for (let round=0;round<MAX_TOOL_ROUNDS;round++) {
      const completion = await runModel(messages);
      const message = completion.choices?.[0]?.message;
      if (!message) throw new Error("The GitHub agent returned an empty response.");
      if (!message.tool_calls?.length) {
        const answer = String(message.content || "I couldn't complete that GitHub request.").trim();
        await sock.sendMessage(jid,{text:answer.slice(0,3500)},{quoted:msg});
        return true;
      }
      messages.push({role:"assistant",content:message.content || null,tool_calls:message.tool_calls,...(message.reasoning_details ? {reasoning_details:message.reasoning_details} : {})});
      for (const call of message.tool_calls) {
        let args;
        try { args = JSON.parse(call.function.arguments || "{}"); }
        catch { args = {}; }
        let result;
        try {
          if (call.function.name === "create_pull_request" && !/\\b(create|open|submit)\\s+(?:a\\s+)?pull request\\b/i.test(userRequest)) {
          throw new Error("The user has not explicitly requested a pull request.");
        }
        result = await executeTool(call.function.name,args,{pool,ownerUserId});
        } catch (error) {
          result = {error:String(error?.message || error).slice(0,500)};
        }
        messages.push({
          role:"tool",
          tool_call_id:call.id,
          content:clip(JSON.stringify(result),MAX_TOOL_OUTPUT)
        });
      }
    }
    // This is a safety ceiling, not a user-facing continuation step. The
    // agent has already continued automatically for all permitted rounds.
    // Preserve the workspace and report the remaining status accurately.
    console.warn(`[GitHub Agent] Automatic continuation safety ceiling reached after ${MAX_TOOL_ROUNDS} rounds.`);
    const finalCompletion = await runModel([
      ...messages,
      { role:"user", content:"Provide a concise status report based only on the tool results above. Do not call tools. State what is complete, what remains, and that the workspace changes are still private and unpublished." }
    ]);
    const finalMessage = finalCompletion.choices?.[0]?.message;
    const finalAnswer = String(finalMessage?.content || "I continued working automatically, but reached the safety limit for this run. Your sandbox changes are preserved and remain unpublished.").trim();
    await sock.sendMessage(jid,{text:finalAnswer.slice(0,3500)},{quoted:msg});
    return true;
  } catch (error) {
    console.error("[GitHub Agent] Request failed:",error?.message || error);
    await sock.sendMessage(jid,{text:"❌ GitHub assistant error: " + String(error?.message || error).slice(0,350)},{quoted:msg});
    return true;
  }
}

export async function handleGitHubPublishCommand({pool,sock,msg,text,jid,ownerUserId}) {
  if (!/^\.github\s+publish(?:\s|$)/i.test(command)) return false;
  if (!/^\\.github\\s+publish(?:\\s|$)/i.test(command)) return false;
  if (jid.endsWith("@g.us")) {
    await sock.sendMessage(jid,{text:"🔒 Publishing GitHub changes is private. Please DM me."},{quoted:msg});
    return true;
  }
  if (!ownerUserId) {
    await sock.sendMessage(jid,{text:"I couldn't identify your WhatsApp account safely."},{quoted:msg});
    return true;
  }
  try {
    const stateKey="github_agent_workspace:"+ownerUserId;
    const stateResult=await pool.query("SELECT setting_value FROM bot_settings WHERE setting_key=$1",[stateKey]);
    const state=stateResult.rows[0]?.setting_value;
    if (!state?.repository || !state?.repoPath) {
      await sock.sendMessage(jid,{text:"There are no GitHub sandbox changes ready to publish. Ask me to edit a repository first."},{quoted:msg});
      return true;
    }
    const {sandbox}=await getDeveloperSandbox(pool,ownerUserId);
    const repoPath=state.repoPath;
    const status=await sandbox.runCommand({cmd:"git",args:["status","--short"],cwd:repoPath});
    const statusText=String(await status.stdout()).trim();
    if (!statusText) {
      await sock.sendMessage(jid,{text:"Your sandbox repository has no changes to publish."},{quoted:msg});
      return true;
    }
    const confirm=/^\.github\s+publish\s+confirm$/i.test(command);
    const pendingKey="github_publish_confirmation:"+ownerUserId;
    if (!confirm) {
      const diff=await sandbox.runCommand({cmd:"git",args:["diff","--stat"],cwd:repoPath});
      const diffText=String(await diff.stdout()).trim();
      await pool.query(
        "INSERT INTO bot_settings (setting_key,setting_value) VALUES ($1,$2::jsonb) " +
        "ON CONFLICT (setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,updated_at=NOW()",
        [pendingKey,JSON.stringify({repository:state.repository,repoPath,expiresAt:Date.now()+10*60*1000})]
      );
      await sock.sendMessage(jid,{text:[
        "📝 GITHUB PUBLISH REVIEW",
        "Repository: "+state.repository,
        "Changed files:",
        statusText.slice(0,1400),
        diffText ? "\nChange summary:\n"+diffText.slice(0,1000) : "",
        "",
        "Nothing has been pushed yet. Review the changes in your sandbox, then send:",
        ".github publish confirm",
        "This confirmation expires in 10 minutes."
      ].filter(Boolean).join("\n")},{quoted:msg});
      return true;
    }
    const pendingResult=await pool.query("SELECT setting_value FROM bot_settings WHERE setting_key=$1",[pendingKey]);
    const pending=pendingResult.rows[0]?.setting_value;
    if (!pending || pending.repository!==state.repository || Number(pending.expiresAt)<Date.now()) {
      await pool.query("DELETE FROM bot_settings WHERE setting_key=$1",[pendingKey]);
      await sock.sendMessage(jid,{text:"Your publish confirmation is missing or expired. Send .github publish to review the current changes again."},{quoted:msg});
      return true;
    }
    const token=await getGitHubAccessToken(pool,ownerUserId);
    const branch="fwb/ai-updates-"+Date.now();
    const env=gitEnvironment(token);
    const checkout=await sandbox.runCommand({cmd:"git",args:["checkout","-b",branch],cwd:repoPath});
    if(checkout.exitCode!==0) throw new Error("Could not create a publish branch: "+clip(await checkout.stderr(),500));
    const add=await sandbox.runCommand({cmd:"git",args:["add","-A"],cwd:repoPath});
    if(add.exitCode!==0) throw new Error("Could not stage changes: "+clip(await add.stderr(),500));
    await sandbox.runCommand({cmd:"git",args:["config","user.name","Future WhatsApp Bot"],cwd:repoPath});
    await sandbox.runCommand({cmd:"git",args:["config","user.email","bot@users.noreply.github.com"],cwd:repoPath});
    const commit=await sandbox.runCommand({cmd:"git",args:["commit","-m","Apply AI-assisted repository updates"],cwd:repoPath});
    if(commit.exitCode!==0) throw new Error("Could not create commit: "+clip(await commit.stderr(),500));
    const push=await sandbox.runCommand({cmd:"git",args:["push","-u","origin",branch],cwd:repoPath,env,timeoutMs:120000});
    if(push.exitCode!==0) throw new Error("GitHub push failed: "+clip(await push.stderr(),600));
    await pool.query("DELETE FROM bot_settings WHERE setting_key=$1",[pendingKey]);
    await sock.sendMessage(jid,{text:"✅ Changes pushed to GitHub.\nRepository: "+state.repository+"\nBranch: "+branch+"\n\nYou can now ask me to open a pull request from this branch."},{quoted:msg});
    return true;
  } catch(error) {
    console.error("[GitHub Agent] Publish failed:",error?.message || error);
    await sock.sendMessage(jid,{text:"❌ Publish failed: "+String(error?.message || error).slice(0,400)},{quoted:msg});
    return true;
  }
}
