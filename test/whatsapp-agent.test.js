import test from "node:test";
import assert from "node:assert/strict";
import { listWhatsAppCapabilities, classifyWhatsAppIntent } from "../whatsapp-agent.js";

test("registers exactly 90 distinct WhatsApp agent capabilities", () => {
  const capabilities = listWhatsAppCapabilities();
  const ids = capabilities.map(item => item.id);
  assert.equal(capabilities.length, 90);
  assert.equal(new Set(ids).size, 90);
});

test("at least 60 percent of protocol-eligible capabilities use native Baileys operations", () => {
  const capabilities = listWhatsAppCapabilities();
  const eligible = capabilities.filter(item => item.category !== "automation");
  const native = eligible.filter(item => item.native);
  assert.ok(native.length / eligible.length >= 0.6);
});

test("accepts only an action from the registered capability catalogue", async () => {
  const result = await classifyWhatsAppIntent("Publish a Channel Quiz", async () =>
    JSON.stringify({ action: "channel_quiz", args: { channelJid: "123@newsletter" } })
  );
  assert.equal(result.action, "channel_quiz");
  assert.equal(result.args.channelJid, "123@newsletter");
});

test("fails closed on model-generated actions outside the registry", async () => {
  const result = await classifyWhatsAppIntent("Do something unknown", async () =>
    JSON.stringify({ action: "delete_entire_account", args: {} })
  );
  assert.equal(result.action, "CHAT");
});

test("classifies Channel Questions as native free-form questions, not polls", async () => {
  const question = "What topic should we cover next?";
  const result = await classifyWhatsAppIntent("Ask my Channel: " + question, async () =>
    JSON.stringify({ action: "channel_question", args: { channelJid: "123@newsletter", question } })
  );
  assert.equal(result.action, "channel_question");
  assert.equal(result.args.question, question);
  assert.equal(listWhatsAppCapabilities().find(item => item.id === "channel_question")?.native, true);
});
