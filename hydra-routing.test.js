import test from "node:test";
import assert from "node:assert/strict";
import { detectOwnerAgentRoute, hasExplicitDevelopmentAction, isExplicitWhatsAppRequest } from "./hydra-routing.js";

test("routes WhatsApp capability questions to HYDRA", () => {
  assert.equal(detectOwnerAgentRoute("can you execute WhatsApp commands"), "hydra");
  assert.equal(detectOwnerAgentRoute("what WhatsApp group commands can you handle"), "hydra");
});

test("routes group setting operations and follow-ups to HYDRA", () => {
  assert.equal(detectOwnerAgentRoute("help me lock the group"), "hydra");
  assert.equal(detectOwnerAgentRoute("open the group back"), "hydra");
});

test("keeps actual software development tasks with DEVORA", () => {
  assert.equal(detectOwnerAgentRoute("build a WhatsApp bot in my GitHub repository"), "developer");
  assert.equal(detectOwnerAgentRoute("inspect my repository and fix the API"), "developer");
  assert.equal(detectOwnerAgentRoute("fix WhatsApp group action handling in my codebase"), "developer");
  assert.equal(hasExplicitDevelopmentAction("build a WhatsApp bot in my GitHub repository"), true);
});

test("does not force ordinary chat into either specialist agent", () => {
  assert.equal(detectOwnerAgentRoute("are you online"), null);
  assert.equal(detectOwnerAgentRoute("show my DEVORA task status"), null);
  assert.equal(detectOwnerAgentRoute("show the WhatsApp group status"), "hydra");
  assert.equal(isExplicitWhatsAppRequest("hello"), false);
});
