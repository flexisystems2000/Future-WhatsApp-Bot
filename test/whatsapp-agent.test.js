import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { listHydraWhatsAppCapabilities, classifyHydraWhatsAppIntent, isGroupAdminActionAllowed, isBotGroupAdmin, generateHydraReply, resolveContextualGroupFollowUp, resolveParticipantTargets, performParticipantOperation, extractExplicitPhoneNumbers, normalizeAiParticipantNumbers, resolveParticipantPhoneNumbersWithAI } from "../whatsapp-agent.js";

test("registers exactly 91 distinct WhatsApp agent capabilities", () => {
  const capabilities = listHydraWhatsAppCapabilities();
  const ids = capabilities.map(item => item.id);
  assert.equal(capabilities.length, 91);
  assert.equal(new Set(ids).size, 91);
});

test("at least 60 percent of protocol-eligible capabilities use native Baileys operations", () => {
  const capabilities = listHydraWhatsAppCapabilities();
  const eligible = capabilities.filter(item => item.category !== "automation");
  const native = eligible.filter(item => item.native);
  assert.ok(native.length / eligible.length >= 0.6);
});

test("accepts only an action from the registered capability catalogue", async () => {
  const result = await classifyHydraWhatsAppIntent("Publish a Channel Quiz", async () =>
    JSON.stringify({ action: "channel_quiz", args: { channelJid: "123@newsletter" } })
  );
  assert.equal(result.action, "channel_quiz");
  assert.equal(result.args.channelJid, "123@newsletter");
});

test("fails closed on model-generated actions outside the registry", async () => {
  const result = await classifyHydraWhatsAppIntent("Do something unknown", async () =>
    JSON.stringify({ action: "delete_entire_account", args: {} })
  );
  assert.equal(result.action, "CLARIFY");
});

test("classifies Channel Questions as native free-form questions, not polls", async () => {
  const question = "What topic should we cover next?";
  const result = await classifyHydraWhatsAppIntent("Ask my Channel: " + question, async () =>
    JSON.stringify({ action: "channel_question", args: { channelJid: "123@newsletter", question } })
  );
  assert.equal(result.action, "channel_question");
  assert.equal(result.args.question, question);
  assert.equal(listHydraWhatsAppCapabilities().find(item => item.id === "channel_question")?.native, true);
});

test("registers Channel Poll, free-form Question and Quiz as distinct native actions", () => {
  const capabilities = new Map(listHydraWhatsAppCapabilities().map(item => [item.id, item]));
  for (const id of ["channel_poll", "channel_question", "channel_quiz"]) {
    assert.equal(capabilities.get(id)?.native, true);
  }
});

test("keeps the Channel Poll executor separate from the free-form Question and Quiz executors", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../whatsapp-agent.js", import.meta.url), "utf8");
  assert.match(source, /case "channel_poll":[\s\S]*?poll:/);
  assert.match(source, /sock\.sendMessage\(channelJid, \{ question: \{ text: question \} \}\)/);
  assert.match(source, /correctAnswer: correct, pollType: 1/);
});

test("wires native Group Events, Group Status moderation and smart reactions", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../whatsapp-agent.js", import.meta.url), "utf8");
  const index = await readFile(new URL("../index.js", import.meta.url), "utf8");
  assert.match(source, /sock\.sendMessage\(groupJid, \{ event \}\)/);
  assert.match(source, /sock\.sendGroupStatus\(groupJids, content\)/);
  assert.match(index, /handleHydraGroupStatusModeration/);
  assert.match(index, /handleHydraSmartReaction/);
});

test("every registered WhatsApp capability has an explicit executor case", async () => {
  const source = await readFile(new URL("../whatsapp-agent.js", import.meta.url), "utf8");
  const missing = listHydraWhatsAppCapabilities()
    .map(item => item.id)
    .filter(id => !new RegExp('case\\s+"' + id + '"').test(source));
  assert.deepEqual(missing, []);
});

