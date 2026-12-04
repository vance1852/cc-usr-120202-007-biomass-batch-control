// 事件目录：所有状态变化只能通过追加事件完成，不做就地改写。
// 事件分两类事实：
//  - 实际交接事实（actual*）：必须有现场/工位合成消息或验收确认支撑；
//  - 拟办与改派事实（request/proposal/booking/intent*）：只是账面安排，不代表物料已移动。

export const EVT = Object.freeze({
  ACTOR_REGISTERED: "actor-registered",
  DEVICE_REGISTERED: "device-registered",
  RESOURCE_REGISTERED: "resource-registered",
  RECIPE_REGISTERED: "recipe-registered",
  WINDOW_REGISTERED: "window-registered",
  LOT_RECEIVED: "lot-received",
  LOT_REGISTERED: "lot-registered",
  LOT_DETACHED: "lot-detached",
  LOT_RECONNECTED: "lot-reconnected",
  SUBLOT_SPLIT: "sublot-split",
  CONSENT_GRANTED: "consent-granted",
  SAMPLE_RECORDED: "sample-recorded",
  WEIGHING_RECORDED: "weighing-recorded",
  BASIS_COVERAGE_RECORDED: "basis-coverage-recorded",
  PRODUCT_REGISTERED: "product-registered",
  PRODUCT_HANDED_OVER: "product-handed-over",
  PRODUCT_REVISION_NOTED: "product-revision-noted",
  BUFFER_REQUESTED: "buffer-requested",
  WINDOW_BOOKED: "window-booked",
  WINDOW_BOOKING_CANCELLED: "window-booking-cancelled",
  REDISPATCH_PROPOSED: "redispatch-proposed",
  REDISPATCH_FULFILLED: "redispatch-fulfilled",
  REQUEST_GRANTED: "request-granted",
  REQUEST_REJECTED: "request-rejected",
  MOVEMENT_OPENED: "movement-opened",
  MOVEMENT_DISPATCHED: "movement-dispatched",
  MOVEMENT_ARRIVED: "movement-arrived",
  MOVEMENT_RECEIVED: "movement-received",
  MOVEMENT_FAILED: "movement-failed",
  MOVEMENT_CANCELLED: "movement-cancelled",
  PHYSICAL_EMPTY_CONFIRMED: "physical-empty-confirmed",
  BOOK_MOVEMENT_RECORDED: "book-movement-recorded",
});
