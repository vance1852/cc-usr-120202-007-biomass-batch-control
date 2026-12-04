import { EVT } from "./events.mjs";

export function initialState() {
  return {
    seq: 0,
    actors: new Map(),
    devices: new Map(),
    resources: new Map(),
    recipes: new Map(),
    windows: new Map(),
    lots: new Map(),
    sublotIndex: new Map(), // sublotId -> lotId
    movements: new Map(),
    movementBySublot: new Map(), // 在途子批 -> movementId（received/failed/cancelled 后删除）
    requests: new Map(),
    proposals: new Map(),
    handoverLedger: [], // 实际交接（事实）
    dispatchLedger: [], // 拟办/改派/预约（安排，不等于事实）
    basisRecords: new Map(),
    products: new Map(),
    consents: new Set(), // `${shiftId}:${lotId}`
    bookMoves: [], // 断连仓的账面移动
  };
}

function cloneInitial() {
  return initialState();
}

// 在途操作权限矩阵：状态 -> 操作 -> 允许角色。
// 交接是 custody chain，角色来自合成演员注册表，不允许跨岗操作。
const CUSTODY_RULES = Object.freeze({
  opened: {
    dispatch: ["warehouse_operator"],
    cancel: ["warehouse_operator"],
  },
  dispatched: {
    arrive: ["warehouse_operator", "process_operator"],
    fail: ["warehouse_operator"],
    cancel: ["warehouse_operator"],
  },
  arrived: {
    receive: ["process_operator"],
    fail: ["warehouse_operator"],
  },
  received: {},
  failed: {},
  cancelled: {},
});

export function movementCandidates(state, movementId) {
  const movement = state.movements.get(movementId);
  if (!movement) return null;
  const allowed = CUSTODY_RULES[movement.state] ?? {};
  const actors = [];
  for (const [actorId, actor] of state.actors) {
    const operations = Object.entries(allowed)
      .filter(([, roles]) => roles.includes(actor.role))
      .map(([operation]) => operation);
    if (operations.length) actors.push({ actorId, role: actor.role, label: actor.label, operations });
  }
  return {
    movementId,
    state: movement.state,
    custodianShiftId: movement.custodianShiftId,
    bookOnly: movement.bookOnly,
    actors,
  };
}

export function canOperateMovement(state, actorId, movementId, operation) {
  const actor = state.actors.get(actorId);
  const movement = state.movements.get(movementId);
  if (!actor || !movement) return false;
  const allowedRoles = CUSTODY_RULES[movement.state]?.[operation];
  return Array.isArray(allowedRoles) && allowedRoles.includes(actor.role);
}

export function findSublot(state, sublotId) {
  const lotId = state.sublotIndex.get(sublotId);
  if (!lotId) return null;
  const lot = state.lots.get(lotId);
  return lot?.sublots.get(sublotId) ?? null;
}

export function lotBalances(state, lotId) {
  const lot = state.lots.get(lotId);
  if (!lot) return null;
  let total = 0;
  let heldByOwner = 0;
  let inTransit = 0;
  let receivedElsewhere = 0;
  for (const sub of lot.sublots.values()) {
    total += sub.quantity;
    if (sub.status === "received") receivedElsewhere += sub.quantity;
    else if (state.movementBySublot.has(sub.sublotId)) inTransit += sub.quantity;
    else if (sub.custodianShiftId === lot.ownerShiftId) heldByOwner += sub.quantity;
  }
  return { total, heldByOwner, inTransit, receivedElsewhere, unit: lot.unit };
}

