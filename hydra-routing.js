export function hasExplicitDevelopmentAction(prompt) {
  const value = String(prompt || "").trim().toLowerCase();
  if (!value) return false;
  const action = /\b(?:build|create|develop|implement|code|program|fix|debug|repair|edit|modify|update|refactor|rewrite|upgrade|improve|integrate|add|remove|delete|inspect|review|audit|analy[sz]e|test|run|execute|install|configure|commit|push|publish|deploy|migrate|scaffold|set\s*up)\b/;
  const target = /\b(?:repo(?:sitory)?|codebase|project|website|web\s*app|application|app|bot|server|backend|frontend|api|database|feature|function|module|file|script|source\s*code|tests?|build|deployment|integration|integrations|authentication|auth|oauth|credential|credentials|token|tokens|recovery|workflow|github|vercel|render|neon|firebase|supabase|my\s+code|my\s+files|my\s+website|my\s+app|my\s+bot|my\s+project)\b/;
  if (action.test(value) && target.test(value)) return true;
  if (/\b(?:whatsapp\s+(?:group|channel|status|message|poll|quiz|commands?)|group\s+(?:for|with|named|called|poll|event|status|member|participant|invite)|channel\s+(?:for|with|named|called|quiz|poll|update|question)|contact\s+card|sticker|message\s+reaction)\b/i.test(value)) return false;
  if (/^(?:how|why|what)\s+(?:do|does|did|can|could|would|should|is|are)\s+i\b/.test(value)) return false;
  if (/^(?:explain|teach|describe|define|show me|give me)\b/.test(value)) return false;
  const requestLead = /\b(?:please|can you|could you|would you|i want you to|i need you to|help me|go ahead and|please go ahead and)\b/;
  return (action.test(value) && target.test(value)) ||
    (requestLead.test(value) && action.test(value) && (target.test(value) || /\b(?:it|this|that|the same project|existing project)\b/.test(value))) ||
    (/\b(?:my|this|the)\s+(?:repo(?:sitory)?|codebase|project|website|web\s*app|application|app|bot|server|backend|frontend|api|database|code|files?)\b/.test(value) && action.test(value));
}

export function isExplicitWhatsAppRequest(prompt) {
  const value = String(prompt || "").trim().toLowerCase();
  if (!value || hasExplicitDevelopmentAction(value)) return false;
  const explicitWhatsAppContext = /\b(?:whatsapp|channel|group chat|group messages|group settings|group admin|group status|group poll|group event|group invite|group members?|group participants?|status privacy|status update)\b/i.test(value);
  if (/\b(?:devora|developer|mission|task|repository|repo|codebase|github|source code)\b/i.test(value) && !explicitWhatsAppContext) return false;
  const domain = explicitWhatsAppContext || /\b(?:group|poll|quiz|sticker|contact card|message reaction|moderation|smart reactions|profile|blocklist)\b/i.test(value);
  const actionOrCapability = /\b(?:lock|unlock|open|reopen|close|restrict|allow|admin[- ]only|add|remove|promote|demote|invite|join|leave|create|send|publish|post|delete|edit|pin|unpin|react|command|commands|execute|manage|handle|support|work|perform|enable|disable|turn on|turn off|approve|reject|list|show|get|fetch|change|update|stop|mute|unmute|block|unblock)\b/i.test(value);
  const asksWhatsAppCapability = /\bwhatsapp\b/i.test(value) &&
    /\b(?:can you|could you|do you|are you able|what can|how do|execute|run|handle|support|commands?|operations?)\b/i.test(value);
  return (domain && actionOrCapability) || asksWhatsAppCapability;
}

export function detectOwnerAgentRoute(prompt) {
  if (hasExplicitDevelopmentAction(prompt)) return "developer";
  if (isExplicitWhatsAppRequest(prompt)) return "hydra";
  return null;
}
