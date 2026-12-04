import { randomUUID } from "node:crypto";
import { EVT } from "./events.mjs";

// 仅追加（append-only）的内存事件存储。
// seq 是本存储内的全局顺序号，投影按 seq 重放；eventId 用于幂等核对。
export class EventStore {
  #events = [];
  #eventIds = new Set();

  append({ type, at, actorId, payload = {}, eventId, dedupeKey }) {
    if (!Object.values(EVT).includes(type)) throw new Error(`未知事件类型：${type}`);
    if (typeof at !== "number" || !Number.isFinite(at)) throw new Error("事件时钟 at 必须是有限数");
    const finalEventId = eventId ?? `evt-${randomUUID()}`;
    if (this.#eventIds.has(finalEventId)) {
      // 同一 eventId 重复追加：直接返回旧事件，不产生第二条事实。
      return this.#events.find((item) => item.eventId === finalEventId);
    }
    const event = {
      eventId: finalEventId,
      seq: this.#events.length + 1,
      type,
      at,
      actorId: actorId ?? null,
      payload: structuredClone(payload),
      dedupeKey: dedupeKey ?? null,
    };
    this.#events.push(event);
    this.#eventIds.add(finalEventId);
    return structuredClone(event);
  }

  all() {
    return this.#events.map((item) => structuredClone(item));
  }

  count() {
    return this.#events.length;
  }

  reset() {
    this.#events = [];
    this.#eventIds = new Set();
  }
}
