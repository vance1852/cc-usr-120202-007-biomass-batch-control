import test from "node:test";
import assert from "node:assert/strict";
import { HandoverService, DomainError } from "../src/service/handover-service.mjs";
import { EventStore } from "../src/service/event-store.mjs";
import { SyntheticMessageBus } from "../src/service/bus.mjs";
import { envelope, registerGateway } from "../src/service/gateway.mjs";
import { replayBranch } from "../src/service/scenario-replay.mjs";
import fs from "node:fs";

function baseService() {
  const service = new HandoverService();
  service.registerActor({ actorId: "wh", role: "warehouse_operator", label: "仓储" });
  service.registerActor({ actorId: "A", role: "process_operator", label: "A 班" });
  service.registerActor({ actorId: "B", role: "process_operator", label: "B 班" });
  service.registerActor({ actorId: "qa", role: "quality_reviewer", label: "验收" });
  service.registerResource({ resourceId: "BUF", kind: "buffer" });
  service.registerResource({ resourceId: "S1", kind: "silo" });
  service.registerResource({ resourceId: "S2", kind: "silo" });
  service.registerResource({ resourceId: "ST-A", kind: "staging" });
  service.registerResource({ resourceId: "ST-B", kind: "staging" });
  service.registerWindow({ windowId: "W1", conveyorId: "V", fromTick: 1, toTick: 5 });
  service.registerWindow({ windowId: "W2", conveyorId: "V", fromTick: 6, toTick: 10 });
  service.registerRecipe({ recipeId: "R1", materialType: "wood-chip", purpose: "intake", validFrom: 0, version: "v1" });
  return service;
}

test("拆分原班物料前必须取得同意", () => {
  const service = baseService();
  service.receiveLot({ lotId: "L1", materialType: "wood-chip", quantity: 100, ownerShiftId: "A", resourceId: "BUF" });
  assert.throws(
    () => service.splitSublot({ lotId: "L1", fromSublotId: "L1-S1", newSublotId: "L1-S2", quantity: 30 }),
    (error) => error instanceof DomainError && error.code === "consent-required",
  );
  service.grantConsent({ shiftId: "A", lotId: "L1" });
  service.splitSublot({ lotId: "L1", fromSublotId: "L1-S1", newSublotId: "L1-S2", quantity: 30 });
  const trace = service.traceLot("L1");
  assert.equal(trace.balances.total, 100);
  assert.deepEqual(trace.sublots.map((s) => s.quantity).sort(), [30, 70]);
});

test("隔离替代物可在未取得原班同意下独立成批", () => {
  const service = baseService();
  service.receiveLot({ lotId: "L9", materialType: "wood-chip", quantity: 50, ownerShiftId: "wh", resourceId: "S2" });
  service.splitSublot({
    lotId: "L9",
    fromSublotId: "L9-S1",
    newSublotId: "L9-iso",
    quantity: 50,
    isolated: true,
    custodianShiftId: "wh",
  });
  const sub = service.traceLot("L9").sublots.find((s) => s.sublotId === "L9-iso");
  assert.equal(sub.isolated, true);
});

test("争用同一时窗：先到先得，后到者只登记拟改派", () => {
  const service = baseService();
  service.receiveLot({ lotId: "L1", materialType: "wood-chip", quantity: 100, ownerShiftId: "A", resourceId: "BUF" });
  const first = service.requestBuffer({ shiftId: "A", resourceId: "BUF", windowId: "W1", quantity: 50, purpose: "closeout" });
  const second = service.requestBuffer({ shiftId: "B", resourceId: "BUF", windowId: "W1", quantity: 40, purpose: "intake" });
  assert.equal(first.outcome, "granted");
  assert.equal(second.outcome, "redispatch");
  const ledgers = service.ledgers();
  // 拟办阶段实际交接账应为空
  assert.equal(ledgers.actualHandover.length, 0);
  assert.ok(ledgers.dispatch.some((e) => e.kind === "redispatch-proposal"));
  const proposals = service.queryRedispatchFulfillable();
  const pending = proposals.find((p) => p.status === "proposed" && p.kind === "window-redispatch");
  assert.equal(pending.fulfillableQuantity, 40);
  assert.equal(pending.candidateWindowId, "W2");
});

