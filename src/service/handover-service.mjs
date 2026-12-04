import { EventStore } from "./event-store.mjs";
import { EVT } from "./events.mjs";
import {
  applyEvent,
  canOperateMovement,
  findSublot,
  lotBalances,
  movementCandidates,
  replay,
} from "./domain.mjs";

export class DomainError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "DomainError";
    this.code = code;
  }
}

const PURPOSES = Object.freeze(["closeout", "intake", "transfer", "holding"]);

export class HandoverService {
  #store;
  #state;
  #seq = 0;

  constructor(store = new EventStore()) {
    this.#store = store;
    this.#state = replay(store.all());
    this.#seq = this.#state.seq;
  }

  // ---- 基础注册 -------------------------------------------------------

  registerActor({ actorId, role, label }) {
    this.#assertNew(!this.#state.actors.has(actorId), "actor-exists", `角色已存在：${actorId}`);
    return this.#emit(EVT.ACTOR_REGISTERED, { actorId, role, label: label ?? actorId });
  }

  registerDevice({ deviceId, kind, epoch, label }) {
    this.#assertNew(!this.#state.devices.has(deviceId), "device-exists", `设备已存在：${deviceId}`);
    return this.#emit(EVT.DEVICE_REGISTERED, { deviceId, kind, epoch, label: label ?? deviceId });
  }

  // kind: silo | buffer | conveyor | staging
  registerResource({ resourceId, kind, label, connected = true, capacity = null }) {
    this.#assertNew(!this.#state.resources.has(resourceId), "resource-exists", `资源已存在：${resourceId}`);
    return this.#emit(EVT.RESOURCE_REGISTERED, { resourceId, kind, label: label ?? resourceId, capacity, connected });
  }

  registerRecipe({ recipeId, materialType, purpose, validFrom, validUntil = null, version }) {
    this.#assertNew(!this.#state.recipes.has(recipeId), "recipe-exists", `配方已存在：${recipeId}`);
    this.#assert(PURPOSES.includes(purpose), "bad-purpose", `未知用途：${purpose}`);
    return this.#emit(EVT.RECIPE_REGISTERED, { recipeId, materialType, purpose, validFrom, validUntil, version });
  }

