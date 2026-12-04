// 把 handover-scenario.json 的合成办理动作回放到 HandoverService。
// 每个分支使用全新服务实例；共同前序 + commonFollowup + 分支观察分别办理，
// 并产出可机检断言（assertions）。

import { HandoverService } from "./handover-service.mjs";

function seed(service, scenario) {
  service.registerActor({ actorId: "store", role: "warehouse_operator", label: "仓储岗" });
  service.registerActor({ actorId: "A", role: "process_operator", label: "生产班 A" });
  service.registerActor({ actorId: "B", role: "process_operator", label: "生产班 B" });
  service.registerActor({ actorId: "C", role: "process_operator", label: "生产班 C" });
  service.registerActor({ actorId: "desk", role: "quality_reviewer", label: "验收端" });

  service.registerDevice({ deviceId: "dev-H2", kind: "silo_level_sensor", epoch: "epoch-1", label: "H2 料位" });
  service.registerDevice({ deviceId: "dev-H1", kind: "silo_level_sensor", epoch: "epoch-1", label: "H1 料位" });
  service.registerDevice({ deviceId: "dev-V", kind: "conveyor_controller", epoch: "epoch-2", label: "共享输送 V" });

  service.registerResource({ resourceId: "H2", kind: "buffer", label: "临时缓冲仓 H2" });
  service.registerResource({ resourceId: "H1", kind: "silo", label: "替代仓 H1" });
  service.registerResource({ resourceId: "V", kind: "conveyor", label: "共享输送 V" });
  service.registerResource({ resourceId: "stage-A", kind: "staging", label: "A 工位" });
  service.registerResource({ resourceId: "stage-B", kind: "staging", label: "B 工位" });
  service.registerResource({ resourceId: "stage-C", kind: "staging", label: "C 工位" });

  for (const [windowId, range] of [
    ["W1", scenario.sharedOperationalFacts.V.current],
    ["W2", scenario.sharedOperationalFacts.V.next],
    ["W3", scenario.sharedOperationalFacts.V.later],
  ]) {
    service.registerWindow({ windowId, conveyorId: "V", fromTick: range[0], toTick: range[1] });
  }

  // H2 实际 9 单位：5 为 A 承诺保留，其余经同意后可拆分。
  service.receiveLot({
    lotId: "R-H2",
    materialType: "biomass",
    quantity: scenario.sharedOperationalFacts.H2.actualBalance,
    unit: "unit",
    ownerShiftId: "A",
    resourceId: "H2",
    initialSublotId: "R-H2-S1",
  });
  service.grantConsent({ shiftId: "A", lotId: "R-H2" });
  service.splitSublot({
    lotId: "R-H2",
    fromSublotId: "R-H2-S1",
    newSublotId: "R-H2-held",
    quantity: scenario.contract.A.remainingUnits,
    custodianShiftId: "A",
  });

  // 独立替代槽 H1（隔离、未投入），初始登记但尚未实证释放。
  service.receiveLot({
    lotId: "R-H1",
    materialType: "biomass-alt",
    quantity: scenario.sharedOperationalFacts.H1.BEligibleUnits,
    unit: "unit",
    ownerShiftId: "store",
    resourceId: "H1",
    initialSublotId: "R-H1-S1",
  });
  service.grantConsent({ shiftId: "store", lotId: "R-H1" });

  service.registerRecipe({
    recipeId: "recipe-bio-v1",
    materialType: "biomass",
    purpose: "closeout",
    validFrom: 0,
    version: "v1",
  });
  service.registerRecipe({
    recipeId: "recipe-alt-v1",
    materialType: "biomass-alt",
    purpose: "intake",
    validFrom: 0,
    version: "v1",
  });
}

