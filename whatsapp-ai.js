import { GoogleGenAI } from "@google/genai";
import OpenAI from "openai";

const GEMINI_MODEL = process.env.GEMINI_WHATSAPP_MODEL || "gemini-3.8-flash";
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || "").trim();
const gemini = GEMINI_API_KEY ? new GoogleGenAI({ apiKey: GEMINI_API_KEY }) : null;
const groqKeys = (process.env.GROQ_API_KEYS || process.env.GROQ_API_KEY || "")
  .split(",").map(key => key.trim()).filter(Boolean);
const GROQ_FALLBACK_MODEL = process.env.GROQ_REASONING_MODEL || "openai/gpt-oss-120b";
let currentGroqKeyIndex = 0;

function messageText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(part => typeof part === "string" ? part : part?.text || "").filter(Boolean).join("\n");
  }
  return content == null ? "" : String(content);
}

export function toGeminiRequest(messages, options = {}) {
  const systemParts = [];
  const contents = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = message?.role;
    const content = messageText(message?.content);
    if (!content) continue;
    if (role === "system" || role === "developer") {
      systemParts.push(content);
      continue;
    }
    contents.push({ role: role === "assistant" ? "model" : "user", parts: [{ text: content }] });
  }
  const declarations = (Array.isArray(options.tools) ? options.tools : [])
    .filter(tool => tool?.type === "function" && tool.function?.name)
    .map(tool => ({
      name: tool.function.name,
      description: tool.function.description || "",
      parametersJsonSchema: tool.function.parameters || { type: "object", properties: {} }
    }));
  const config = {
    maxOutputTokens: options.maxTokens ?? 450,
    temperature: options.temperature ?? 0
  };
  if (systemParts.length) config.systemInstruction = { parts: [{ text: systemParts.join("\n\n") }] };
  if (declarations.length) {
    config.tools = [{ functionDeclarations: declarations }];
    const choice = options.tool_choice;
    const mode = choice === "required" || choice === "any" || (choice && typeof choice === "object")
      ? "ANY" : choice === "none" ? "NONE" : "AUTO";
    config.toolConfig = { functionCallingConfig: {
      mode,
      ...(choice && typeof choice === "object" && choice.function?.name
        ? { allowedFunctionNames: [choice.function.name] } : {})
    } };
  }
  return { contents, config };
}

export function toOpenAICompatibleResponse(response) {
  const candidates = Array.isArray(response?.candidates) ? response.candidates : [];
  const calls = Array.isArray(response?.functionCalls) ? response.functionCalls
    : candidates.flatMap(candidate => (candidate?.content?.parts || [])
      .filter(part => part?.functionCall).map(part => part.functionCall));
  const toolCalls = calls.map((call, index) => ({
    id: call.id || "gemini_call_" + index,
    type: "function",
    function: { name: call.name, arguments: JSON.stringify(call.args || {}) }
  }));
  return {
    choices: [{
      message: {
        role: "assistant",
        content: response?.text || "",
        ...(toolCalls.length ? { tool_calls: toolCalls } : {})
      },
      finish_reason: toolCalls.length ? "tool_calls" : "stop"
    }],
    usage: response?.usageMetadata ? {
      prompt_tokens: response.usageMetadata.promptTokenCount || 0,
      completion_tokens: response.usageMetadata.candidatesTokenCount || 0,
      total_tokens: response.usageMetadata.totalTokenCount || 0
    } : undefined
  };
}

function isRetryableProviderError(error) {
  const status = Number(error?.status || error?.statusCode || error?.code);
  return status === 429 || status >= 500 ||
    ["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND"].includes(String(error?.code || ""));
}

async function groqFallback(messages, options) {
  if (!groqKeys.length) throw new Error("Gemini WhatsApp requests failed and no Groq fallback key is configured.");
  let lastError;
  for (let attempt = 0; attempt < groqKeys.length; attempt++) {
    const index = (currentGroqKeyIndex + attempt) % groqKeys.length;
    try {
      const client = new OpenAI({ apiKey: groqKeys[index], baseURL: "https://api.groq.com/openai/v1" });
      const completion = await client.chat.completions.create({
        model: GROQ_FALLBACK_MODEL,
        messages,
        temperature: options.temperature ?? 0,
        max_tokens: options.maxTokens ?? 450,
        ...(Array.isArray(options.tools) && options.tools.length
          ? { tools: options.tools, tool_choice: options.tool_choice || "auto" } : {})
      });
      currentGroqKeyIndex = (index + 1) % groqKeys.length;
      console.warn("[DEVORA AI] Gemini unavailable; request completed through configured Groq fallback.");
      return completion;
    } catch (error) { lastError = error; }
  }
  throw lastError || new Error("All configured Groq fallback requests failed.");
}

export async function createWhatsAppAICompletion(messages, options = {}) {
  if (!gemini) {
    if (groqKeys.length) return groqFallback(messages, options);
    throw new Error("GEMINI_API_KEY is not configured for DEVORA WhatsApp operations.");
  }
  try {
    const request = toGeminiRequest(messages, options);
    const response = await gemini.models.generateContent({
      model: GEMINI_MODEL, contents: request.contents, config: request.config
    });
    console.log("[DEVORA AI] WhatsApp request completed through Gemini (" + GEMINI_MODEL + ").");
    return toOpenAICompatibleResponse(response);
  } catch (error) {
    if (!isRetryableProviderError(error)) throw error;
    console.warn("[DEVORA AI] Gemini request temporarily unavailable; attempting configured Groq fallback:", error?.message || error);
    return groqFallback(messages, options);
  }
}