test("classifies a native Channel Poll independently from a Channel Quiz", async () => {
  const question = "Which topic should we cover?";
  const result = await classifyHydraWhatsAppIntent("Publish a Channel Poll: " + question, async () =>
    JSON.stringify({ action: "channel_poll", args: { channelJid: "123@newsletter", question, options: ["Physics", "Chemistry"] } })
  );
  assert.equal(result.action, "channel_poll");
  assert.deepEqual(result.args.options, ["Physics", "Chemistry"]);
});

test("limits tagged group administrators to group-scoped WhatsApp actions", () => {
  assert.equal(isGroupAdminActionAllowed("group_announcement_off"), true);
  assert.equal(isGroupAdminActionAllowed("group_poll"), true);
  assert.equal(isGroupAdminActionAllowed("group_event"), true);
  assert.equal(isGroupAdminActionAllowed("message_delete"), true);
  assert.equal(isGroupAdminActionAllowed("moderation_v2_on"), true);
  assert.equal(isGroupAdminActionAllowed("group_create"), false);
  assert.equal(isGroupAdminActionAllowed("channel_quiz"), false);
  assert.equal(isGroupAdminActionAllowed("profile_name"), false);
  assert.equal(isGroupAdminActionAllowed("contact_block"), false);
});

test("executes destructive group actions without bot confirmation while preserving message-delete handling", async () => {
  const source = await readFile(new URL("../whatsapp-agent.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /pendingConfirmations|HIGH_RISK|confirmation_required|confirm to proceed/);
  assert.match(source, /case "message_delete":[\s\S]*?sock\.sendMessage\(deleteChat, \{ delete: deleteKey \}\)/);
  assert.match(source, /Verified group administrators may invoke only group-scoped actions/);
});

test("includes current group context and verified-admin scope in intent classification", async () => {
  let sent;
  const result = await classifyHydraWhatsAppIntent("Please open the group", async messages => {
    sent = messages;
    return JSON.stringify({ action: "group_announcement_off", args: {} });
  }, { groupJid: "120363000000000000@g.us", authorizationScope: "group_admin" });
  assert.equal(result.action, "group_announcement_off");
  assert.match(sent[0].content, /verified administrator of the current group/);
  assert.match(sent[0].content, /120363000000000000@g.us/);
});


test("routes natural group-setting language through HYDRA tool selection instead of hardcoded phrase matching", async () => {
  for (const prompt of ["lock the group", "admin-only", "make this an announcement-only group", "nobody except admins should be able to post"]) {
    let aiCalled = false;
    const result = await classifyHydraWhatsAppIntent(prompt, async (messages, options) => {
      aiCalled = true;
      assert.equal(options.model, undefined);
      assert.equal(options.tool_choice, "required");
      assert.equal(options.tools?.[0]?.function?.name, "resolve_whatsapp_intent");
      assert.match(messages[0].content, /Do not require exact wording/);
      return { tool_calls: [{ function: { name: "resolve_whatsapp_intent", arguments: JSON.stringify({ action: "group_announcement_on", args: {} }) } }] };
    }, { groupJid: "120363000000000000@g.us", authorizationScope: "owner_group" });
    assert.equal(aiCalled, true, prompt);
    assert.equal(result.action, "group_announcement_on", prompt);
    assert.equal(result.args.groupJid, "120363000000000000@g.us");
  }
});

test("matches the connected bot account through either phone JID or LID participant identity", () => {
  const sock = { user: { id: "2348012345678:4@s.whatsapp.net", lid: "123456789012345@lid" } };
  assert.equal(isBotGroupAdmin(sock, { participants: [
    { id: "123456789012345@lid", admin: "admin" }
  ] }), true);
  assert.equal(isBotGroupAdmin(sock, { participants: [
    { id: "2348012345678@s.whatsapp.net", admin: "superadmin" }
  ] }), true);
  assert.equal(isBotGroupAdmin(sock, { participants: [
    { id: "2348012345678@s.whatsapp.net", admin: null }
  ] }), false);
  assert.equal(isBotGroupAdmin(sock, { participants: [
    { id: "2348099999999@s.whatsapp.net", admin: "admin" }
  ] }), false);
});

test("generates every WhatsApp agent reply through HYDRA's AI response model", async () => {
  let capturedMessages;
  let capturedOptions;
  const reply = await generateHydraReply({
    outcome: "success",
    operation: "group_announcement_on",
    details: { verified_result: "The group is now admin-announcement-only." },
    callAI: async (messages, options) => {
      capturedMessages = messages;
      capturedOptions = options;
      return "The group is now set so only admins can send messages.";
    }
  });
  assert.equal(reply, "The group is now set so only admins can send messages.");
  assert.equal(capturedOptions, undefined);
  assert.match(capturedMessages[0].content, /You are HYDRA/);
  assert.match(capturedMessages[0].content, /Never invent a result/);
  assert.match(capturedMessages[1].content, /admin-announcement-only/);
});

test("does not invent a hardcoded reply when HYDRA response generation fails", async () => {
  await assert.rejects(
    generateHydraReply({
      outcome: "failure",
      operation: "group_announcement_on",
      details: { error: "permission denied" },
      callAI: async () => ""
    }),
    /did not generate a user-facing response/
  );
});

test("uses HYDRA identity and AI-generated response handling for errors and moderation", async () => {
  const source = await readFile(new URL("../whatsapp-agent.js", import.meta.url), "utf8");
  assert.match(source, /You are HYDRA, the WhatsApp operations agent and intent classifier/);
  assert.match(source, /outcome: "failure"/);
  assert.match(source, /outcome: "moderation_warning"/);
  assert.match(source, /outcome: "moderation_removal"/);
  assert.doesNotMatch(source, /Tag Alexa again/);
});


test("uses the previous successful admin-only setting to reopen group messaging", () => {
  const result = resolveContextualGroupFollowUp("open the group back", { lastSuccessfulAction: "group_announcement_on" });
  assert.deepEqual(result, { action: "group_announcement_off", args: {} });
});

test("does not confuse reopening group messaging with disabling join approval", async () => {
  const result = await classifyHydraWhatsAppIntent("open the group back", async () => ({
    tool_calls: [{ function: { name: "resolve_whatsapp_intent", arguments: JSON.stringify({ action: "group_join_approval_off", args: {} }) } }]
  }), {
    groupJid: "120363000000000000@g.us",
    authorizationScope: "owner_group",
    conversationMemory: { lastSuccessfulAction: "group_announcement_on" }
  });
  assert.equal(result.action, "group_announcement_off");
  assert.equal(result.args.groupJid, "120363000000000000@g.us");
  assert.equal(result.contextualFollowUp, true);
});

test("passes the previous clarification into the next intent decision", async () => {
  let systemPrompt = "";
  await classifyHydraWhatsAppIntent("yes restrict them", async messages => {
    systemPrompt = messages[0].content;
    return JSON.stringify({ action: "group_announcement_on", args: {} });
  }, {
    groupJid: "120363000000000000@g.us",
    authorizationScope: "owner_group",
    conversationMemory: { lastClarification: { prompt: "help me lock the group", question: "Do you mean restrict messaging or group information?" } }
  });
  assert.match(systemPrompt, /Recent clarification in this same chat/);
  assert.match(systemPrompt, /restrict messaging or group information/);
});

test("keeps follow-up context scoped to the exact previous group setting", () => {
  assert.equal(resolveContextualGroupFollowUp("open the group back", { lastSuccessfulAction: "group_join_approval_on" }), null);
  assert.equal(resolveContextualGroupFollowUp("allow all members to send messages", { lastSuccessfulAction: "group_announcement_on" })?.action, "group_announcement_off");
});

test("requires a registered function decision and retries malformed model output once", async () => {
  let calls = 0;
  const result = await classifyHydraWhatsAppIntent("lock the group", async (_messages, options) => {
    calls++;
    assert.equal(options.tool_choice, "required");
    if (calls === 1) return "I think you want to lock it.";
    return { tool_calls: [{ function: { name: "resolve_whatsapp_intent", arguments: JSON.stringify({ action: "group_announcement_on", args: {} }) } }] };
  }, { groupJid: "120363000000000000@g.us", authorizationScope: "owner_group" });
  assert.equal(calls, 2);
  assert.equal(result.action, "group_announcement_on");
});

test("includes recent same-chat turns when resolving a short follow-up", async () => {
  let systemPrompt = "";
  const result = await classifyHydraWhatsAppIntent("open it back", async messages => {
    systemPrompt = messages[0].content;
    return { tool_calls: [{ function: { name: "resolve_whatsapp_intent", arguments: JSON.stringify({ action: "group_announcement_off", args: {} }) } }] };
  }, {
    groupJid: "120363000000000000@g.us",
    authorizationScope: "owner_group",
    conversationMemory: { recentTurns: [{ user: "make the group admin-only", assistant: "Completed group_announcement_on.", action: "group_announcement_on" }] }
  });
  assert.match(systemPrompt, /Recent conversation in THIS chat/);
  assert.match(systemPrompt, /make the group admin-only/);
  assert.equal(result.action, "group_announcement_off");
});


test("resolves a mentioned participant through WhatsApp LID mapping and live group metadata", async () => {
  const sock = {
    signalRepository: { lidMapping: { getPNForLID: async lid => lid === "123456789@lid" ? "2348012345678:4@s.whatsapp.net" : null } },
    groupMetadata: async () => ({ participants: [
      { id: "2348012345678@s.whatsapp.net", lid: "123456789@lid", admin: null }
    ] })
  };
  const targets = await resolveParticipantTargets(
    sock,
    "120363000000000000@g.us",
    {},
    { message: { extendedTextMessage: { contextInfo: { mentionedJid: ["123456789@lid"] } } } }
  );
  assert.deepEqual(targets, ["2348012345678@s.whatsapp.net"]);
});

test("resolves a quoted-message sender as the participant target", async () => {
  const sock = {
    groupMetadata: async () => ({ participants: [
      { id: "2348098765432@s.whatsapp.net", admin: null }
    ] })
  };
  const targets = await resolveParticipantTargets(
    sock,
    "120363000000000000@g.us",
    {},
    { message: { extendedTextMessage: { contextInfo: {
      stanzaId: "quoted-message-id",
      participant: "2348098765432:2@s.whatsapp.net",
      remoteJid: "120363000000000000@g.us"
    } } } }
  );
  assert.deepEqual(targets, ["2348098765432@s.whatsapp.net"]);
});

test("accepts explicit phone numbers and deduplicates PN/LID aliases for one participant", async () => {
  const sock = {
    signalRepository: { lidMapping: { getPNForLID: async () => "2348012345678@s.whatsapp.net" } },
    groupMetadata: async () => ({ participants: [
      { id: "2348012345678@s.whatsapp.net", lid: "123456789@lid", phoneNumber: "2348012345678@s.whatsapp.net" }
    ] })
  };
  const targets = await resolveParticipantTargets(
    sock,
    "120363000000000000@g.us",
    { participants: ["2348012345678", "123456789@lid"] },
    {}
  );
  assert.deepEqual(targets, ["2348012345678@s.whatsapp.net"]);
});

test("uses LID JIDs for LID-addressed groups after AI phone normalization", async () => {
  const sock = {
    signalRepository: { lidMapping: {
      getLIDsForPNs: async pns => [{ pn: pns[0], lid: "123456789012345@lid" }]
    } },
    groupMetadata: async () => ({ addressingMode: "lid", participants: [] })
  };
  const targets = await resolveParticipantTargets(
    sock,
    "120363000000000000@g.us",
    {
      participants: ["09012711764"],
      normalizedParticipants: [{ input: "09012711764", e164: "+2349012711764", country: "Nigeria" }]
    },
    {}
  );
  assert.deepEqual(targets, ["123456789012345@lid"]);
});

test("accepts AI-normalized international participant numbers only when they match the supplied input", async () => {
  const { normalizeAiParticipantNumbers } = await import("../whatsapp-agent.js");
  assert.deepEqual(normalizeAiParticipantNumbers({
    participants: ["09012711764"],
    normalizedParticipants: [{ input: "09012711764", e164: "+2349012711764", country: "Nigeria" }]
  }), [{ inputDigits: "09012711764", e164Digits: "2349012711764" }]);
  assert.deepEqual(normalizeAiParticipantNumbers({
    participants: ["0241234567"],
    normalizedParticipants: [{ input: "0241234567", e164: "+233241234567", country: "Ghana" }]
  }), [{ inputDigits: "0241234567", e164Digits: "233241234567" }]);
  assert.deepEqual(normalizeAiParticipantNumbers({
    participants: ["09012711764"],
    normalizedParticipants: [{ input: "08000000000", e164: "+2348000000000", country: "Nigeria" }]
  }), []);
  assert.deepEqual(normalizeAiParticipantNumbers({
    participants: ["09012711764"],
    normalizedParticipants: [{ input: "09012711764", e164: "2349012711764", country: "Nigeria" }]
  }), []);
});

test("asks for a target instead of inventing one when no participant is identified", async () => {
  await assert.rejects(
    resolveParticipantTargets({ groupMetadata: async () => ({ participants: [] }) }, "120363000000000000@g.us", {}, {}),
    /Mention them, reply to their message, or provide their full WhatsApp number/i
  );
});


test("reports per-person participant results and sends invite fallback for privacy-restricted additions", async () => {
  const sent = [];
  const sock = {
    groupParticipantsUpdate: async (_group, [jid], operation) => {
      assert.equal(operation, "add");
      return [{ jid, status: jid.startsWith("234801") ? "200" : "403" }];
    },
    groupInviteCode: async () => "freshInviteCode",
    sendMessage: async (jid, payload) => sent.push({ jid, payload })
  };
  const result = await performParticipantOperation({
    sock,
    groupJid: "120363000000000000@g.us",
    args: { participants: ["2348011111111", "2348022222222"] },
    msg: {},
    operation: "add",
    metadata: { participants: [
      { id: "2348011111111@s.whatsapp.net" },
      { id: "2348022222222@s.whatsapp.net" }
    ] }
  });
  assert.equal(result.total, 2);
  assert.equal(result.succeeded, 1);
  assert.equal(result.invited, 1);
  assert.equal(result.failed, 0);
  assert.equal(sent.length, 1);
  assert.match(sent[0].payload.text, /https:\/\/chat\.whatsapp\.com\/freshInviteCode/);
});

test("recovers from a transient 408 while adding a participant and verifies membership", async () => {
  let calls = 0;
  let metadataCalls = 0;
  const sock = {
    groupParticipantsUpdate: async () => {
      calls++;
      return [{ status: calls === 1 ? "408" : "200" }];
    },
    groupMetadata: async () => {
      metadataCalls++;
      return { participants: [] };
    }
  };
  const result = await performParticipantOperation({
    sock,
    groupJid: "120363000000000000@g.us",
    args: { participants: ["2348131872290"] },
    msg: {},
    operation: "add",
    metadata: { participants: [] }
  });
  assert.equal(calls, 2);
  assert.equal(metadataCalls, 2);
  assert.equal(result.succeeded, 1);
  assert.equal(result.failed, 0);
});

test("does not retry a 408 if WhatsApp already added the participant before timing out", async () => {
  let calls = 0;
  const target = "2348131872290@s.whatsapp.net";
  const sock = {
    groupParticipantsUpdate: async () => {
      calls++;
      return [{ status: "408" }];
    },
    groupMetadata: async () => ({ participants: [{ id: target }] })
  };
  const result = await performParticipantOperation({
    sock,
    groupJid: "120363000000000000@g.us",
    args: { participants: ["2348131872290"] },
    msg: {},
    operation: "add",
    metadata: { participants: [] }
  });
  assert.equal(calls, 1);
  assert.equal(result.succeeded, 1);
  assert.equal(result.failed, 0);
});

test("does not report a failed removal as successful", async () => {
  const sock = {
    groupParticipantsUpdate: async (_group, [jid], operation) => {
      assert.equal(operation, "remove");
      return [{ jid, status: jid.startsWith("234803") ? "200" : "403" }];
    }
  };
  const result = await performParticipantOperation({
    sock,
    groupJid: "120363000000000000@g.us",
    args: { participants: ["2348033333333", "2348044444444"] },
    msg: {},
    operation: "remove",
    metadata: { participants: [
      { id: "2348033333333@s.whatsapp.net" },
      { id: "2348044444444@s.whatsapp.net" }
    ] }
  });
  assert.equal(result.succeeded, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.invited, 0);
});


test("uses JARVIS direct phone-to-JID addition without onWhatsApp preflight", async () => {
  let addCalls = 0;
  let preflightCalls = 0;
  const sock = {
    onWhatsApp: async () => { preflightCalls++; return [{ exists: false }]; },
    groupParticipantsUpdate: async (group, [jid], operation) => {
      addCalls++;
      assert.equal(group, "120363000000000000@g.us");
      assert.equal(jid, "09012711764@s.whatsapp.net");
      assert.equal(operation, "add");
      return [{ jid, status: "200" }];
    }
  };
  const result = await performParticipantOperation({
    sock, groupJid: "120363000000000000@g.us",
    args: { participants: ["09012711764"] }, msg: {}, operation: "add",
    metadata: { participants: [] }
  });
  assert.equal(preflightCalls, 0);
  assert.equal(addCalls, 1);
  assert.equal(result.succeeded, 1);
  assert.equal(result.failed, 0);
});

test("captures WhatsApp HTTP 400 response details without retrying or losing the supplied target", async () => {
  let calls = 0;
  const sock = {
    groupParticipantsUpdate: async () => {
      calls++;
      return [{ status: "400", content: { error: "bad-request", message: "participant is not eligible" } }];
    }
  };
  const result = await performParticipantOperation({
    sock, groupJid: "120363000000000000@g.us",
    args: { participants: ["2348131872290"] }, msg: {}, operation: "add",
    metadata: { participants: [] }
  });
  assert.equal(calls, 1);
  assert.equal(result.failed, 1);
  assert.match(result.details.join(" "), /HTTP 400/i);
  assert.match(result.details.join(" "), /participant is not eligible/i);
  assert.doesNotMatch(result.details.join(" "), /2348131872290/);
});

test("preserves structured details from thrown WhatsApp HTTP 400 errors", async () => {
  const error = new Error("Bad Request");
  error.output = { statusCode: 400, payload: { message: "group participant rejected" } };
  const sock = { groupParticipantsUpdate: async () => { throw error; } };
  const result = await performParticipantOperation({
    sock, groupJid: "120363000000000000@g.us",
    args: { participants: ["2348131872290"] }, msg: {}, operation: "add",
    metadata: { participants: [] }
  });
  assert.equal(result.failed, 1);
  assert.match(result.details.join(" "), /HTTP 400/i);
  assert.match(result.details.join(" "), /group participant rejected/i);
});


test("recognises nested WhatsApp participant error 408 inside an outer HTTP 400 and does not report a false add success", async () => {
  let calls = 0;
  let metadataCalls = 0;
  const nestedTimeout = {
    status: "400",
    response: JSON.stringify({
      tag: "participant",
      attrs: {
        jid: "123456789@lid",
        error: "408",
        phone_number: "2348131872290@s.whatsapp.net"
      }
    })
  };
  const sock = {
    groupParticipantsUpdate: async () => {
      calls++;
      return [calls === 1 ? nestedTimeout : nestedTimeout];
    },
    groupMetadata: async () => {
      metadataCalls++;
      return { participants: [] };
    }
  };
  const result = await performParticipantOperation({
    sock,
    groupJid: "120363000000000000@g.us",
    args: { participants: ["2348131872290"] },
    msg: {},
    operation: "add",
    metadata: { participants: [] }
  });
  assert.equal(calls, 2, "nested 408 should trigger one guarded retry");
  assert.equal(metadataCalls, 3, "membership must be checked before and after retry");
  assert.equal(result.succeeded, 0);
  assert.equal(result.failed, 1);
  assert.match(result.details.join(" "), /timed out/i);
  assert.doesNotMatch(result.details.join(" "), /already supplied and resolved/i);
});

test("does not let participant operation result objects get treated as unconditional success", async () => {
  const source = await readFile(new URL("../whatsapp-agent.js", import.meta.url), "utf8");
  assert.match(source, /const participantResult = result && typeof result === "object" \? result\.participantOperation : null/);
  assert.match(source, /participantResult\.failed > 0/);
  assert.match(source, /outcome: operationOutcome/);
  assert.doesNotMatch(source, /outcome: "success", operation: action\.id, details: \{ verified_result: result \}/);
});


test("does not treat a missing Baileys add status as success unless fresh group metadata confirms membership", async () => {
  let metadataCalls = 0;
  const sock = {
    groupParticipantsUpdate: async () => [{ jid: "2349012711764@s.whatsapp.net" }],
    groupMetadata: async () => {
      metadataCalls++;
      return { participants: [] };
    }
  };
  const result = await performParticipantOperation({
    sock,
    groupJid: "120363000000000000@g.us",
    args: { participants: ["09012711764"] },
    msg: {},
    operation: "add",
    metadata: { participants: [] }
  });
  assert.equal(metadataCalls, 1);
  assert.equal(result.succeeded, 0);
  assert.equal(result.failed, 1);
  assert.match(result.details.join(" "), /no success status/i);
});


test("extracts explicit participant phone numbers from the incoming request even when the model omits tool arguments", () => {
  assert.deepEqual(extractExplicitPhoneNumbers("Add +234 813 187 2290 to this group"), ["+234 813 187 2290"]);
  assert.deepEqual(extractExplicitPhoneNumbers("Please add 09012711764"), ["09012711764"]);
  assert.deepEqual(extractExplicitPhoneNumbers("Add 2348131872290@s.whatsapp.net"), []);
});

test("normalizes explicit international participant numbers without relying on model-generated mappings", () => {
  const participants = extractExplicitPhoneNumbers("Add +234 813 187 2290");
  const args = {
    participants,
    normalizedParticipants: [{
      input: participants[0],
      e164: "+" + participants[0].replace(/\D/g, ""),
      country: "explicit international calling code"
    }]
  };
  assert.deepEqual(normalizeAiParticipantNumbers(args), [{
    inputDigits: "2348131872290",
    e164Digits: "2348131872290"
  }]);
});


test("asks the AI to infer country using plain JSON output without forced tool calling", async () => {
  let captured;
  const result = await resolveParticipantPhoneNumbersWithAI(["08131872290"], async (messages, options) => {
    captured = { messages, options };
    return JSON.stringify({
      normalizedParticipants: [{ input: "08131872290", e164: "+2348131872290", country: "Nigeria" }],
      clarification: ""
    });
  });
  assert.equal(result.normalizedParticipants[0].e164, "+2348131872290");
  assert.equal(result.normalizedParticipants[0].country, "Nigeria");
  assert.equal(result.clarification, "");
  assert.match(captured.messages[0].content, /Do not use the bot owner's location, a configured default country/);
  assert.match(captured.messages[0].content, /Return ONLY one valid JSON object/);
  assert.equal(captured.options.tool_choice, undefined);
  assert.equal(captured.options.tools, undefined);
  assert.equal(captured.options.response_format.type, "json_schema");
  assert.equal(captured.options.response_format.json_schema.name, "phone_number_resolution");
  assert.equal(captured.options.response_format.json_schema.strict, true);
  assert.deepEqual(captured.options.response_format.json_schema.schema.required, [
    "normalizedParticipants", "clarification"
  ]);
  assert.equal(captured.options.response_format.json_schema.schema.additionalProperties, false);
});

test("uses the AI's own clarification when a participant number is genuinely ambiguous", async () => {
  const result = await resolveParticipantPhoneNumbersWithAI(["020 1234 5678"], async () => JSON.stringify({
    normalizedParticipants: [],
    clarification: "Could you tell me which country issued this number?"
  }));
  assert.equal(result.normalizedParticipants.length, 0);
  assert.equal(result.clarification, "Could you tell me which country issued this number?");
});

test("rejects AI mappings that do not correspond to an actual supplied input", async () => {
  const result = await resolveParticipantPhoneNumbersWithAI(["08131872290"], async () => JSON.stringify({
    normalizedParticipants: [{ input: "09012711764", e164: "+2349012711764", country: "Nigeria" }],
    clarification: ""
  }));
  assert.equal(result.normalizedParticipants.length, 0);
});
