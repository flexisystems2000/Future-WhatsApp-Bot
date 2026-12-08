import test from "node:test";
import assert from "node:assert/strict";
import {
  resolveParticipantIdentityJids,
  participantMatchesIdentity,
  resolveParticipantTargets
} from "../whatsapp-agent.js";

test("resolves a LID to its phone-number JID using getPNsForLIDs", async () => {
  const calls = [];
  const sock = {
    signalRepository: {
      lidMapping: {
        async getPNsForLIDs(values) {
          calls.push(values);
          return [{ pn: "2348131872290@s.whatsapp.net" }];
        }
      }
    }
  };

  const result = await resolveParticipantIdentityJids(sock, "123456789012345@lid");
  assert.deepEqual(calls, [["123456789012345@lid"]]);
  assert.deepEqual(result, [
    "123456789012345@lid",
    "2348131872290@s.whatsapp.net"
  ]);
});

test("resolves a phone-number JID to its LID using getLIDsForPNs", async () => {
  const calls = [];
  const sock = {
    signalRepository: {
      lidMapping: {
        async getLIDsForPNs(values) {
          calls.push(values);
          return [{ lid: "123456789012345@lid" }];
        }
      }
    }
  };

  const result = await resolveParticipantIdentityJids(sock, "2348131872290@s.whatsapp.net");
  assert.deepEqual(calls, [["2348131872290@s.whatsapp.net"]]);
  assert.deepEqual(result, [
    "2348131872290@s.whatsapp.net",
    "123456789012345@lid"
  ]);
});

test("matches group metadata where participant id is a LID and phoneNumber is a PN JID", () => {
  const participant = {
    id: "123456789012345@lid",
    phoneNumber: "2348131872290@s.whatsapp.net"
  };

  assert.equal(
    participantMatchesIdentity(participant, new Set(["2348131872290@s.whatsapp.net"])),
    true
  );
});

test("keeps the original identity when no LID mapping is available", async () => {
  const sock = { signalRepository: { lidMapping: {} } };
  assert.deepEqual(
    await resolveParticipantIdentityJids(sock, "123456789012345@lid"),
    ["123456789012345@lid"]
  );
});

test("uses the AI-normalized E.164 number for a direct phone add target", async () => {
  const targets = await resolveParticipantTargets(
    { groupMetadata: async () => ({ addressingMode: "pn", participants: [] }) },
    "120363000000000000@g.us",
    {
      participants: ["08131872290"],
      normalizedParticipants: [
        { input: "08131872290", e164: "+2348131872290", country: "Nigeria" }
      ]
    },
    {},
    null
  );

  assert.deepEqual(targets, ["2348131872290@s.whatsapp.net"]);
});

test("uses the AI-normalized E.164 number when a phone is mixed with a LID mention", async () => {
  const targets = await resolveParticipantTargets(
    { signalRepository: { lidMapping: {} } },
    "120363000000000000@g.us",
    {
      participants: ["08131872290", "123456789012345@lid"],
      normalizedParticipants: [
        { input: "08131872290", e164: "+2348131872290", country: "Nigeria" }
      ]
    },
    {},
    { participants: [] }
  );

  assert.deepEqual(targets, [
    "2348131872290@s.whatsapp.net",
    "123456789012345@lid"
  ]);
});