test("原仓断连：账面移动不代表净空，bookOnly 在途单禁止到货/收货", () => {
  const service = baseService();
  service.receiveLot({ lotId: "L2", materialType: "wood-chip", quantity: 80, ownerShiftId: "A", resourceId: "S1" });
  service.detachSilo({ lotId: "L2" });
  service.openMovement({ movementId: "M1", sublotId: "L2-S1", quantity: 80, fromResourceId: "S1", toResourceId: "ST-A" });
  assert.equal(service.ledgers().bookMoves.length, 1);
  assert.throws(() => service.markArrived({ movementId: "M1", actorId: "wh" }), (e) => e.code === "book-only");
  assert.throws(() => service.receiveMovement({ movementId: "M1", actorId: "A", receiverShiftId: "A" }), (e) => e.code === "book-only");
  // 净空只能由现场点检证实
  service.reconnectSilo({ lotId: "L2", at: 9 });
  service.confirmPhysicalEmpty({ resourceId: "S1", actorId: "wh", evidence: ["empty-check"] });
  const operators = service.queryInTransitOperators("L2-S1");
  assert.equal(operators.bookOnly, true);
});

test("迟到抽样只覆盖部分：已交出成品保留原依据并加注记", () => {
  const service = baseService();
  service.receiveLot({ lotId: "L3", materialType: "wood-chip", quantity: 500, ownerShiftId: "A", resourceId: "BUF" });
  service.grantConsent({ shiftId: "A", lotId: "L3" });
  service.splitSublot({ lotId: "L3", fromSublotId: "L3-S1", newSublotId: "L3-keep", quantity: 200 });
  service.recordWeighing({ lotId: "L3", sublotId: "L3-keep", quantity: 200, result: "weighed" });
  service.registerProduct({ productId: "P1", lotId: "L3", sourceSublotIds: ["L3-keep"], quantity: 200, shiftId: "A" });
  service.handoverProduct({ productId: "P1", toShiftId: "qa", actorId: "A" });
  const before = service.productBasis("P1");
  assert.equal(before.basisSnapshot.length, 1);

  // 迟到抽样只覆盖另一子批的一部分
  service.recordSample({ lotId: "L3", sublotId: "L3-S1", coveredQuantity: 100, result: "partial", late: true });
  const after = service.productBasis("P1");
  assert.equal(after.basisSnapshot.length, 1, "原依据快照不得被替换");
  assert.equal(after.revisionNotes.length, 1);
  assert.equal(after.revisionNotes[0].retainedOriginalBasis, true);
});

test("后班只能按实际接收且在有效期内的配方办理下一笔", () => {
  const service = baseService();
  service.registerRecipe({ recipeId: "R2", materialType: "wood-chip", purpose: "closeout", validFrom: 20, version: "v2" });
  service.receiveLot({ lotId: "L4", materialType: "wood-chip", quantity: 60, ownerShiftId: "wh", resourceId: "S2" });
  // 未实际收货前不能受理
  assert.throws(
    () => service.acceptNextIntake({ shiftId: "B", sublotId: "L4-S1", recipeId: "R1", at: 5 }),
    (e) => e.code === "not-received",
  );
  service.openMovement({ movementId: "M2", sublotId: "L4-S1", quantity: 60, fromResourceId: "S2", toResourceId: "ST-B" });
  service.dispatchMovement({ movementId: "M2", actorId: "wh" });
  service.markArrived({ movementId: "M2", actorId: "wh" });
  service.receiveMovement({ movementId: "M2", actorId: "B", receiverShiftId: "B" });
  // 配方未生效
  assert.throws(
    () => service.acceptNextIntake({ shiftId: "B", sublotId: "L4-S1", recipeId: "R2", at: 10 }),
    (e) => e.code === "recipe-not-effective",
  );
  const decision = service.acceptNextIntake({ shiftId: "B", sublotId: "L4-S1", recipeId: "R1", at: 10, quantity: 25 });
  assert.equal(decision.accepted, true);
  assert.equal(decision.quantity, 25);
  // 非 custody 岗位不能办理
  assert.throws(
    () => service.acceptNextIntake({ shiftId: "A", sublotId: "L4-S1", recipeId: "R1", at: 10 }),
    (e) => e.code === "wrong-custodian",
  );
});

