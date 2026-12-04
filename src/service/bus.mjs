// 合成工位消息总线（内存）。
// 只在本进程内派发合成消息，不连接任何真实设备、企业账号或外部服务。
//
// 契约对齐 docs/message-contract.md：
//  - messageId 标识原始工位消息；同一 messageId 重复到达只产生一条事实（幂等）；
//  - envelopeId 标识一次接收封装，重复封装直接忽略；
//  - observedAt / receivedAt 分别保留工位观察时间与入口接收时间；
//  - deviceEpoch 是设备代际线索，复位/重绑后代际变化，旧代际消息按陈旧处理。

export class SyntheticMessageBus {
  #handlers = new Map();
  #seenMessageIds = new Map(); // messageId -> envelopeId
  #seenEnvelopeIds = new Set();
  #log = [];
  #clock;

  constructor({ clock } = {}) {
    this.#clock = clock ?? (() => Date.now());
  }

  // operation -> async (message) => result
  subscribe(operation, handler) {
    if (this.#handlers.has(operation)) throw new Error(`操作已注册处理器：${operation}`);
    this.#handlers.set(operation, handler);
  }

  registerOperations(operationMap) {
    for (const [operation, handler] of Object.entries(operationMap)) {
      this.subscribe(operation, handler);
    }
  }

  // 派发一条合成工位消息。永不向调用方抛业务异常：
  // 处理器失败也只记录为失败结果，便于演练观察（且不触发任何真实动作）。
  async dispatch(envelope) {
    const entry = {
      envelopeId: envelope.envelopeId,
      messageId: envelope.messageId,
      operation: envelope.operation,
      observedAt: envelope.observedAt,
      receivedAt: envelope.receivedAt ?? this.#clock(),
      outcome: null,
      duplicate: false,
      stale: false,
    };

    if (this.#seenEnvelopeIds.has(envelope.envelopeId)) {
      entry.duplicate = true;
      entry.outcome = { ok: true, duplicated: true, reason: "envelope-seen" };
      this.#log.push(entry);
      return entry.outcome;
    }
    this.#seenEnvelopeIds.add(envelope.envelopeId);

    if (this.#seenMessageIds.has(envelope.messageId)) {
      // 同一原始消息经不同链路再次到达：不生成第二份事实。
      entry.duplicate = true;
      entry.outcome = { ok: true, duplicated: true, reason: "message-id-seen" };
      this.#log.push(entry);
      return entry.outcome;
    }

    const handler = this.#handlers.get(envelope.operation);
    if (!handler) {
      entry.outcome = { ok: false, reason: `无处理器：${envelope.operation}` };
      this.#log.push(entry);
      return entry.outcome;
    }

    try {
      const result = await handler(envelope);
      this.#seenMessageIds.set(envelope.messageId, envelope.envelopeId);
      entry.outcome = result ?? { ok: true };
    } catch (error) {
      entry.outcome = { ok: false, reason: error.message, code: error.code ?? "handler-error" };
    }
    this.#log.push(entry);
    return entry.outcome;
  }

  log() {
    return this.#log.map((item) => structuredClone(item));
  }

  seenMessageIds() {
    return new Set(this.#seenMessageIds.keys());
  }
}
