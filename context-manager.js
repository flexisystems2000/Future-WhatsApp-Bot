const DEFAULT_CONTEXT_CHARS = 24000;
const MAX_SYSTEM_CHARS = 12000;
const MAX_SUMMARY_CHARS = 2200;
const MAX_MESSAGE_CHARS = 5200;

function clip(value, limit) {
  const text = String(value ?? "");
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.68);
  const tail = limit - head - 24;
  return text.slice(0, head) + "\n… context shortened …\n" + text.slice(-tail);
}

function cleanMessage(message) {
  return {
    role: message?.role === "assistant" ? "assistant" : "user",
    content: clip(message?.content || "", MAX_MESSAGE_CHARS)
  };
}

// A compact rolling note, not a verbatim transcript. Keep the most recent
// useful excerpts so older decisions remain available without replaying turns.
export function mergeConversationSummary(previousSummary, olderMessages) {
  const excerpts = (olderMessages || [])
    .filter(item => item && (item.role === "user" || item.role === "assistant"))
    .map(item => {
      const content = String(item.content || "").replace(/\s+/g, " ").trim();
      if (!content) return "";
      const label = item.role === "user" ? "User" : "Assistant";
      return label + ": " + content.slice(0, 360);
    })
    .filter(Boolean);
  const combined = [String(previousSummary || "").trim(), ...excerpts].filter(Boolean).join("\n");
  if (combined.length <= MAX_SUMMARY_CHARS) return combined;
  return "Earlier context (condensed): " + combined.slice(-(MAX_SUMMARY_CHARS - 31));
}

export function buildContextMessages({
  systemPrompt,
  conversationSummary = "",
  history = [],
  maxChars = DEFAULT_CONTEXT_CHARS
}) {
  const budget = Math.max(8000, Math.min(Number(maxChars) || DEFAULT_CONTEXT_CHARS, 48000));
  const system = clip(systemPrompt || "", Math.min(MAX_SYSTEM_CHARS, Math.floor(budget * 0.55)));
  const summary = clip(conversationSummary, MAX_SUMMARY_CHARS);
  const messages = [{ role: "system", content: system }];
  let used = system.length;

  if (summary) {
    const summaryMessage = {
      role: "system",
      content: "COMPACT CONVERSATION MEMORY (older turns; use only when relevant):\n" + summary
    };
    if (used + summaryMessage.content.length < budget * 0.72) {
      messages.push(summaryMessage);
      used += summaryMessage.content.length;
    }
  }

  // Include newest messages first, then restore chronological order.
  const selected = [];
  for (let index = history.length - 1; index >= 0; index--) {
    const item = cleanMessage(history[index]);
    const cost = item.content.length + 24;
    if (used + cost > budget) continue;
    selected.push(item);
    used += cost;
  }
  selected.reverse();
  messages.push(...selected);
  return messages;
}