test("在途操作权限按角色和状态裁决，越权被拒绝", () => {
  const service = baseService();
  service.receiveLot({ lotId: "L5", materialType: "wood-chip", quantity: 30, ownerShiftId: "A", resourceId: "BUF" });
  service.openMovement({ movementId: "M3", sublotId: "L5-S1", quantity: 30, fromResourceId: "BUF", toResourceId: "ST-A" });
  // opened 阶段只有仓储能 dispatch
  assert.throws(() => service.dispatchMovement({ movementId: "M3", actorId: "A" }), (e) => e.code === "not-authorized");
  service.dispatchMovement({ movementId: "M3", actorId: "wh" });
  // B 班 process_operator 可以 arrive，但不能 receive（receive 只属于接料 process 岗？——同角色时由 actor 岗决定）
  service.markArrived({ movementId: "M3", actorId: "A" });
  const candidates = service.queryInTransitOperators("L5-S1");
  assert.equal(candidates.state, "arrived");
  assert.ok(candidates.actors.some((a) => a.actorId === "A" && a.operations.includes("receive")));
  service.receiveMovement({ movementId: "M3", actorId: "A", receiverShiftId: "A" });
  assert.equal(service.queryInTransitOperators("L5-S1").inTransit, false);
});

test("收货确认人必须就是接收值班岗", () => {
  const service = baseService();
  service.receiveLot({ lotId: "L5b", materialType: "wood-chip", quantity: 10, ownerShiftId: "wh", resourceId: "BUF" });
  service.openMovement({ movementId: "M3b", sublotId: "L5b-S1", quantity: 10, fromResourceId: "BUF", toResourceId: "ST-B" });
  service.dispatchMovement({ movementId: "M3b", actorId: "wh" });
  service.markArrived({ movementId: "M3b", actorId: "wh" });
  assert.throws(
    () => service.receiveMovement({ movementId: "M3b", actorId: "A", receiverShiftId: "B" }),
    (e) => e.code === "receiver-mismatch",
  );
  service.receiveMovement({ movementId: "M3b", actorId: "B", receiverShiftId: "B" });
});

test("改派提案在实际收货后才兑现", () => {
  const service = baseService();
  service.receiveLot({ lotId: "L6", materialType: "wood-chip", quantity: 70, ownerShiftId: "wh", resourceId: "S2" });
  const req = service.requestBuffer({ shiftId: "B", resourceId: "BUF", windowId: "W1", quantity: 70, purpose: "intake" });
  const proposal = service.proposeSubstituteRedispatch({
    requestId: req.requestId,
    shiftId: "B",
    lotId: "L6",
    sublotId: "L6-S1",
    quantity: 70,
    windowId: "W2",
  });
  const proposalId = proposal.payload.proposalId;
  let item = service.queryRedispatchFulfillable().find((p) => p.proposalId === proposalId);
  assert.equal(item.status, "proposed");
  service.openMovement({ movementId: "M4", sublotId: "L6-S1", quantity: 70, fromResourceId: "S2", toResourceId: "ST-B", windowId: "W2", proposalId });
  service.dispatchMovement({ movementId: "M4", actorId: "wh" });
  service.markArrived({ movementId: "M4", actorId: "wh" });
  service.receiveMovement({ movementId: "M4", actorId: "B", receiverShiftId: "B" });
  item = service.queryRedispatchFulfillable().find((p) => p.proposalId === proposalId);
  assert.equal(item.status, "fulfilled");
  assert.equal(item.fulfillableQuantity, 70);
});

test("事件存储重建状态后结果一致（事件溯源）", () => {
  const store = new EventStore();
  const service = new HandoverService(store);
  service.registerActor({ actorId: "wh", role: "warehouse_operator" });
  service.registerResource({ resourceId: "BUF", kind: "buffer" });
  service.receiveLot({ lotId: "L7", materialType: "wood-chip", quantity: 40, ownerShiftId: "wh", resourceId: "BUF" });
  const rebuilt = new HandoverService(store);
  assert.deepEqual(rebuilt.traceLot("L7").balances.total, 40);
});

