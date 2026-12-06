import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isSyntheticChannelName, SCENARIOS, sayParams, userTokenFor } from "../../src/demo/say.ts";

describe("demo-say", () => {
  it("names posts the way seed-demo does", () => {
    const p = sayParams({ channel: "C1", persona: "sam", text: "hi" });
    assert.equal(p.username, "Sam (incident responder, synthetic)");
  });
  it("rejects unknown personas and empty text", () => {
    assert.throws(() => sayParams({ channel: "C1", persona: "mallory", text: "hi" }), /Unknown persona/);
    assert.throws(() => sayParams({ channel: "C1", persona: "dana", text: " " }), /empty/);
  });
  it("covers the scenarios with fictional personas only", () => {
    for (const s of Object.values(SCENARIOS)) assert.doesNotThrow(() => sayParams({ channel: "C1", persona: s.as, text: s.text }));
    assert.equal(Object.keys(SCENARIOS).length, 7);
  });

  it("uses a real account's token only when it looks like a user token", () => {
    assert.equal(userTokenFor("dana", { SLACK_USER_TOKEN_DANA: "xoxp-123" }), "xoxp-123");
    assert.equal(userTokenFor("Dana", { SLACK_USER_TOKEN_DANA: " xoxp-123 " }), "xoxp-123");
    assert.equal(userTokenFor("dana", { SLACK_USER_TOKEN_DANA: "xoxb-bot" }), null);
    assert.equal(userTokenFor("dana", {}), null);
    assert.equal(userTokenFor("mallory", { SLACK_USER_TOKEN_MALLORY: "xoxp-1" }), null);
  });

  it("posts only into channels named synthetic", () => {
    assert.equal(isSyntheticChannelName("kestrel-lend-synthetic"), true);
    assert.equal(isSyntheticChannelName("general"), false);
    assert.equal(isSyntheticChannelName(undefined), false);
  });
});
