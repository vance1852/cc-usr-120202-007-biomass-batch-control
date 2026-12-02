import test from "node:test";
import assert from "node:assert/strict";
import { checkScenario, loadScenario } from "../src/scenario-validator.mjs";

const url = new URL("../fixtures/scenario.json", import.meta.url);

test("场景通过消息契约校验", () => {
  assert.deepEqual(checkScenario(loadScenario(url)), []);
});

test("场景包含独立角色、设备和契约", () => {
  const value = loadScenario(url);
  assert.ok(value.actors.length >= 3);
  assert.ok(value.devices.length >= 3);
  assert.ok(value.contracts.length >= 2);
});

test("场景保留迟到和重复转发线索", () => {
  const value = loadScenario(url);
  assert.ok(value.messages.some((item) => item.observedAt !== item.receivedAt));
  const counts = new Map();
  for (const item of value.messages) counts.set(item.messageId, (counts.get(item.messageId) ?? 0) + 1);
  assert.ok([...counts.values()].some((count) => count > 1));
});
