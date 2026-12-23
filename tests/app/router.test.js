"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { createRouter } = require("../../src/assistant/router");

const ALL = { canZoho: true, canRag: true };

test("APP-R1: Zoho keywords route to Zoho without calling the model", async () => {
  let called = false;
  const route = createRouter({ classify: async () => { called = true; } });

  for (const question of [
    "Give me my last 5 mails",
    "Show my open deals in CRM",
    "Any new support tickets?",
    "What meetings do I have tomorrow?"
  ]) {
    const decision = await route(question, ALL);
    assert.equal(decision.route, "zoho", question);
    assert.equal(decision.source, "rules");
  }

  assert.equal(called, false);
});

test("APP-R2: email policy questions are not treated as Zoho questions", async () => {
  const route = createRouter({ classify: async () => ({ route: "rag", reason: "policy" }) });

  const decision = await route("What is our email usage policy?", ALL);

  assert.equal(decision.route, "rag");
  assert.equal(decision.source, "local-model");
});

test("APP-R3: model decisions are downgraded without permission", async () => {
  const route = createRouter({ classify: async () => ({ route: "rag" }) });

  const decision = await route("What is the leave policy?", { canZoho: false, canRag: false });

  assert.equal(decision.route, "general");
});

test("APP-R4: router failure returns an undecided route", async () => {
  const route = createRouter({ classify: async () => { throw new Error("ROUTER_HTTP_500"); } });

  const decision = await route("Who won the 2023 cricket world cup?", ALL);

  assert.equal(decision.route, null);
  assert.equal(decision.source, "fallback");
});

test("APP-R5: Zoho is never selected without Zoho access", async () => {
  const route = createRouter({ classify: async () => ({ route: "zoho" }) });

  const decision = await route("show my inbox", { canZoho: false, canRag: true });

  assert.equal(decision.route, "general");
});
