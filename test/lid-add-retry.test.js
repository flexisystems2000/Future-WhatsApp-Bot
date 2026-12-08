import test from "node:test";
import assert from "node:assert/strict";
import { performParticipantOperation } from "../whatsapp-agent.js";

test("retries a LID add rejected with 400 using the phone-number JID", async () => {
  const calls = [];
  const sock = {
    signalRepository: { lidMapping: {
      getPNsForLIDs: async () => [{ pn: "2349012711764@s.whatsapp.net" }]
    } },
    groupParticipantsUpdate: async (_group, [jid]) => {
      calls.push(jid);
      if (jid.endsWith("@lid")) throw Object.assign(new Error("bad-request"), { data: 400 });
      return [{ jid, status: "200" }];
    }
  };
  const result = await performParticipantOperation({
    sock, groupJid: "120363000000000000@g.us",
    args: { participants: ["123456789012345@lid"] }, msg: {}, operation: "add",
    metadata: { addressingMode: "lid", participants: [] }
  });
  assert.deepEqual(calls, ["123456789012345@lid", "2349012711764@s.whatsapp.net"]);
  assert.equal(result.succeeded, 1);
});