test("迟到抽样的修订注记在事件存储重建后仍然保留", () => {
  const store = new EventStore();
  const service = new HandoverService(store);
  service.registerActor({ actorId: "qa", role: "quality_reviewer" });
  service.registerActor({ actorId: "A", role: "process_operator" });
  service.registerResource({ resourceId: "BUF", kind: "buffer" });
  service.receiveLot({ lotId: "LR", materialType: "wood-chip", quantity: 100, ownerShiftId: "A", resourceId: "BUF" });
  service.grantConsent({ shiftId: "A", lotId: "LR" });
  service.splitSublot({ lotId: "LR", fromSublotId: "LR-S1", newSublotId: "LR-k", quantity: 40 });
  service.recordWeighing({ lotId: "LR", sublotId: "LR-k", quantity: 40, result: "weighed" });
  service.registerProduct({ productId: "PR", lotId: "LR", sourceSublotIds: ["LR-k"], quantity: 40, shiftId: "A" });
  service.handoverProduct({ productId: "PR", toShiftId: "qa", actorId: "A" });
  service.recordSample({ lotId: "LR", sublotId: "LR-S1", coveredQuantity: 20, result: "partial", late: true });
  const rebuilt = new HandoverService(store);
  const basis = rebuilt.productBasis("PR");
  assert.equal(basis.basisSnapshot.length, 1);
  assert.equal(basis.revisionNotes.length, 1);
  assert.equal(basis.revisionNotes[0].retainedOriginalBasis, true);
});

test("消息总线对同一 messageId 幂等，重复封装不产生第二条事实", async () => {
  const service = baseService();
  const bus = new SyntheticMessageBus();
  registerGateway(bus, service);
  const msg = envelope("msg-1", "material_received", {
    lotId: "L8",
    materialType: "wood-chip",
    quantity: 20,
    ownerShiftId: "A",
    resourceId: "BUF",
  }, { observedAt: "2026-12-04T08:00:00.000Z" });
  const r1 = await bus.dispatch(msg);
  const r2 = await bus.dispatch({ ...msg, envelopeId: "env-copy" });
  assert.equal(r1.ok, true);
  assert.equal(r2.duplicated, true);
  assert.equal(service.traceLot("L8").balances.total, 20);
  // 网关把业务异常转成失败结果而不是抛出
  const bad = await bus.dispatch(
    envelope("msg-2", "sublot_split", { lotId: "L8", fromSublotId: "L8-S1", newSublotId: "X", quantity: 5 }, { observedAt: "2026-12-04T08:01:00.000Z" }),
  );
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "consent-required");
});

test("handover-scenario 两分支回放断言全部通过", () => {
  const scenario = JSON.parse(fs.readFileSync(new URL("../handover-scenario.json", import.meta.url), "utf8"));
  for (let i = 0; i < scenario.branches.length; i += 1) {
    const report = replayBranch(scenario, i);
    assert.ok(report.allPassed, `分支 ${i + 1} 断言失败：${JSON.stringify(report.assertions.filter((a) => !a.pass))}`);
    assert.ok(report.ledgers.actualHandover.length > 0);
    assert.ok(report.ledgers.dispatch.length > 0);
  }
});

test("切分与多次移动后批次总量守恒", () => {
  const service = baseService();
  service.receiveLot({ lotId: "LC", materialType: "wood-chip", quantity: 100, ownerShiftId: "A", resourceId: "BUF" });
  service.grantConsent({ shiftId: "A", lotId: "LC" });
  service.splitSublot({ lotId: "LC", fromSublotId: "LC-S1", newSublotId: "LC-a", quantity: 30 });
  service.splitSublot({ lotId: "LC", fromSublotId: "LC-S1", newSublotId: "LC-b", quantity: 20 });
  const balances = service.traceLot("LC").balances;
  assert.equal(balances.total, 100);
  assert.equal(balances.heldByOwner, 100);
  // 一笔 30 单位实际交给 B
  service.openMovement({ movementId: "MC", sublotId: "LC-a", quantity: 30, fromResourceId: "BUF", toResourceId: "ST-B" });
  service.dispatchMovement({ movementId: "MC", actorId: "wh" });
  service.markArrived({ movementId: "MC", actorId: "wh" });
  service.receiveMovement({ movementId: "MC", actorId: "B", receiverShiftId: "B" });
  const after = service.traceLot("LC").balances;
  assert.equal(after.total, 100);
  assert.equal(after.heldByOwner, 70);
  assert.equal(after.receivedElsewhere, 30);
});
