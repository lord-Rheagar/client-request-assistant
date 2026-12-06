import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SCENARIOS, sayParams } from "../../src/demo/say.ts";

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
});
