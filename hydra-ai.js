import { GoogleGenAI } from "@google/genai";
import OpenAI from "openai";
import { toGeminiRequest, toOpenAICompatibleResponse } from "./whatsapp-ai-utils.js";

const HYDRA_GEMINI_MODEL = process.env.HYDRA_GEMINI_MODEL || process.env.GEMINI_WHATSAPP_MODEL || "gemini-3.8-flash";
const HYDRA_GEMINI_API_KEY = (process.env.HYDRA_GEMINI_API_KEY || process.env.GEMINI_API_KEY || "").trim();
const gemini = HYDRA_GEMINI_API_KEY ? new GoogleGenAI({ apiKey: HYDRA_GEMINI_API_KEY }) : null;

// HYDRA has its own fallback model and key rotation. Dedicated HYDRA keys are preferred;
// legacy Groq keys remain a compatibility fallback without reusing DEVORA's model selection.
const hydraGroqKeys = (process.env.HYDRA_GROQ_API_KEYS || process.env.HYDRA_GROQ_API_KEY || process.env.GROQ_API_KEYS || process.env.GROQ_API_KEY || "")
  .split(",").map(key => key.trim()).filter(Boolean);
const HYDRA_GROQ_MODEL = process.env.HYDRA_GROQ_MODEL || "openai/gpt-oss-20b";
let currentHydraGroqKeyIndex = 0;

function isRetryableProviderError(error) {
  const status = Number(error?.status || error?.statusCode || error?.code);
  return status === 429 || status >= 500 ||
    ["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND"].includes(String(error?.code || ""));
}

async function hydraGroqFallback(messages, options) {
  if (!hydraGroqKeys.length) {
    throw new Error("No HYDRA Groq API key is configured.");
  }
  let lastError;
  for (let attempt = 0; attempt < hydraGroqKeys.length; attempt++) {
    const index = (currentHydraGroqKeyIndex + attempt) % hydraGroqKeys.length;
    try {
      const client = new OpenAI({ apiKey: hydraGroqKeys[index], baseURL: "https://api.groq.com/openai/v1" });
      const completion = await client.chat.completions.create({
        model: HYDRA_GROQ_MODEL,
        messages,
        temperature: options.temperature ?? 0,
        max_tokens: options.maxTokens ?? 450,
        ...(HYDRA_GROQ_MODEL.startsWith("openai/gpt-oss") ? { reasoning_effort: "low" } : {}),
        ...(Array.isArray(options.tools) && options.tools.length
          ? { tools: options.tools, tool_choice: options.tool_choice || "auto" } : {}),
        ...(options.response_format ? { response_format: options.response_format } : {})
      });
      currentHydraGroqKeyIndex = (index + 1) % hydraGroqKeys.length;
      console.log("[HYDRA] WhatsApp request completed through HYDRA primary Groq model (" + HYDRA_GROQ_MODEL + ").");
      return completion;
    } catch (error) {
      lastError = error;
      if (error?.error?.failed_generation !== undefined) {
        // Length only: the generation itself can contain phone numbers.
        console.error("[HYDRA] Groq JSON validation failed; generated characters:", String(error.error.failed_generation).length);
      }
    }
  }
  throw lastError || new Error("All configured HYDRA fallback requests failed.");
}

export async function createHydraAICompletion(messages, options = {}) {
  // Prefer the dedicated HYDRA Groq model. Gemini quota exhaustion must not
  // block WhatsApp operations; Gemini remains a secondary recovery provider.
  if (hydraGroqKeys.length) {
    try {
      return await hydraGroqFallback(messages, options);
    } catch (groqError) {
      console.error("[HYDRA] Primary Groq request failed:", groqError?.message || groqError);
      if (!gemini) throw groqError;
      console.warn("[HYDRA] Trying Gemini as the secondary provider.");
    }
  } else if (!gemini) {
    throw new Error("No HYDRA Groq or Gemini API key is configured.");
  }

  if (!gemini) throw new Error("HYDRA's primary Groq provider is unavailable and Gemini is not configured.");
  try {
    const request = toGeminiRequest(messages, options);
    const model = options.model || HYDRA_GEMINI_MODEL;
    const response = await gemini.models.generateContent({
      model,
      contents: request.contents,
      config: request.config
    });
    console.log("[HYDRA] WhatsApp request completed through secondary Gemini provider (" + model + ").");
    return toOpenAICompatibleResponse(response);
  } catch (error) {
    throw new Error("HYDRA primary Groq and secondary Gemini requests failed. " +
      String(error?.message || error).slice(0, 300));
  }
}