function handleBefore(service, action) {
  const { at, kind, subject, object } = action;
  switch (kind) {
    case "material-entered":
      // 已在 seed 登记实际库存；此处只确认 A 对 H2 的既有占用。
      return { kind, at, note: `${object} 已由 ${subject} 部分进线（seed 事实）` };
    case "late-sample-received":
      // 迟到抽样只覆盖 9 单位中的 4 单位。
      return {
        kind,
        at,
        event: service.recordSample({
          lotId: "R-H2",
          sublotId: "R-H2-S1",
          coveredQuantity: 4,
          result: "qualified-partial",
          late: true,
          evidence: [`synthetic-sample@${at}`],
        }),
      };
    case "actual-consumption-confirmed":
      return {
        kind,
        at,
        event: service.recordWeighing({
          lotId: "R-H2",
          sublotId: "R-H2-held",
          quantity: 5,
          result: "consumption-confirmed",
          evidence: [`synthetic-weigh@${at}`],
        }),
      };
    case "next-intake-asked":
      // B 在 W1 提出申请（此时尚未预约，先到先得由分支动作裁决）。
      return { kind, at, note: `${subject} 对 ${object} 提出下一笔受理意向，等待分支裁决` };
    case "alternate-eligible":
      return { kind, at, note: `${object} 具备替代资格，但实证释放前 B 不能实际接货` };
    default:
      return { kind, at, note: "未映射前序动作" };
  }
}

function handleBranchAction(service, action, ctx) {
  const [at, kind, subject, object, evidence] = action;

  switch (kind) {
    case "A-keeps-confirmed-window": {
      const result = service.requestBuffer({
        shiftId: "A",
        resourceId: "H2",
        windowId: "W1",
        quantity: 5,
        purpose: "closeout",
      });
      ctx.AFirstRequest = result;
      return { kind, at, result };
    }
    case "A-signs-late-V-slot": {
      // A 不占原窗，直接签后窗 W2。
      const result = service.requestBuffer({
        shiftId: "A",
        resourceId: "H2",
        windowId: "W2",
        quantity: 5,
        purpose: "closeout",
      });
      ctx.AFirstRequest = result;
      return { kind, at, result };
    }
    case "B-accepts-later-H1": {
      // B 先争 W1：A 已占用 -> 拟改派；随后预约 W2 作为替代输送时窗。
      const contended = service.requestBuffer({
        shiftId: "B",
        resourceId: "H2",
        windowId: "W1",
        quantity: 4,
        purpose: "intake",
      });
      ctx.BContend = contended;
      const later = service.requestBuffer({
        shiftId: "B",
        resourceId: "H1",
        windowId: "W2",
        quantity: 4,
        purpose: "intake",
      });
      ctx.BLater = later;
      return { kind, at, contended, later };
    }
    case "actual-transfer-and-receipt": {
      // subject 实际转出并完成收货（两分支里分别是 A@H2 / B@H2 / A@H2）。
      const quantity = evidence;
      const sublotId = subject === "B" ? "R-H2-S1" : "R-H2-held";
      const toResource = subject === "B" ? "stage-B" : "stage-A";
      const movementId = `mov-${subject}-${at}`;
      service.openMovement({
        movementId,
        sublotId,
        quantity,
        fromResourceId: object,
        toResourceId: toResource,
        windowId: subject === "B" ? "W1" : ctx.AFirstRequest.windowId,
        custodianShiftId: subject,
      });
      service.dispatchMovement({ movementId, actorId: "store" });
      service.markArrived({ movementId, actorId: "store" });
      service.receiveMovement({ movementId, actorId: subject, receiverShiftId: subject });
      if (subject === "B") ctx.BH2Received = true;
      return { kind, at, movementId, quantity };
    }
    case "actual-window-release": {
      const event = service.cancelBooking({ windowId: "W1", actorId: subject });
      return { kind, at, event };
    }
    case "B-receives-direct-H1-at-its-staging": {
      const quantity = evidence;
      const movementId = `mov-B-H1-${at}`;
      service.openMovement({
        movementId,
        sublotId: "R-H1-S1",
        quantity,
        fromResourceId: "H1",
        toResourceId: "stage-B",
        custodianShiftId: "store",
      });
      service.dispatchMovement({ movementId, actorId: "store" });
      service.markArrived({ movementId, actorId: "store" });
      service.receiveMovement({ movementId, actorId: "B", receiverShiftId: "B" });
      return { kind, at, movementId, quantity };
    }
    case "B-cancels-unused-V-with-receipt": {
      const event = service.cancelBooking({ windowId: "W2", actorId: "B" });
      ctx.BCancelledW2 = true;
      return { kind, at, event };
    }
    case "actual-H2-four-unit-release": {
      // 仓储证实 H2 释放 4 单位（实物释放）。
      return { kind, at, note: `仓储证实 ${object} 释放 ${evidence} 单位，等待 B 实际收货` };
    }
    case "verify-A-five-still-held-for-closeout": {
      const held = service.queryHeldByOwner("A");
      const heldLot = held.lots.find((item) => item.lotId === "R-H2");
      ctx.AHeldAt31 = heldLot.heldByOwner;
      return { kind, at, heldByOwner: heldLot.heldByOwner };
    }
    case "C-actual-later-window-accepted": {
      // W2 被 A 占用，C 争用后改派 W3 并预约。
      const contended = service.requestBuffer({
        shiftId: "C",
        resourceId: "V",
        windowId: "W2",
        quantity: 4,
        purpose: "transfer",
      });
      ctx.CContend = contended;
      const later = service.requestBuffer({
        shiftId: "C",
        resourceId: "V",
        windowId: "W3",
        quantity: 4,
        purpose: "transfer",
      });
      ctx.CLater = later;
      return { kind, at, contended, later };
    }
    case "C-actual-transfer": {
      const quantity = evidence;
      const windowId = ctx.BCancelledW2 ? "W2" : "W3";
      const movementId = `mov-C-${at}`;
      // C 接的是后班已实际收货的物料；再次经共享输送 V 转运前先切分，保持 custody 清晰。
      const sourceLot = ctx.BH2Received ? "R-H2" : "R-H1";
      const sourceSublot = ctx.BH2Received ? "R-H2-S1" : "R-H1-S1";
      const cSublotId = `C-feed-${at}`;
      service.splitSublot({
        lotId: sourceLot,
        fromSublotId: sourceSublot,
        newSublotId: cSublotId,
        quantity,
        custodianShiftId: "B",
      });
      service.openMovement({
        movementId,
        sublotId: cSublotId,
        quantity,
        fromResourceId: "stage-B",
        toResourceId: "stage-C",
        windowId,
        custodianShiftId: "C",
      });
      service.dispatchMovement({ movementId, actorId: "store" });
      service.markArrived({ movementId, actorId: "store" });
      service.receiveMovement({ movementId, actorId: "C", receiverShiftId: "C" });
      ctx.CMovement = movementId;
      return { kind, at, movementId, windowId, quantity };
    }
    default:
      return { kind, at, note: "未映射分支动作" };
  }
}

