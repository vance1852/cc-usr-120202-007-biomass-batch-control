// 端到端合成演练：本地排产与物料移交服务。
// 全部数据为合成，不操作任何真实生产设备。
//
// 演练覆盖：
//  1. 原料/产物保留实际批次去向（批次谱系 + 两本账）
//  2. 两班争用同一缓冲区：实际交接与拟改派分开登记
//  3. 原仓断连：账面移动 != 净空，bookOnly 在途单不可收货
//  4. 迟到抽样只覆盖部分：已交出成品不失去原依据
//  5. 独立替代物隔离后改派给后班，按实际接收 + 当前有效配方办理下一笔
//  6. 四类查询：原班持有量 / 改派可兑现范围 / 下一轮用途 / 在途操作人

import { HandoverService, DomainError } from "./service/handover-service.mjs";
import { SyntheticMessageBus } from "./service/bus.mjs";
import { envelope, registerGateway } from "./service/gateway.mjs";

const line = (title) => console.log(`\n──────── ${title} ────────`);
const show = (label, value) => console.log(`${label}:`, JSON.stringify(value, null, 2));

const service = new HandoverService();
const bus = new SyntheticMessageBus();
registerGateway(bus, service);

// ---- 1. 合成角色、设备、资源、时窗、配方 ------------------------------
line("1. 注册合成角色/设备/资源/时窗/配方");
for (const actor of [
  { actorId: "wh", role: "warehouse_operator", label: "仓储岗" },
  { actorId: "A", role: "process_operator", label: "生产班 A（原班）" },
  { actorId: "B", role: "process_operator", label: "生产班 B（后班）" },
  { actorId: "qa", role: "quality_reviewer", label: "验收端" },
]) {
  service.registerActor(actor);
}
service.registerDevice({ deviceId: "silo-S1", kind: "silo_level_sensor", epoch: "epoch-1" });
service.registerDevice({ deviceId: "conv-V", kind: "conveyor_controller", epoch: "epoch-2" });
service.registerResource({ resourceId: "BUF", kind: "buffer", label: "临时缓冲仓" });
service.registerResource({ resourceId: "S1", kind: "silo", label: "原仓 S1" });
service.registerResource({ resourceId: "S2", kind: "silo", label: "替代仓 S2" });
service.registerResource({ resourceId: "ST-A", kind: "staging", label: "A 接料工位" });
service.registerResource({ resourceId: "ST-B", kind: "staging", label: "B 接料工位" });
service.registerWindow({ windowId: "W1", conveyorId: "V", fromTick: 10, toTick: 14 });
service.registerWindow({ windowId: "W2", conveyorId: "V", fromTick: 16, toTick: 20 });
service.registerRecipe({ recipeId: "RC-1", materialType: "wood-chip", purpose: "closeout", validFrom: 0, version: "v1" });
service.registerRecipe({ recipeId: "RC-2", materialType: "wood-chip", purpose: "intake", validFrom: 0, version: "v1" });
service.registerRecipe({ recipeId: "RC-2-v2", materialType: "wood-chip", purpose: "intake", validFrom: 25, version: "v2" });
console.log("注册完成（全部为本地合成资料）");

// ---- 2. 原料部分进线，拆分保留量与可释放量 ----------------------------
line("2. 原料批 R-100 部分进线 1000kg，A 切出 600kg 保留收尾");
service.receiveLot({
  lotId: "R-100",
  materialType: "wood-chip",
  quantity: 1000,
  unit: "kg",
  ownerShiftId: "A",
  resourceId: "BUF",
});
service.grantConsent({ shiftId: "A", lotId: "R-100" });
service.splitSublot({
  lotId: "R-100",
  fromSublotId: "R-100-S1",
  newSublotId: "R-100-keep",
  quantity: 600,
  custodianShiftId: "A",
});
show("R-100 批次去向", service.traceLot("R-100").sublots);

