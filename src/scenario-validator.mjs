import fs from "node:fs";

export function loadScenario(path) {
  return JSON.parse(fs.readFileSync(path, "utf8"));
}

export function checkScenario(value) {
  const errors = [];
  for (const field of ["scenarioId", "recordedAt", "actors", "devices", "contracts", "messages"]) {
    if (!(field in value)) errors.push(`缺少字段：${field}`);
  }
  if (errors.length) return errors;
  for (const field of ["actors", "devices", "contracts", "messages"]) {
    if (!Array.isArray(value[field])) errors.push(`${field} 必须是数组`);
  }
  if (errors.length) return errors;
  const actorIds = new Set(value.actors.map((item) => item.actorId));
  const deviceIds = new Set();
  for (const device of value.devices) {
    if (!device.deviceId || !device.kind || !device.epoch) errors.push("设备记录字段不完整");
    if (deviceIds.has(device.deviceId)) errors.push(`设备标识重复：${device.deviceId}`);
    deviceIds.add(device.deviceId);
  }
  for (const contract of value.contracts) {
    if (!contract.contractId || !contract.kind || !contract.version || !Date.parse(contract.issuedAt)) {
      errors.push("契约记录字段不完整");
    }
  }
  const envelopeIds = new Set();
  for (const message of value.messages) {
    if (!message.envelopeId || !message.messageId || !message.deviceId || !message.operation) errors.push("消息标识字段不完整");
    if (envelopeIds.has(message.envelopeId)) errors.push(`接收封装重复：${message.envelopeId}`);
    envelopeIds.add(message.envelopeId);
    if (!deviceIds.has(message.deviceId)) errors.push(`消息引用未知设备：${message.deviceId}`);
    if (!actorIds.has(message.reportedBy)) errors.push(`消息引用未知报告方：${message.reportedBy}`);
    if (!Date.parse(message.observedAt) || !Date.parse(message.receivedAt)) errors.push(`消息时间无效：${message.envelopeId}`);
    if (typeof message.payload !== "object" || message.payload === null || Array.isArray(message.payload)) errors.push(`payload 必须是对象：${message.envelopeId}`);
  }
  return errors;
}