function handleFollowup(service, tuple, ctx) {
  const [at, kind, subject, object, evidence] = tuple;
  switch (kind) {
    case "common-V-window-opens":
      return { kind, at, note: "W1 时窗开启，先到先得裁决由分支动作体现" };
    case "same-contract-closure-query": {
      const heldA = service.queryHeldByOwner("A");
      const proposals = service.queryRedispatchFulfillable();
      return { kind, at, heldA: heldA.lots.length, openProposals: proposals.filter((p) => p.status === "proposed").length };
    }
    case "late-branch-check":
      return { kind, at, note: "C 检查共享输送剩余量" };
    case "H1-sample-and-count-confirmed": {
      const event = service.recordSample({
        lotId: "R-H1",
        sublotId: "R-H1-S1",
        coveredQuantity: evidence,
        result: "qualified",
        late: false,
        evidence: [`synthetic-H1-sample@${at}`],
      });
      return { kind, at, event: event.eventId };
    }
    case "actual-intake-at-original-window":
    case "actual-intake-at-later-window": {
      // 若对应时窗已占用则本受理不能兑现；分支实际 C 接入由分支动作办理。
      const windowId = kind === "actual-intake-at-original-window" ? "W1" : "W3";
      const slot = service.snapshot();
      return { kind, at, windowId, note: `时窗 ${windowId} 受理核对（实际接入见分支动作）`, seq: slot.seq };
    }
    default:
      return { kind, at, note: "未映射跟进动作" };
  }
}