export function applyEvent(state, event) {
  const p = event.payload;
  switch (event.type) {
    case EVT.ACTOR_REGISTERED: {
      state.actors.set(p.actorId, { ...p });
      break;
    }
    case EVT.DEVICE_REGISTERED: {
      state.devices.set(p.deviceId, { ...p });
      break;
    }
    case EVT.RESOURCE_REGISTERED: {
      state.resources.set(p.resourceId, {
        connected: true,
        confirmedEmpty: false,
        confirmedEmptyAt: null,
        ...p,
      });
      break;
    }
    case EVT.RECIPE_REGISTERED: {
      state.recipes.set(p.recipeId, { status: "active", ...p });
      break;
    }
    case EVT.WINDOW_REGISTERED: {
      state.windows.set(p.windowId, { booking: null, ...p });
      break;
    }
    case EVT.LOT_RECEIVED:
    case EVT.LOT_REGISTERED: {
      const sublotId = p.initialSublotId ?? `${p.lotId}-S1`;
      state.lots.set(p.lotId, {
        lotId: p.lotId,
        materialType: p.materialType,
        unit: p.unit,
        ownerShiftId: p.ownerShiftId,
        sourceResourceId: p.resourceId,
        connected: p.connected ?? true,
        status: "active",
        genealogy: { parents: p.parentLotIds ?? [], children: [], productIds: [] },
        sublots: new Map([
          [
            sublotId,
            {
              sublotId,
              lotId: p.lotId,
              quantity: p.quantity,
              status: "on-hand",
              custodianShiftId: p.ownerShiftId,
              locationResourceId: p.resourceId,
              movementId: null,
              parentSublotId: null,
              basisIds: [],
              isolated: false,
              isolatedAt: null,
            },
          ],
        ]),
      });
      state.sublotIndex.set(sublotId, p.lotId);
      break;
    }
    case EVT.LOT_DETACHED: {
      const lot = state.lots.get(p.lotId);
      if (lot) lot.connected = false;
      break;
    }
    case EVT.LOT_RECONNECTED: {
      const lot = state.lots.get(p.lotId);
      if (lot) lot.connected = true;
      break;
    }
    case EVT.SUBLOT_SPLIT: {
      const lot = state.lots.get(p.lotId);
      const parent = lot.sublots.get(p.fromSublotId);
      parent.quantity -= p.quantity;
      lot.sublots.set(p.newSublotId, {
        sublotId: p.newSublotId,
        lotId: p.lotId,
        quantity: p.quantity,
        status: "on-hand",
        custodianShiftId: p.custodianShiftId ?? parent.custodianShiftId,
        locationResourceId: parent.locationResourceId,
        movementId: null,
        parentSublotId: p.fromSublotId,
        basisIds: [],
        isolated: p.isolated ?? false,
        isolatedAt: p.isolated ? event.at : null,
      });
      state.sublotIndex.set(p.newSublotId, p.lotId);
      lot.genealogy.children.push(p.newSublotId);
      break;
    }
    case EVT.CONSENT_GRANTED: {
      state.consents.add(`${p.shiftId}:${p.lotId}`);
      break;
    }
    case EVT.SAMPLE_RECORDED:
    case EVT.WEIGHING_RECORDED:
    case EVT.BASIS_COVERAGE_RECORDED: {
      state.basisRecords.set(p.basisId, { basisId: p.basisId, at: event.at, ...p });
      if (p.sublotId) {
        const sub = findSublot(state, p.sublotId);
        if (sub && !sub.basisIds.includes(p.basisId)) sub.basisIds.push(p.basisId);
      }
      break;
    }
    case EVT.PRODUCT_REGISTERED: {
      const lot = state.lots.get(p.lotId);
      state.products.set(p.productId, {
        productId: p.productId,
        lotId: p.lotId,
        sourceSublotIds: p.sourceSublotIds ?? [],
        quantity: p.quantity,
        unit: p.unit,
        shiftId: p.shiftId,
        basisSnapshot: structuredClone(p.basisSnapshot ?? []),
        handedOverAt: null,
        handedToShiftId: null,
        revisionNotes: [],
        status: "registered",
      });
      lot.genealogy.productIds.push(p.productId);
      break;
    }
    case EVT.PRODUCT_HANDED_OVER: {
      const product = state.products.get(p.productId);
      product.status = "handed-over";
      product.handedOverAt = event.at;
      product.handedToShiftId = p.toShiftId;
      state.handoverLedger.push({
        at: event.at,
        kind: "product-handover",
        productId: p.productId,
        lotId: product.lotId,
        quantity: p.quantity ?? product.quantity,
        fromShiftId: product.shiftId,
        toShiftId: p.toShiftId,
        actorId: event.actorId,
        evidence: p.evidence ?? [],
      });
      break;
    }
    case EVT.PRODUCT_REVISION_NOTED: {
      const product = state.products.get(p.productId);
      product.revisionNotes.push({
        at: event.at,
        basisId: p.basisId,
        retainedOriginalBasis: p.retainedOriginalBasis,
        scope: p.scope,
        detail: p.detail,
      });
      break;
    }
    case EVT.BUFFER_REQUESTED: {
      state.requests.set(p.requestId, {
        requestId: p.requestId,
        shiftId: p.shiftId,
        resourceId: p.resourceId,
        windowId: p.windowId ?? null,
        quantity: p.quantity,
        unit: p.unit,
        purpose: p.purpose,
        at: event.at,
        status: "pending",
      });
      state.dispatchLedger.push({ at: event.at, kind: "request", requestId: p.requestId, status: "pending" });
      break;
    }
    case EVT.REQUEST_GRANTED: {
      const request = state.requests.get(p.requestId);
      request.status = "granted";
      request.windowId = p.windowId ?? request.windowId;
      state.dispatchLedger.push({ at: event.at, kind: "request-grant", requestId: p.requestId, windowId: request.windowId });
      break;
    }
    case EVT.REQUEST_REJECTED: {
      const request = state.requests.get(p.requestId);
      request.status = "rejected";
      request.reason = p.reason;
      state.dispatchLedger.push({ at: event.at, kind: "request-reject", requestId: p.requestId, reason: p.reason });
      break;
    }
    case EVT.WINDOW_BOOKED: {
      const windowSlot = state.windows.get(p.windowId);
      windowSlot.booking = { requestId: p.requestId, shiftId: p.shiftId, at: event.at };
      state.dispatchLedger.push({
        at: event.at,
        kind: "window-booking",
        windowId: p.windowId,
        requestId: p.requestId,
        shiftId: p.shiftId,
      });
      break;
    }
    case EVT.WINDOW_BOOKING_CANCELLED: {
      const windowSlot = state.windows.get(p.windowId);
      windowSlot.booking = null;
      state.dispatchLedger.push({ at: event.at, kind: "window-booking-cancel", windowId: p.windowId, requestId: p.requestId });
      break;
    }
    case EVT.REDISPATCH_PROPOSED: {
      state.proposals.set(p.proposalId, {
        proposalId: p.proposalId,
        requestId: p.requestId,
        shiftId: p.shiftId,
        kind: p.kind,
        lotId: p.lotId ?? null,
        sublotId: p.sublotId ?? null,
        quantity: p.quantity,
        windowId: p.windowId ?? null,
        resourceId: p.resourceId ?? null,
        status: "proposed",
        at: event.at,
        fulfilledMovementId: null,
      });
      state.dispatchLedger.push({ at: event.at, kind: "redispatch-proposal", proposalId: p.proposalId, status: "proposed" });
      break;
    }
    case EVT.REDISPATCH_FULFILLED: {
      const proposal = state.proposals.get(p.proposalId);
      proposal.status = "fulfilled";
      proposal.fulfilledMovementId = p.movementId;
      state.dispatchLedger.push({ at: event.at, kind: "redispatch-fulfilled", proposalId: p.proposalId, movementId: p.movementId });
      break;
    }
    case EVT.MOVEMENT_OPENED: {
      state.movements.set(p.movementId, {
        movementId: p.movementId,
        sublotId: p.sublotId,
        lotId: p.lotId,
        quantity: p.quantity,
        unit: p.unit,
        fromResourceId: p.fromResourceId,
        toResourceId: p.toResourceId,
        windowId: p.windowId ?? null,
        proposalId: p.proposalId ?? null,
        state: "opened",
        custodianShiftId: p.custodianShiftId,
        bookOnly: p.bookOnly ?? false,
        evidence: [],
        openedAt: event.at,
        dispatchedAt: null,
        arrivedAt: null,
        receivedAt: null,
      });
      const sub = findSublot(state, p.sublotId);
      if (sub) sub.movementId = p.movementId;
      state.movementBySublot.set(p.sublotId, p.movementId);
      break;
    }
    case EVT.MOVEMENT_DISPATCHED: {
      const movement = state.movements.get(p.movementId);
      movement.state = "dispatched";
      movement.dispatchedAt = event.at;
      movement.evidence.push(...(p.evidence ?? []));
      break;
    }
    case EVT.MOVEMENT_ARRIVED: {
      const movement = state.movements.get(p.movementId);
      movement.state = "arrived";
      movement.arrivedAt = event.at;
      movement.evidence.push(...(p.evidence ?? []));
      break;
    }
    case EVT.MOVEMENT_RECEIVED: {
      const movement = state.movements.get(p.movementId);
      movement.state = "received";
      movement.receivedAt = event.at;
      movement.evidence.push(...(p.evidence ?? []));
      const sub = findSublot(state, movement.sublotId);
      if (sub) {
        sub.status = "received";
        sub.custodianShiftId = p.receiverShiftId;
        sub.locationResourceId = movement.toResourceId;
        sub.movementId = null;
      }
      state.movementBySublot.delete(movement.sublotId);
      state.handoverLedger.push({
        at: event.at,
        kind: "material-receipt",
        movementId: movement.movementId,
        sublotId: movement.sublotId,
        lotId: movement.lotId,
        quantity: movement.quantity,
        fromResourceId: movement.fromResourceId,
        toResourceId: movement.toResourceId,
        shiftId: p.receiverShiftId,
        actorId: event.actorId,
        evidence: movement.evidence,
      });
      break;
    }
    case EVT.MOVEMENT_FAILED: {
      const movement = state.movements.get(p.movementId);
      movement.state = "failed";
      movement.evidence.push(...(p.evidence ?? []));
      const sub = findSublot(state, movement.sublotId);
      if (sub) sub.movementId = null;
      state.movementBySublot.delete(movement.sublotId);
      break;
    }
    case EVT.MOVEMENT_CANCELLED: {
      const movement = state.movements.get(p.movementId);
      movement.state = "cancelled";
      movement.evidence.push(...(p.evidence ?? []));
      const sub = findSublot(state, movement.sublotId);
      if (sub) sub.movementId = null;
      state.movementBySublot.delete(movement.sublotId);
      break;
    }
    case EVT.PHYSICAL_EMPTY_CONFIRMED: {
      const resource = state.resources.get(p.resourceId);
      resource.confirmedEmpty = true;
      resource.confirmedEmptyAt = event.at;
      break;
    }
    case EVT.BOOK_MOVEMENT_RECORDED: {
      state.bookMoves.push({ at: event.at, ...p });
      break;
    }
    default:
      throw new Error(`投影未处理事件：${event.type}`);
  }
  state.seq = event.seq;
  return state;
}

// 从事件存储重建状态（测试与服务启动时使用）。
export function replay(events) {
  const state = cloneInitial();
  for (const event of events) applyEvent(state, event);
  return state;
}
