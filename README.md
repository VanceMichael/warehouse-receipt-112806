# 同批陈皮的仓单分割、提货与追溯

本地资料使用合成业务编号和样例值。仓库、仓单市场、质权方、买卖双方和承运方通过一个
Node.js HTTP 服务办理部分转让、质押、提货和交割。所有业务规则落在同一个领域层
（`src/service.mjs` + `src/market.mjs`），HTTP 只是薄封装，因此直接调用领域层也无法绕过
“以实际袋为准”的约束。

依赖均为标准库，使用 Node.js 22.23.4。

## 本地运行

```bash
npm start            # 仓单服务，默认 http://127.0.0.1:4200
npm start:partner    # 本地对接方重放服务，默认 http://127.0.0.1:4100
npm run demo         # 对运行中的服务走一遍拆袋 → 转让 → 短装 → 交割 → 扫码
npm test             # 全部协议与业务测试
```

`sim/partner.mjs` 读取 `fixtures/partner-http.json`，按路径顺序重放样例回报。
`PARTNER_URL` 指向对接方，`PORT` 改变仓单服务端口。

`WR_TOKENS_JSON` 可覆盖本地开发令牌（形如
`{"<token>":{"id":"W1","role":"warehouse"}}`）。未设置时使用下列固定令牌，仅用于离线联调：

| 角色 | 令牌 | 主体 |
| --- | --- | --- |
| 仓库 | `local-warehouse` | `W1` |
| 市场 | `local-market` | `M6` |
| 买家 | `local-buyer` | `H5` |
| 卖家 | `local-seller` | `H1` |
| 质权方 | `local-pledgee` | `L2` |
| 承运人 | `local-carrier` | `C1` |
| 管理员 | `local-admin` | `ADMIN` |

写接口使用 `Authorization: Bearer <token>`。读接口（袋、扫描、事件等）允许匿名。

## 业务规则如何落地

- **实物袋是唯一单位。** 仓单余量本身不能提货；转让、质押、提货、装车都必须列出具体的
  整袋。接受转让时校验“整袋合计克重 == 约定克重”，账面余量凑数会得到
  `WEIGHT_NOT_WHOLE_BAGS`（`src/market.mjs` 的 `acceptTransfer`）。
- **部分出售 + 部分质押。** 拆袋后不同子袋可以分别进入转让或质押；处于质押、转让或提货中
  的袋不能同时改变权属或再次提货（`BAG_PLEDGED` / `BAG_ALLOCATED`）。
- **拆袋只能由仓库执行。** `POST /bags/:bag/split` 要求 `子袋克重 + 已登记损耗 == 母袋克重`，
  否则 `SPLIT_NOT_BALANCED`；未登记的差额不能挂牌。子袋沿用母袋的检验证据，母袋原码变为
  `superseded`。
- **解押只解除限制。** 解押返回 `warehouseRecords`，重量重分、拆袋和重贴码仍以仓库记录为准。
- **复检按证据范围停袋。** `POST /tests/:test/withdraw` 按 revision 和 scope 停用该证据覆盖的
  袋及其拆分后代；同证据之外的独立袋不受影响，仍可出库。revision 必须前进。
- **装车可以少于提单。** `POST /pickups/:pickup/loads` 接受部分清单，缺袋保持 `pending`；
  `POST /loads/:load/accept` 返回 `complete: false` 与 `missingG`，缺袋不算完成交割。
- **装车后复检。** 已交给承运人的袋保留扫描记录，同时挂上 `hold` 并生成通知给实际收货方
  （`receiver`）和买家；对应装车单在仓库复核前不能释放金额（`DELIVERY_UNDER_REVIEW`）。
- **仓库复核。** `POST /bags/:bag/review` 只允许仓库调用，可选 `restore`、`quarantine`、
  `regrade`（改挂新检验证据时校验覆盖范围与称重）。复核不会改写原扫描历史。
- **结算。** 市场必须在仓库确认实物交割后调用 `POST /settlements`，金额只覆盖该装车清单上的
  袋，按每袋实际克数计、合计向分向下取整；已结算装车单不能重复结算。
- **未交付部分。** 买家可确认换袋（`/transfers/:id/replace`，换出换入重量必须一致）或取消
  （`/transfers/:id/cancel`）；已装车/已交割袋不可动，已释放金额固定。被复检停用的未交付袋
  可以换出或取消，但取消不等于解停，仓库复核前仍不能再次入市。
- **扫描。** `GET /scan/:code` 返回实际袋、来源与检验证据、能否交接、后继袋码和需要向仓库
  确认的事项。失效原码只指向后继袋或复核，不能成为第二份可提凭证。
- **审计。** 每次状态变化追加一条事件，`GET /events?since=<seq>` 读取。

## 接口一览

| 方法与路径 | 角色 | 用途 |
| --- | --- | --- |
| `GET /health` | 匿名 | 存活检查 |
| `GET /bags`、`GET /bags/:bag` | 匿名 | 袋台账 |
| `POST /bags` | 仓库 | 入库登记（校验称重凭证） |
| `POST /bags/:bag/split` | 仓库 | 拆袋，必须登记损耗 |
| `POST /bags/:bag/retag` | 仓库 | 重贴袋码 |
| `POST /bags/:bag/review` | 仓库 | 复核停用/隔离/改等级 |
| `GET /bags/:bag/warehouse-record` | 匿名 | 仓库权威记录 |
| `GET /tests/:test` | 匿名 | 检验证据 |
| `POST /tests/:test/withdraw` | 仓库 | 复检否定等级 |
| `POST /pledges`、`GET /pledges/:pledge` | 质权方 / 匿名 | 质押与查询 |
| `POST /pledges/:pledge/release` | 质权方 | 解押 |
| `GET/POST /listings` | 匿名 / 市场 | 挂牌 |
| `POST /transfers` | 市场 | 起草转让（draft） |
| `POST /transfers/:id/consent` | 卖家、买家 | 就明确克重与等级表示同意 |
| `POST /transfers/:id/accept` | 市场 | 市场接受，锁定整袋 |
| `POST /transfers/:id/pickups` | 买家 | 发起提货 |
| `POST /transfers/:id/replace` | 买家 | 经买家本人确认换袋 |
| `POST /transfers/:id/cancel` | 买家 | 经买家本人确认取消未交付部分 |
| `POST /pickups/:pickup/loads` | 仓库 | 装车（可少于提单） |
| `POST /loads/:load/accept` | 仓库 | 确认实物交割 |
| `POST /settlements` | 市场 | 交割后释放金额 |
| `GET /scan/:code` | 匿名 | 现场扫码追溯 |
| `GET /notices`、`POST /notices/:id/acknowledge` | 匿名 / 仓库 | 复检通知与确认 |
| `GET /events?since=` | 匿名 | 审计事件 |
| `POST /reconcile/:consignment` | 仓库 | 拉取并核对仓库回报 |

## 目录

- `fixtures/` — 合成入库、检验、挂牌与对接方样例（`origin.json`、`warehouse.json`、
  `pledges.json`、`pickups.json`、`partner-http.json`）。
- `src/` — 领域服务、HTTP 接口与对接方客户端。
- `sim/` — 本地对接方重放服务。
- `test/` — 领域规则、履约、复核、HTTP 与对接全链路测试。