// ---- 3. 成品登记与实际交接（依据快照固化） ----------------------------
line("3. A 用保留料产出成品 P-1 并实际交给验收端");
service.recordWeighing({ lotId: "R-100", sublotId: "R-100-keep", quantity: 200, result: "weighed" });
service.registerProduct({
  productId: "P-1",
  lotId: "R-100",
  sourceSublotIds: ["R-100-keep"],
  quantity: 200,
  shiftId: "A",
});
service.handoverProduct({ productId: "P-1", toShiftId: "qa", actorId: "A", evidence: ["synthetic-receipt-qa-1"] });
show("P-1 交接时的依据快照", service.productBasis("P-1").basisSnapshot.map((b) => b.basisId));

// ---- 4. 迟到抽样只覆盖部分，成品原依据保留 ----------------------------
line("4. 迟到抽样只覆盖 R-100-S1 的 150/400kg，P-1 原依据不失效");
service.recordSample({
  lotId: "R-100",
  sublotId: "R-100-S1",
  coveredQuantity: 150,
  result: "qualified-partial",
  late: true,
  evidence: ["synthetic-late-sample"],
});
const basisAfter = service.productBasis("P-1");
show("P-1 依据保留情况", {
  snapshotBasis: basisAfter.basisSnapshot.map((b) => b.basisId),
  revisionNotes: basisAfter.revisionNotes,
});

// ---- 5. 两班争用缓冲区：A 先占 W1，B 的申请进拟改派 -------------------
line("5. A、B 各办一笔争用缓冲区的请求");
const aReq = service.requestBuffer({ shiftId: "A", resourceId: "BUF", windowId: "W1", quantity: 600, purpose: "closeout" });
const bReq = service.requestBuffer({ shiftId: "B", resourceId: "BUF", windowId: "W1", quantity: 400, purpose: "intake" });
show("A 的请求", aReq);
show("B 的请求（争用 -> 拟改派，未实际交接）", bReq);
show("两本账（实际 vs 拟办）", {
  actual: service.ledgers().actualHandover.length,
  dispatch: service.ledgers().dispatch.length,
});

// ---- 6. 原仓断连：账面移动不能说明净空 --------------------------------
line("6. 原仓 S1 断连，登记账面移动；bookOnly 在途单禁止实物收货");
service.receiveLot({ lotId: "R-200", materialType: "wood-chip", quantity: 300, unit: "kg", ownerShiftId: "A", resourceId: "S1" });
service.detachSilo({ lotId: "R-200" });
service.openMovement({
  movementId: "MOV-1",
  sublotId: "R-200-S1",
  quantity: 300,
  fromResourceId: "S1",
  toResourceId: "ST-A",
  custodianShiftId: "A",
});
try {
  service.markArrived({ movementId: "MOV-1", actorId: "wh" });
} catch (error) {
  show("断连仓到货被拒绝", { code: error.code, reason: error.message });
}
show("账面移动登记", service.ledgers().bookMoves);
try {
  service.confirmPhysicalEmpty({ resourceId: "S1", actorId: "wh" });
} catch (error) {
  show("断连状态下点检被拒绝", { code: error.code, reason: error.message });
}
// 重连并现场点检后才能证实净空
service.reconnectSilo({ lotId: "R-200", at: 22 });
service.confirmPhysicalEmpty({ resourceId: "S1", actorId: "wh", evidence: ["synthetic-empty-check"] });
show("S1 净空证实", service.traceLot("R-200").connected);