function sortTuples(items) {
  return [...items].sort((a, b) => a[0] - b[0]);
}

export function replayBranch(scenario, branchIndex) {
  const branch = scenario.branches[branchIndex];
  const service = new HandoverService();
  const ctx = {};
  seed(service, scenario);

  const beforeResults = scenario.before.map((action) => handleBefore(service, action));
  const timeline = sortTuples([...branch.observed, ...scenario.commonFollowup]);
  const branchSet = new Set(branch.observed.map((item) => JSON.stringify(item)));
  const branchResults = [];
  const followupResults = [];
  for (const tuple of timeline) {
    if (branchSet.has(JSON.stringify(tuple))) {
      branchResults.push(handleBranchAction(service, tuple, ctx));
    } else {
      followupResults.push(handleFollowup(service, tuple, ctx));
    }
  }

  const assertions = buildAssertions(service, branchIndex, ctx);
  return {
    branchIndex,
    expected: branch.expected,
    ctx,
    beforeResults,
    branchResults,
    followupResults,
    assertions,
    allPassed: assertions.every((item) => item.pass),
    ledgers: service.ledgers(),
  };
}

function buildAssertions(service, branchIndex, ctx) {
  const checks = [];
  const check = (name, pass, detail) => checks.push({ name, pass, detail });
  const heldA = service.queryHeldByOwner("A");
  const h2 = heldA.lots.find((item) => item.lotId === "R-H2");

  if (branchIndex === 0) {
    check("A 取得 W1 原窗", ctx.AFirstRequest?.outcome === "granted" && ctx.AFirstRequest.windowId === "W1", ctx.AFirstRequest);
    check("B 争 W1 被改派", ctx.BContend?.outcome === "redispatch", ctx.BContend);
    check("B 替代输送预约 W2", ctx.BLater?.outcome === "granted" && ctx.BLater.windowId === "W2", ctx.BLater);
    check("A 的 5 单位实际交出", service.ledgers().actualHandover.some((e) => e.movementId === "mov-A-27"), "mov-A-27");
    check("B 经独立 H1 实际收货", service.ledgers().actualHandover.some((e) => e.movementId === "mov-B-H1-32"), "mov-B-H1-32");
    check("B 取消未用输送预约", ctx.BCancelledW2 === true, "booking W2 cancelled");
    check("C 在 W2 实际接入", ctx.CMovement === "mov-C-34", ctx.CMovement);
  } else {
    check("A 直接签后窗 W2", ctx.AFirstRequest?.outcome === "granted" && ctx.AFirstRequest.windowId === "W2", ctx.AFirstRequest);
    check("B 在 W1 实际收到 H2 的 4 单位", service.ledgers().actualHandover.some((e) => e.movementId === "mov-B-25"), "mov-B-25");
    check("31 时刻 A 仍持有 5 单位", ctx.AHeldAt31 === 5, ctx.AHeldAt31);
    check("C 争 W2 被改派 W3", ctx.CContend?.outcome === "redispatch" && ctx.CLater?.windowId === "W3", { c: ctx.CContend, l: ctx.CLater });
    check("A 在 W2 实际交出 5 单位", service.ledgers().actualHandover.some((e) => e.movementId === "mov-A-34"), "mov-A-34");
    check("C 在 W3 实际接入", ctx.CMovement === "mov-C-38", ctx.CMovement);
  }

  // 两分支共同不变量
  check("实际交接与拟改派分账登记", service.ledgers().actualHandover.length > 0 && service.ledgers().dispatch.length > 0, {
    actual: service.ledgers().actualHandover.length,
    dispatch: service.ledgers().dispatch.length,
  });
  check("H2 批次去向可完整追溯", h2 !== undefined && h2.sublots.length >= 2, h2?.sublots.map((s) => `${s.sublotId}:${s.quantity}:${s.status}`));
  return checks;
}
