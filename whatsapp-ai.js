import { GoogleGenAI } from "@google/genai";
import OpenAI from "openai";
import { toGeminiRequest, toOpenAICompatibleResponse } from "./whatsapp-ai-utils.js";

const GEMINI_MODEL = process.env.GEMINI_WHATSAPP_MODEL || "gemini-3.8-flash";
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || "").trim();
const gemini = GEMINI_API_KEY ? new GoogleGenAI({ apiKey: GEMINI_API_KEY }) : null;
const groqKeys = (process.env.GROQ_API_KEYS || process.env.GROQ_API_KEY || "")
  .split(",").map(key => key.trim()).filter(Boolean);
const GROQ_FALLBACK_MODEL = process.env.GROQ_REASONING_MODEL || "openai/gpt-oss-120b";
let currentGroqKeyIndex = 0;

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