// ---- 7. 独立替代物隔离登记，改派给 B 并实际收货 -----------------------
line("7. 替代批 R-300 隔离未投入，实证后改派给 B 实际接收");
service.receiveLot({
  lotId: "R-300",
  materialType: "wood-chip",
  quantity: 400,
  unit: "kg",
  ownerShiftId: "wh",
  resourceId: "S2",
});
service.splitSublot({
  lotId: "R-300",
  fromSublotId: "R-300-S1",
  newSublotId: "R-300-iso",
  quantity: 400,
  isolated: true,
  custodianShiftId: "wh",
});
service.recordSample({ lotId: "R-300", sublotId: "R-300-iso", coveredQuantity: 400, result: "qualified" });
const substitute = service.proposeSubstituteRedispatch({
  requestId: bReq.requestId,
  shiftId: "B",
  lotId: "R-300",
  sublotId: "R-300-iso",
  quantity: 400,
  windowId: "W2",
});
const substituteProposalId = substitute.payload.proposalId;
show("替代物改派（拟办）", substitute);
service.openMovement({
  movementId: "MOV-2",
  sublotId: "R-300-iso",
  quantity: 400,
  fromResourceId: "S2",
  toResourceId: "ST-B",
  windowId: "W2",
  proposalId: substituteProposalId,
  custodianShiftId: "wh",
});
service.dispatchMovement({ movementId: "MOV-2", actorId: "wh" });
service.markArrived({ movementId: "MOV-2", actorId: "wh" });
service.receiveMovement({ movementId: "MOV-2", actorId: "B", receiverShiftId: "B" });
show("改派兑现范围（实际收货后）", service.queryRedispatchFulfillable());

// ---- 8. 后班按实际接收 + 当前有效配方办理下一笔 -----------------------
line("8. B 的下一笔受理：核对实际接收与有效配方");
const intake = service.acceptNextIntake({
  shiftId: "B",
  sublotId: "R-300-iso",
  recipeId: "RC-2",
  at: 20,
  quantity: 300,
});
show("B 下一笔受理结果", intake);
try {
  // RC-2-v2 要 tick 25 才生效
  service.acceptNextIntake({ shiftId: "B", sublotId: "R-300-iso", recipeId: "RC-2-v2", at: 20 });
} catch (error) {
  show("未生效配方被拒绝", { code: error.code, reason: error.message });
}

// ---- 9. 四类查询 ------------------------------------------------------
line("9. 查询一：当前仍归原班 A 的量");
show("A 持有量", service.queryHeldByOwner("A").lots.map((lot) => ({
  lotId: lot.lotId,
  heldByOwner: lot.heldByOwner,
  inTransit: lot.inTransit,
  receivedElsewhere: lot.receivedElsewhere,
})));

line("10. 查询二：改派能兑现的范围");
show("改派提案", service.queryRedispatchFulfillable());

line("11. 查询三：下一轮可用于哪个用途（at=26，新配方已生效）");
show("B 下一轮可用物料与用途", service.queryNextRoundUsable({ shiftId: "B", at: 26 }));

line("12. 查询四：谁能操作某一份在途物料");
service.openMovement({
  movementId: "MOV-3",
  sublotId: "R-100-S1",
  quantity: 400,
  fromResourceId: "BUF",
  toResourceId: "ST-A",
  windowId: "W1",
  custodianShiftId: "A",
});
show("MOV-3 opened 阶段可操作人", service.queryInTransitOperators("R-100-S1"));
service.dispatchMovement({ movementId: "MOV-3", actorId: "wh" });
show("MOV-3 dispatched 阶段可操作人", service.queryInTransitOperators("R-100-S1"));
try {
  // B 班无权替仓储/接料岗推进这条在途单
  service.markArrived({ movementId: "MOV-3", actorId: "B" });
} catch (error) {
  show("越权操作被拒绝", { code: error.code, reason: error.message });
}

// ---- 13. 合成消息总线：重复消息不产生第二条事实 -----------------------
line("13. 总线幂等：同一 messageId 重复到达只办一次");
const msg = envelope("msg-demo-1", "weighing_submitted", {
  basisId: "basis-bus-1",
  lotId: "R-100",
  sublotId: "R-100-keep",
  quantity: 50,
  result: "weighed",
}, { observedAt: "2026-12-04T10:00:00.000Z" });
const first = await bus.dispatch(msg);
const second = await bus.dispatch({ ...msg, envelopeId: "env-demo-1-copy" });
show("重复消息结果", { first: first.ok, second, basisCount: service.snapshot().seq });

console.log("\n演练结束：全部为本地合成办理，未触发任何真实设备动作。");