  registerWindow({ windowId, conveyorId, fromTick, toTick, label }) {
    this.#assertNew(!this.#state.windows.has(windowId), "window-exists", `时窗已存在：${windowId}`);
    return this.#emit(EVT.WINDOW_REGISTERED, {
      windowId,
      conveyorId,
      fromTick,
      toTick,
      label: label ?? `${conveyorId}@${fromTick}-${toTick}`,
    });
  }

  // ---- 批次与子批 -----------------------------------------------------

  // 实际收货：由仓储登记合成收货事实。
  receiveLot(cmd) {
    this.#assert(this.#state.actors.has(cmd.ownerShiftId), "unknown-actor", `未知值班岗：${cmd.ownerShiftId}`);
    this.#assert(this.#state.resources.has(cmd.resourceId), "unknown-resource", `未知资源：${cmd.resourceId}`);
    this.#assertNew(!this.#state.lots.has(cmd.lotId), "lot-exists", `批次已存在：${cmd.lotId}`);
    const resource = this.#state.resources.get(cmd.resourceId);
    const event = this.#emit(EVT.LOT_RECEIVED, {
      lotId: cmd.lotId,
      materialType: cmd.materialType,
      quantity: cmd.quantity,
      unit: cmd.unit ?? "kg",
      ownerShiftId: cmd.ownerShiftId,
      resourceId: cmd.resourceId,
      connected: resource.connected,
      parentLotIds: cmd.parentLotIds ?? [],
      initialSublotId: cmd.initialSublotId,
    });
    return event;
  }

  // 登记独立替代物（隔离、未投入）。来源批次与原批脱钩，单独成批。
  registerIsolatedLot(cmd) {
    const event = this.receiveLot({ ...cmd });
    return event;
  }

  detachSilo({ lotId }) {
    const lot = this.#mustLot(lotId);
    this.#assert(lot.connected, "already-detached", `批次所在仓已断连：${lotId}`);
    return this.#emit(EVT.LOT_DETACHED, { lotId });
  }

  reconnectSilo({ lotId, at }) {
    const lot = this.#mustLot(lotId);
    this.#assert(!lot.connected, "not-detached", `批次所在仓未断连：${lotId}`);
    return this.#emit(EVT.LOT_RECONNECTED, { lotId, reconnectedAt: at });
  }

  // 切分子批。拆分原班物料需先取得该班的同意（对应 canDivideOnlyAfterConsent）。
  splitSublot(cmd) {
    const lot = this.#mustLot(cmd.lotId);
    const parent = lot.sublots.get(cmd.fromSublotId);
    this.#assert(parent, "unknown-sublot", `未知子批：${cmd.fromSublotId}`);
    this.#assert(cmd.quantity > 0 && cmd.quantity <= parent.quantity, "bad-quantity", "拆分数量越界");
    this.#assertNew(
      !lot.sublots.has(cmd.newSublotId),
      "sublot-exists",
      `子批已存在：${cmd.newSublotId}`,
    );
    if (!cmd.isolated) {
      const consentKey = `${lot.ownerShiftId}:${lot.lotId}`;
      this.#assert(
        cmd.consentOverride === true || this.#state.consents.has(consentKey),
        "consent-required",
        `拆分 ${lot.lotId} 须先取得 ${lot.ownerShiftId} 同意`,
      );
    }
    return this.#emit(EVT.SUBLOT_SPLIT, {
      lotId: cmd.lotId,
      fromSublotId: cmd.fromSublotId,
      newSublotId: cmd.newSublotId,
      quantity: cmd.quantity,
      custodianShiftId: cmd.custodianShiftId,
      isolated: cmd.isolated ?? false,
    });
  }

  grantConsent({ shiftId, lotId }) {
    this.#mustLot(lotId);
    this.#assert(this.#state.actors.has(shiftId), "unknown-actor", `未知值班岗：${shiftId}`);
    return this.#emit(EVT.CONSENT_GRANTED, { shiftId, lotId });
  }

  // ---- 称重 / 抽样 / 依据覆盖 ----------------------------------------

  recordWeighing(cmd) {
    const basisId = cmd.basisId ?? this.#id("basis");
    this.#assertNew(!this.#state.basisRecords.has(basisId), "basis-exists", `依据已登记：${basisId}`);
    const sub = cmd.sublotId ? this.#mustSublot(cmd.sublotId) : null;
    this.#assert(cmd.quantity > 0, "bad-quantity", "称重数量必须为正");
    if (sub) this.#assert(cmd.quantity <= sub.quantity, "bad-quantity", "称重数量超过子批余量");
    return this.#emit(EVT.WEIGHING_RECORDED, {
      basisId,
      kind: "weighing",
      sublotId: cmd.sublotId ?? null,
      lotId: cmd.lotId ?? sub?.lotId ?? null,
      quantity: cmd.quantity,
      unit: cmd.unit ?? "kg",
      result: cmd.result ?? "recorded",
      deviceId: cmd.deviceId ?? null,
      evidence: cmd.evidence ?? [],
    });
  }

  // 迟到抽样：覆盖范围只对覆盖到的部分有效；对已交出的成品不溯及无效，只加修订注记。
  recordSample(cmd) {
    const basisId = cmd.basisId ?? this.#id("basis");
    this.#assertNew(!this.#state.basisRecords.has(basisId), "basis-exists", `依据已登记：${basisId}`);
    const sub = cmd.sublotId ? this.#mustSublot(cmd.sublotId) : null;
    this.#assert(cmd.coveredQuantity > 0, "bad-quantity", "覆盖数量必须为正");
    if (sub) this.#assert(cmd.coveredQuantity <= sub.quantity, "bad-quantity", "抽样覆盖超过子批余量");

    const event = this.#emit(EVT.SAMPLE_RECORDED, {
      basisId,
      kind: "sample",
      late: cmd.late ?? false,
      sublotId: cmd.sublotId ?? null,
      lotId: cmd.lotId ?? sub?.lotId ?? null,
      coveredQuantity: cmd.coveredQuantity,
      totalQuantity: cmd.totalQuantity ?? sub?.quantity ?? cmd.coveredQuantity,
      result: cmd.result,
      deviceId: cmd.deviceId ?? null,
      evidence: cmd.evidence ?? [],
    });

    // 若抽样只覆盖一部分，单独登记覆盖边界，供依据有效性查询。
    if (sub && cmd.coveredQuantity < sub.quantity) {
      this.#emit(EVT.BASIS_COVERAGE_RECORDED, {
        basisId: this.#id("basis"),
        kind: "coverage",
        sublotId: sub.sublotId,
        lotId: sub.lotId,
        coveredQuantity: cmd.coveredQuantity,
        uncoveredQuantity: sub.quantity - cmd.coveredQuantity,
        sourceBasisId: basisId,
      });
    }

    // 已交出成品：不撤回原依据，只记录“依据被部分修订”的注记。
    // 迟到抽样即使落在同批的其他子批，也对该批已交出成品加注记，但原依据快照保持有效。
    for (const product of this.#state.products.values()) {
      if (product.status !== "handed-over") continue;
      const sameLot = product.lotId === (sub?.lotId ?? cmd.lotId);
      if (!sameLot) continue;
      const touchesSource = sub ? product.sourceSublotIds.includes(sub.sublotId) : false;
      const scope = touchesSource ? "source-sublot" : "same-lot-other-sublot";
      const detail = cmd.late ? "迟到抽样只覆盖部分物料，原成品依据保留" : "新抽样部分覆盖，原成品依据保留";
      this.#emit(EVT.PRODUCT_REVISION_NOTED, {
        productId: product.productId,
        basisId,
        retainedOriginalBasis: true,
        scope,
        detail,
      });
    }
    return event;
  }

  // ---- 成品与实际成品交接 --------------------------------------------

  registerProduct(cmd) {
    const lot = this.#mustLot(cmd.lotId);
    this.#assertNew(!this.#state.products.has(cmd.productId), "product-exists", `成品已存在：${cmd.productId}`);
    const sourceSublotIds = cmd.sourceSublotIds ?? [];
    for (const sublotId of sourceSublotIds) this.#mustSublot(sublotId);
    // 依据快照在登记时固化；后续抽样变化不替换快照。
    const basisSnapshot = [];
    for (const sublotId of sourceSublotIds) {
      const sub = findSublot(this.#state, sublotId);
      basisSnapshot.push(...sub.basisIds.map((basisId) => this.#state.basisRecords.get(basisId)));
    }
    return this.#emit(EVT.PRODUCT_REGISTERED, {
      productId: cmd.productId,
      lotId: cmd.lotId,
      sourceSublotIds,
      quantity: cmd.quantity,
      unit: cmd.unit ?? lot.unit,
      shiftId: cmd.shiftId ?? lot.ownerShiftId,
      basisSnapshot,
    });
  }

  handoverProduct({ productId, toShiftId, actorId, quantity, evidence }) {
    const product = this.#state.products.get(productId);
    this.#assert(product, "unknown-product", `未知成品：${productId}`);
    this.#assert(product.status === "registered", "product-state", `成品状态不可交接：${product.status}`);
    this.#assert(this.#state.actors.has(toShiftId), "unknown-actor", `未知值班岗：${toShiftId}`);
    return this.#emit(
      EVT.PRODUCT_HANDED_OVER,
      { productId, toShiftId, quantity: quantity ?? product.quantity, evidence: evidence ?? [] },
      actorId,
    );
  }

  // ---- 缓冲区/输送争用：申请、预约、改派 ------------------------------

  // 实际办理一笔争用请求。返回 granted 或 redispatch 两种结果，两者分别登记。
  requestBuffer(cmd) {
    this.#assert(this.#state.actors.has(cmd.shiftId), "unknown-actor", `未知值班岗：${cmd.shiftId}`);
    const resource = this.#state.resources.get(cmd.resourceId);
    this.#assert(resource, "unknown-resource", `未知资源：${cmd.resourceId}`);
    this.#assert(PURPOSES.includes(cmd.purpose), "bad-purpose", `未知用途：${cmd.purpose}`);
    this.#assert(cmd.quantity > 0, "bad-quantity", "申请数量必须为正");
    if (cmd.windowId) this.#assert(this.#state.windows.has(cmd.windowId), "unknown-window", `未知时窗：${cmd.windowId}`);

    const requestId = cmd.requestId ?? this.#id("req");
    this.#emit(EVT.BUFFER_REQUESTED, {
      requestId,
      shiftId: cmd.shiftId,
      resourceId: cmd.resourceId,
      windowId: cmd.windowId ?? null,
      quantity: cmd.quantity,
      unit: cmd.unit ?? "kg",
      purpose: cmd.purpose,
    });

    const windowSlot = cmd.windowId ? this.#state.windows.get(cmd.windowId) : null;
    const conflict = windowSlot?.booking != null;

    if (!conflict) {
      if (windowSlot) {
        this.#emit(EVT.WINDOW_BOOKED, {
          windowId: windowSlot.windowId,
          requestId,
          shiftId: cmd.shiftId,
        });
      }
      this.#emit(EVT.REQUEST_GRANTED, { requestId, windowId: cmd.windowId ?? null });
      return { requestId, outcome: "granted", windowId: cmd.windowId ?? null };
    }

    // 争用：原预约不被抢占，本笔进入拟改派登记（不是实际交接）。
    this.#emit(EVT.REQUEST_REJECTED, { requestId, reason: `时窗 ${cmd.windowId} 已被 ${windowSlot.booking.shiftId} 占用` });
    const proposalId = this.#id("prop");
    this.#emit(EVT.REDISPATCH_PROPOSED, {
      proposalId,
      requestId,
      shiftId: cmd.shiftId,
      kind: "window-redispatch",
      resourceId: cmd.resourceId,
      windowId: null,
      quantity: cmd.quantity,
    });
    return { requestId, outcome: "redispatch", proposalId, reason: "window-contended" };
  }

  cancelBooking({ windowId, requestId, actorId }) {
    const windowSlot = this.#state.windows.get(windowId);
    this.#assert(windowSlot, "unknown-window", `未知时窗：${windowId}`);
    this.#assert(windowSlot.booking, "no-booking", `时窗无预约：${windowId}`);
    return this.#emit(
      EVT.WINDOW_BOOKING_CANCELLED,
      { windowId, requestId: requestId ?? windowSlot.booking.requestId },
      actorId,
    );
  }

  // 提出替代物改派（独立隔离批）。仍是“拟”办，实际兑现要等 movement 收货。
  proposeSubstituteRedispatch(cmd) {
    this.#assert(this.#state.requests.has(cmd.requestId), "unknown-request", `未知申请：${cmd.requestId}`);
    const lot = this.#mustLot(cmd.lotId);
    this.#assert(lot.status === "active", "lot-state", `批次不可用：${lot.status}`);
    const sub = this.#mustSublot(cmd.sublotId);
    this.#assert(cmd.quantity <= sub.quantity, "bad-quantity", "改派数量超过子批余量");
    const proposalId = cmd.proposalId ?? this.#id("prop");
    return this.#emit(EVT.REDISPATCH_PROPOSED, {
      proposalId,
      requestId: cmd.requestId,
      shiftId: cmd.shiftId,
      kind: "substitute-lot",
      lotId: cmd.lotId,
      sublotId: cmd.sublotId,
      quantity: cmd.quantity,
      windowId: cmd.windowId ?? null,
      resourceId: cmd.resourceId ?? null,
    });
  }

  // 后班按“实际接收 + 当前有效配方”受理下一笔：未实际收货的改派不能直接兑现。
  acceptNextIntake(cmd) {
    const recipe = this.#state.recipes.get(cmd.recipeId);
    this.#assert(recipe, "unknown-recipe", `未知配方：${cmd.recipeId}`);
    this.#assert(recipe.status === "active", "recipe-inactive", `配方已失效：${cmd.recipeId}`);
    this.#assert(
      recipe.validFrom <= cmd.at && (recipe.validUntil == null || cmd.at <= recipe.validUntil),
      "recipe-not-effective",
      `配方 ${cmd.recipeId} 在 ${cmd.at} 不在有效期`,
    );
    const sub = this.#mustSublot(cmd.sublotId);
    this.#assert(sub.status === "received", "not-received", "只能按实际接收的物料办理下一笔");
    this.#assert(sub.custodianShiftId === cmd.shiftId, "wrong-custodian", "物料不在申请岗 custody 下");
    return {
      accepted: true,
      sublotId: sub.sublotId,
      lotId: sub.lotId,
      quantity: Math.min(cmd.quantity ?? sub.quantity, sub.quantity),
      recipeId: recipe.recipeId,
      purpose: recipe.purpose,
    };
  }

  // ---- 在途 movement（custody chain） --------------------------------

  openMovement(cmd) {
    const sub = this.#mustSublot(cmd.sublotId);
    this.#assert(!this.#state.movementBySublot.has(sub.sublotId), "already-in-transit", "子批已在途");
    this.#assert(cmd.quantity > 0 && cmd.quantity <= sub.quantity, "bad-quantity", "移动数量越界");
    this.#assert(this.#state.resources.has(cmd.fromResourceId), "unknown-resource", `未知来源资源：${cmd.fromResourceId}`);
    this.#assert(this.#state.resources.has(cmd.toResourceId), "unknown-resource", `未知目标资源：${cmd.toResourceId}`);
    if (cmd.windowId) this.#assert(this.#state.windows.has(cmd.windowId), "unknown-window", `未知时窗：${cmd.windowId}`);
    const lot = this.#mustLot(sub.lotId);

    // 原仓断连：账面移动照记，但只能 bookOnly，不能声明实物净空/到货。
    const bookOnly = lot.connected === false;
    const movementId = cmd.movementId ?? this.#id("mov");
    const event = this.#emit(EVT.MOVEMENT_OPENED, {
      movementId,
      sublotId: sub.sublotId,
      lotId: lot.lotId,
      quantity: cmd.quantity,
      unit: lot.unit,
      fromResourceId: cmd.fromResourceId,
      toResourceId: cmd.toResourceId,
      windowId: cmd.windowId ?? null,
      proposalId: cmd.proposalId ?? null,
      custodianShiftId: cmd.custodianShiftId ?? lot.ownerShiftId,
      bookOnly,
    });
    if (bookOnly) {
      this.#emit(EVT.BOOK_MOVEMENT_RECORDED, {
        movementId,
        lotId: lot.lotId,
        sublotId: sub.sublotId,
        quantity: cmd.quantity,
        reason: "source-silo-disconnected",
        note: "账面移动不代表原仓净空，实物状态待重连点检",
      });
    }
    return event;
  }

  #advanceMovement({ movementId, actorId, operation, eventType, evidence, extra = {} }) {
    const movement = this.#state.movements.get(movementId);
    this.#assert(movement, "unknown-movement", `未知在途单：${movementId}`);
    this.#assert(
      canOperateMovement(this.#state, actorId, movementId, operation),
      "not-authorized",
      `角色无权对 ${movementId} 执行 ${operation}`,
    );
    return this.#emit(eventType, { movementId, evidence: evidence ?? [], ...extra }, actorId);
  }

  dispatchMovement(cmd) {
    return this.#advanceMovement({ ...cmd, operation: "dispatch", eventType: EVT.MOVEMENT_DISPATCHED });
  }

  markArrived(cmd) {
    const movement = this.#state.movements.get(cmd.movementId);
    this.#assert(movement, "unknown-movement", `未知在途单：${cmd.movementId}`);
    this.#assert(!movement.bookOnly, "book-only", "断连仓的账面移动不能标记实物到达");
    return this.#advanceMovement({ ...cmd, operation: "arrive", eventType: EVT.MOVEMENT_ARRIVED });
  }

  receiveMovement(cmd) {
    const movement = this.#state.movements.get(cmd.movementId);
    this.#assert(movement, "unknown-movement", `未知在途单：${cmd.movementId}`);
    this.#assert(!movement.bookOnly, "book-only", "断连仓的账面移动不能确认收货");
    this.#assert(
      cmd.receiverShiftId === cmd.actorId,
      "receiver-mismatch",
      "收货确认人必须就是接收值班岗",
    );
    const event = this.#advanceMovement({
      ...cmd,
      operation: "receive",
      eventType: EVT.MOVEMENT_RECEIVED,
      extra: { receiverShiftId: cmd.receiverShiftId },
    });
    if (movement.proposalId) {
      const proposal = this.#state.proposals.get(movement.proposalId);
      if (proposal && proposal.status === "proposed") {
        this.#emit(EVT.REDISPATCH_FULFILLED, { proposalId: proposal.proposalId, movementId: movement.movementId });
      }
    }
    return event;
  }

  failMovement(cmd) {
    return this.#advanceMovement({ ...cmd, operation: "fail", eventType: EVT.MOVEMENT_FAILED });
  }

  cancelMovement(cmd) {
    return this.#advanceMovement({ ...cmd, operation: "cancel", eventType: EVT.MOVEMENT_CANCELLED });
  }

  // 原仓净空只能由现场点检证实；账面移动不算净空。
  confirmPhysicalEmpty({ resourceId, actorId, evidence }) {
    const resource = this.#state.resources.get(resourceId);
    this.#assert(resource, "unknown-resource", `未知资源：${resourceId}`);
    return this.#emit(
      EVT.PHYSICAL_EMPTY_CONFIRMED,
      { resourceId, evidence: evidence ?? [] },
      actorId,
    );
  }

  // ---- 查询 1：当前仍归原班的量 --------------------------------------

  queryHeldByOwner(shiftId) {
    const lots = [];
    for (const lot of this.#state.lots.values()) {
      if (lot.ownerShiftId !== shiftId) continue;
      const balances = lotBalances(this.#state, lot.lotId);
      const sublots = [...lot.sublots.values()].map((sub) => ({
        sublotId: sub.sublotId,
        quantity: sub.quantity,
        status: sub.status,
        custodianShiftId: sub.custodianShiftId,
        locationResourceId: sub.locationResourceId,
        isolated: sub.isolated,
        inTransit: this.#state.movementBySublot.has(sub.sublotId),
        basisIds: [...sub.basisIds],
      }));
      lots.push({ lotId: lot.lotId, connected: lot.connected, ...balances, sublots });
    }
    return { shiftId, lots };
  }

  // ---- 查询 2：改派能兑现的范围 --------------------------------------

  queryRedispatchFulfillable() {
    const proposals = [];
    for (const proposal of this.#state.proposals.values()) {
      const item = {
        proposalId: proposal.proposalId,
        requestId: proposal.requestId,
        shiftId: proposal.shiftId,
        kind: proposal.kind,
        status: proposal.status,
        proposedQuantity: proposal.quantity,
        fulfillableQuantity: 0,
        blockers: [],
      };
      if (proposal.status === "fulfilled") {
        item.fulfillableQuantity = proposal.quantity;
      } else if (proposal.kind === "window-redispatch") {
        const freeWindow = this.#findFreeWindow(proposal.windowId);
        if (freeWindow) {
          item.fulfillableQuantity = proposal.quantity;
          item.candidateWindowId = freeWindow.windowId;
        } else {
          item.blockers.push("no-free-window");
        }
      } else if (proposal.kind === "substitute-lot") {
        const sub = findSublot(this.#state, proposal.sublotId);
        if (!sub) {
          item.blockers.push("sublot-missing");
        } else if (sub.status !== "received" && this.#state.movementBySublot.has(sub.sublotId)) {
          item.blockers.push("still-in-transit");
        } else {
          item.fulfillableQuantity = Math.min(proposal.quantity, sub.quantity);
          if (proposal.windowId && this.#state.windows.get(proposal.windowId)?.booking) {
            item.blockers.push("window-booked");
          }
        }
      }
      proposals.push(item);
    }
    return proposals;
  }

  // ---- 查询 3：下一轮可用于哪个用途 ----------------------------------

  queryNextRoundUsable({ shiftId, at }) {
    const recipes = [...this.#state.recipes.values()].filter(
      (recipe) =>
        recipe.status === "active" &&
        recipe.validFrom <= at &&
        (recipe.validUntil == null || at <= recipe.validUntil),
    );
    const items = [];
    for (const sublotId of this.#state.sublotIndex.keys()) {
      const sub = findSublot(this.#state, sublotId);
      if (!sub || sub.status !== "received" || sub.custodianShiftId !== shiftId) continue;
      if (this.#state.movementBySublot.has(sublotId)) continue;
      const lot = this.#state.lots.get(sub.lotId);
      const usableRecipes = recipes.filter((recipe) => recipe.materialType === lot.materialType);
      items.push({
        sublotId,
        lotId: lot.lotId,
        quantity: sub.quantity,
        unit: lot.unit,
        isolated: sub.isolated,
        purposes: [...new Set(usableRecipes.map((recipe) => recipe.purpose))],
        recipes: usableRecipes.map((recipe) => ({
          recipeId: recipe.recipeId,
          purpose: recipe.purpose,
          version: recipe.version,
          validFrom: recipe.validFrom,
          validUntil: recipe.validUntil,
        })),
      });
    }
    return { shiftId, at, items };
  }

  // ---- 查询 4：谁能操作某一份在途物料 --------------------------------

  queryInTransitOperators(sublotId) {
    const movementId = this.#state.movementBySublot.get(sublotId);
    if (!movementId) {
      const sub = findSublot(this.#state, sublotId);
      return {
        sublotId,
        inTransit: false,
        custodianShiftId: sub?.custodianShiftId ?? null,
        message: "该子批当前不在途",
      };
    }
    const result = movementCandidates(this.#state, movementId);
    return { sublotId, inTransit: true, ...result };
  }

  // ---- 批次去向台账 ---------------------------------------------------

  traceLot(lotId) {
    const lot = this.#mustLot(lotId);
    const movements = [...this.#state.movements.values()].filter((item) => item.lotId === lotId);
    const receipts = this.#state.handoverLedger.filter((item) => item.lotId === lotId);
    return {
      lotId,
      materialType: lot.materialType,
      ownerShiftId: lot.ownerShiftId,
      connected: lot.connected,
      balances: lotBalances(this.#state, lotId),
      sublots: [...lot.sublots.values()].map((sub) => ({
        sublotId: sub.sublotId,
        quantity: sub.quantity,
        status: sub.status,
        custodianShiftId: sub.custodianShiftId,
        locationResourceId: sub.locationResourceId,
        isolated: sub.isolated,
      })),
      genealogy: {
        parents: [...lot.genealogy.parents],
        children: [...lot.genealogy.children],
        productIds: [...lot.genealogy.productIds],
      },
      movements: movements.map((movement) => ({
        movementId: movement.movementId,
        state: movement.state,
        bookOnly: movement.bookOnly,
        quantity: movement.quantity,
        from: movement.fromResourceId,
        to: movement.toResourceId,
        custodianShiftId: movement.custodianShiftId,
      })),
      handoverEntries: receipts,
    };
  }

  // 两本账分开：实际交接 vs 拟改派/预约。
  ledgers() {
    return {
      actualHandover: this.#state.handoverLedger.map((item) => structuredClone(item)),
      dispatch: this.#state.dispatchLedger.map((item) => structuredClone(item)),
      bookMoves: this.#state.bookMoves.map((item) => structuredClone(item)),
    };
  }

  productBasis(productId) {
    const product = this.#state.products.get(productId);
    this.#assert(product, "unknown-product", `未知成品：${productId}`);
    return {
      productId,
      status: product.status,
      basisSnapshot: structuredClone(product.basisSnapshot),
      revisionNotes: structuredClone(product.revisionNotes),
    };
  }

  // ---- 内部工具 -------------------------------------------------------

  #findFreeWindow(preferredWindowId) {
    const windows = [...this.#state.windows.values()].filter((slot) => slot.booking == null);
    if (preferredWindowId) {
      const preferred = this.#state.windows.get(preferredWindowId);
      if (preferred && preferred.booking == null) return preferred;
    }
    return windows.sort((a, b) => a.fromTick - b.fromTick)[0] ?? null;
  }

  #mustLot(lotId) {
    const lot = this.#state.lots.get(lotId);
    this.#assert(lot, "unknown-lot", `未知批次：${lotId}`);
    return lot;
  }

  #mustSublot(sublotId) {
    const sub = findSublot(this.#state, sublotId);
    this.#assert(sub, "unknown-sublot", `未知子批：${sublotId}`);
    return sub;
  }

  #assert(condition, code, message) {
    if (!condition) throw new DomainError(code, message);
  }

  #assertNew(condition, code, message) {
    if (!condition) throw new DomainError(code, message);
  }

  #id(prefix) {
    this.#seq += 1;
    return `${prefix}-${String(this.#seq).padStart(4, "0")}`;
  }

  #emit(type, payload, actorId = null) {
    const at = typeof payload.at === "number" ? payload.at : this.#state.seq + 1;
    const cleanPayload = { ...payload };
    delete cleanPayload.at;
    const event = this.#store.append({
      type,
      at,
      actorId,
      payload: cleanPayload,
      eventId: `${type}-${this.#store.count() + 1}`,
    });
    applyEvent(this.#state, event);
    this.#seq = this.#state.seq;
    return event;
  }

  // 供消息网关与测试读取
  snapshot() {
    return structuredClone({
      lots: [...this.#state.lots.keys()],
      movements: [...this.#state.movements.keys()],
      requests: [...this.#state.requests.keys()],
      proposals: [...this.#state.proposals.keys()],
      seq: this.#state.seq,
    });
  }
}
