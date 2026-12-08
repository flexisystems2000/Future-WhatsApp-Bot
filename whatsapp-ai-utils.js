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
  const jsonSchema = options.response_format?.type === "json_schema"
    ? options.response_format.json_schema?.schema
    : null;
  const config = {
    maxOutputTokens: options.maxTokens ?? 450,
    temperature: options.temperature ?? 0,
    ...(options.response_format?.type === "json_object" || jsonSchema
      ? { responseMimeType: "application/json" } : {}),
    ...(jsonSchema ? { responseJsonSchema: jsonSchema } : {})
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

