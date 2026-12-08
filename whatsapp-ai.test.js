import test from "node:test";
import assert from "node:assert/strict";
import { toGeminiRequest, toOpenAICompatibleResponse } from "./whatsapp-ai-utils.js";

test("converts system and conversation messages into Gemini contents", () => {
  const request = toGeminiRequest([
    { role: "system", content: "Follow the registry." },
    { role: "user", content: "Lock the group." },
    { role: "assistant", content: "Which setting?" }
  ], { maxTokens: 200, temperature: 0.1 });
  assert.equal(request.config.systemInstruction.parts[0].text, "Follow the registry.");
  assert.deepEqual(request.contents.map(item => item.role), ["user", "model"]);
  assert.equal(request.config.maxOutputTokens, 200);
});

test("converts OpenAI function tools to Gemini declarations", () => {
  const request = toGeminiRequest([{ role: "user", content: "Lock it." }], {
    tools: [{ type: "function", function: {
      name: "resolve_whatsapp_intent", description: "Select an action",
      parameters: { type: "object", properties: { action: { type: "string" } } }
    } }],
    tool_choice: "auto"
  });
  assert.equal(request.config.tools[0].functionDeclarations[0].name, "resolve_whatsapp_intent");
  assert.equal(request.config.toolConfig.functionCallingConfig.mode, "AUTO");
});

test("maps Gemini function calls to the OpenAI-compatible shape expected by HYDRA", () => {
  const result = toOpenAICompatibleResponse({
    functionCalls: [{ name: "resolve_whatsapp_intent", args: { action: "group_announcement_on" } }]
  });
  const call = result.choices[0].message.tool_calls[0];
  assert.equal(call.function.name, "resolve_whatsapp_intent");
  assert.deepEqual(JSON.parse(call.function.arguments), { action: "group_announcement_on" });
});

test("preserves Gemini text responses", () => {
  const result = toOpenAICompatibleResponse({ text: "The group is now admin-only." });
  assert.equal(result.choices[0].message.content, "The group is now admin-only.");
  assert.equal(result.choices[0].finish_reason, "stop");
});

test("forwards strict JSON schema constraints to Gemini fallback", () => {
  const schema = {
    type: "object",
    properties: { result: { type: "string" } },
    required: ["result"],
    additionalProperties: false
  };
  const request = toGeminiRequest([{ role: "user", content: "Resolve this number." }], {
    response_format: {
      type: "json_schema",
      json_schema: { name: "phone_resolution", strict: true, schema }
    }
  });
  assert.equal(request.config.responseMimeType, "application/json");
  assert.deepEqual(request.config.responseJsonSchema, schema);
});
