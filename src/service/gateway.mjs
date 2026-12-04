// 合成工位消息 -> 领域命令网关。
// 所有操作都是本地内存办理；网关不含任何真实设备 I/O。
// 消息字段沿用 message-contract.md：messageId/envelopeId/observedAt/receivedAt/payload。

export function registerGateway(bus, service) {
  const run = (fn) => async (message) => {
    try {
      const result = fn(message.payload ?? {}, message);
      return { ok: true, ...result };
    } catch (error) {
      return { ok: false, code: error.code ?? "error", reason: error.message };
    }
  };

  bus.registerOperations({
    // 基础资料
    register_actor: run((p) => {
      service.registerActor(p);
      return {};
    }),
    register_device: run((p) => {
      service.registerDevice(p);
      return {};
    }),
    register_resource: run((p) => {
      service.registerResource(p);
      return {};
    }),
    register_recipe: run((p) => {
      service.registerRecipe(p);
      return {};
    }),
    register_window: run((p) => {
      service.registerWindow(p);
      return {};
    }),

    // 批次
    material_received: run((p) => ({ event: service.receiveLot(p) })),
    lot_registered: run((p) => ({ event: service.receiveLot(p) })),
    silo_detached: run((p) => ({ event: service.detachSilo(p) })),
    silo_reconnected: run((p) => ({ event: service.reconnectSilo(p) })),
    sublot_split: run((p) => ({ event: service.splitSublot(p) })),
    consent_granted: run((p) => ({ event: service.grantConsent(p) })),

    // 依据
    weighing_submitted: run((p) => ({ event: service.recordWeighing(p) })),
    sample_revised: run((p) => ({ event: service.recordSample(p) })),

    // 成品
    product_registered: run((p) => ({ event: service.registerProduct(p) })),
    product_handed_over: run((p) => ({ event: service.handoverProduct(p) })),

    // 争用与改派
    buffer_requested: run((p) => service.requestBuffer(p)),
    booking_cancelled: run((p) => ({ event: service.cancelBooking(p) })),
    redispatch_proposed: run((p) => ({ event: service.proposeSubstituteRedispatch(p) })),
    next_intake_asked: run((p) => ({ decision: service.acceptNextIntake(p) })),

    // 在途
    movement_opened: run((p) => ({ event: service.openMovement(p) })),
    transfer_dispatched: run((p) => ({ event: service.dispatchMovement(p) })),
    transfer_arrived: run((p) => ({ event: service.markArrived(p) })),
    transfer_received: run((p) => ({ event: service.receiveMovement(p) })),
    transfer_failed: run((p) => ({ event: service.failMovement(p) })),
    transfer_cancelled: run((p) => ({ event: service.cancelMovement(p) })),
    physical_empty_confirmed: run((p) => ({ event: service.confirmPhysicalEmpty(p) })),
  });
}

// 构造一条合成消息封装。
export function envelope(messageId, operation, payload, { observedAt, receivedAt, deviceId, deviceEpoch, reportedBy, envelopeId } = {}) {
  return {
    envelopeId: envelopeId ?? `env-${messageId}`,
    messageId,
    operation,
    deviceId: deviceId ?? "synthetic-device",
    deviceEpoch: deviceEpoch ?? "epoch-1",
    reportedBy: reportedBy ?? "synthetic-actor",
    observedAt,
    receivedAt: receivedAt ?? observedAt,
    payload,
  };
}
