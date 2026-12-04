# 本地排产与物料移交服务

仅本地运行的合成服务：全部输入来自合成工位消息，全部输出是内存事件与台账，**不连接也不操作任何真实生产设备**。

## 1. 领域规则

### 1.1 批次与子批（实际去向）

- 原料批收货即登记 `lot-received`，每个批次初始带一个子批；切分产生新子批并保留 `parentSublotId`，子批数量之和守恒。
- 切分**原班物料**必须先取得该班 `consent-granted`；隔离替代物（`isolated: true`）独立成批，不需要原班同意。
- `traceLot(lotId)` 返回子批现状、在途单、谱系（父批/子批/成品）和实际交接条目，原料与产物都能追到实际去向。

### 1.2 两本账：实际交接 vs 拟改派

| 台账 | 触发事件 | 含义 |
| --- | --- | --- |
| `actualHandover` | `movement-received`、`product-handed-over` | 现场/工位/验收端实际发生的交接事实 |
| `dispatch` | `buffer-requested`、`window-booked`、`redispatch-proposed` 等 | 申请、预约、拟改派，只是账面安排 |

拟改派在实际收货前永远是 `proposed`；收货事件 `movement-received` 关联到提案后才转为 `fulfilled`。

### 1.3 缓冲区/输送争用

- 输送时窗同一时刻只接受一个预约（`maxOneTransfer` 语义）。
- `requestBuffer` 命中空闲时窗：预约 + `granted`；命中已占用时窗：原预约不被抢占，本笔 `rejected` 并产生一条 `window-redispatch` 提案，由查询给出可兑现的空闲时窗。
- 预约可由申请方 `cancelBooking` 释放，释放后下一笔申请才能占用。

### 1.4 原仓断连

- 断连期间开立的在途单标记 `bookOnly: true`，同时追加 `book-movement-recorded`。
- `bookOnly` 在途单禁止 `arrive` / `receive`：账面移动不能声明实物到达，更不能据此判定原仓净空。
- 净空只能由仓储现场 `confirmPhysicalEmpty` 证实（重连点检之后）。

### 1.5 迟到抽样与成品依据

- 抽样/称重是独立依据记录（`sample-recorded` / `weighing-recorded`）；抽样只覆盖部分数量时另登记覆盖边界 `basis-coverage-recorded`。
- 成品登记时固化依据快照 `basisSnapshot`。之后的迟到抽样**不替换、不撤回**快照，只对同批已交出成品追加 `product-revision-noted` 注记，原依据继续有效。

### 1.6 后班下一笔受理

`acceptNextIntake` 同时核对两件事，缺一拒绝：

1. 子批 `status === "received"` 且 custody 在申请岗（实际接收）；
2. 配方 `active` 且当前时钟落在 `[validFrom, validUntil]`（当前有效配方）。

### 1.7 在途 custody chain

在途单状态机与可操作角色：

| 状态 | 可操作（角色） |
| --- | --- |
| `opened` | dispatch / cancel（warehouse_operator） |
| `dispatched` | arrive / fail / cancel（warehouse_operator、process_operator 可 arrive） |
| `arrived` | receive（process_operator）、fail（warehouse_operator） |
| `received` / `failed` / `cancelled` | 终态，无操作 |

`queryInTransitOperators(sublotId)` 返回当前状态下每个演员可执行的操作；越权操作抛 `not-authorized`。

## 2. 四类查询

| 查询 | 方法 | 回答的问题 |
| --- | --- | --- |
| 仍归原班的量 | `queryHeldByOwner(shiftId)` | 各批持有/在途/已被他岗接收的数量 |
| 改派可兑现范围 | `queryRedispatchFulfillable()` | 每条提案的可兑现数量、候选时窗、阻塞原因 |
| 下一轮可用用途 | `queryNextRoundUsable({shiftId, at})` | 已实际接收物料在当前有效配方下可用于哪些 purpose |
| 在途操作人 | `queryInTransitOperators(sublotId)` | 谁能对某一份在途物料做什么操作 |

## 3. 模块结构

```
src/service/
  events.mjs            事件目录
  event-store.mjs       仅追加事件存储（eventId 幂等）
  domain.mjs            投影/重放、custody 权限矩阵、批次余额
  handover-service.mjs  命令处理与四类查询（唯一写入口）
  bus.mjs               合成工位消息总线（messageId/envelopeId 幂等）
  gateway.mjs           工位消息 operation -> 服务命令映射
  scenario-replay.mjs   handover-scenario.json 两分支回放与断言
src/demo.mjs            端到端合成演练
src/replay-handover.mjs 两分支回放 CLI
```

- ESM、Node.js >= 20、无第三方运行依赖。
- 所有状态变化都是事件；用同一事件存储重建服务，状态与查询结果一致（见测试）。
- 总线处理器不向调用方抛业务异常，返回 `{ok:false, code, reason}`，保证演练消息不会中断回放。

## 4. 运行

```bash
npm test                 # 契约校验 + 服务单元/集成测试（15 项）
npm run check            # 仅校验 fixtures/scenario.json 消息契约
npm run replay           # 回放 handover-scenario.json 两个分支并核对断言
npm run demo             # 端到端合成演练，打印两本账与四类查询结果
```
