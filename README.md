# 旧矿地分区管护的履约担保与移交

本地资料使用合成业务编号和样例值。对接方服务以 HTTP 重放收件、查询和回执，可用于离线联调。

## 本地运行

使用 Node.js 22.23.4，依赖均为标准库。

- `npm test` 运行全部测试（对接方协议 + 项目办领域与 HTTP 测试，共 23 项）。
- `npm start` 启动担保对接方，默认 `http://127.0.0.1:4100`，可用 `PORT` 更改。
- `npm run serve` 启动项目办服务，默认 `http://127.0.0.1:4200`。

项目办环境变量：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `4200` | HTTP 端口 |
| `EVENT_FILE` | `data/events.jsonl` | 事件 JSONL 落盘路径；置空字符串为纯内存 |
| `PARTNER_URL` | 不配置 | 担保机构对接方地址；不配置时释放只登记不发函 |

联调时可两个进程一起起：

```bash
npm start                      # 对接方 :4100
PARTNER_URL=http://127.0.0.1:4100 npm run serve
```

## 业务资料

- `fixtures/land-map.json` 保存经营地块和共用设施关系（含各用途要求管护时段）。
- `fixtures/signoffs.json` 保存检测与运营接受文件（IN* 为证书、OP* 为书面接受）。
- `fixtures/guarantee.json` 保存项目担保责任与分项金额（金额单位：分）。
- `fixtures/partner-http.json` 定义对接路径与回执重放。

## 架构：事件溯源 + 投影

所有纸面手续都作为**只追加事件**写入 `EventStore`（默认 JSONL 落盘），不提供任何修改、删除入口；
当前状态全部由事件重放投影得到，重启后从同一文件恢复。这样“纸上签过的手续”与“后来仍由谁管护”
天然在一处可查，并可按任意历史日期（`asOf`）回溯。

```
src/
  time.js          日期/时段运算：并集合并、缺口相减（重叠不重复计时）
  store.js         只追加事件存储（内存 / JSONL）
  errors.js        领域错误与 HTTP 状态码
  certificates.js  检测证书投影：撤项（supersedes）只收窄、不扩栏
  acceptances.js   运营方书面接受投影 + 管护覆盖/缺口计算
  declarations.js  分批申报、逐栏核验、可签/待核/不合格拆分
  guarantees.js    担保分项状态、释放资格、降级冻结、补担保、凭单、确认单
  partner-client.js 担保机构对接（受理 unknown，轮询 applied/stopped）
  seed.js          fixtures → 事件（按编号幂等）
  office.js        应用服务门面：命令与查询的唯一入口
  server.js        HTTP 路由
  main.mjs         启动入口
```

### 关键不变量（均有测试锁定）

1. **分批申报、逐栏核验**：同一份证书可覆盖多个申报行；每行单独核验日期、边界、用途，
   一行不合格不影响其他行（`test/declarations.test.mjs`）。
2. **撤项不改写接受范围**：复查以新证书 `supersedes` 旧证书，只能维持或撤下用途栏、不能扩边界；
   运营方已书面接受的地块/时段原样保留，确认单里“当下允许范围”与“当时书面义务”分开列示。
3. **一处用途不合格的处置**：撤项前已书面接管的地块按“既有权利继续”（`rights-continue`）；
   新增依赖不合格用途的土地进入 `activation-blocked`，不能激活。
4. **管护覆盖按并集**：两家分担同一用途、时段重叠时，重叠部分只计一次；要求时段减去并集后的
   缺口时段即为**旧单位仍需管护**的部分，落在旧单位业务凭单上——运营方签文本身不解除旧单位维护。
5. **担保三份口径分列**：每个分项分别给出已生效 `appliedFen`、受理未决 `unknownFen`、
   责任余额 `remainingFen`。
6. **释放资格**：地块义务须“验收评审可签且无待核 + 书面接管 + 现行证书合格 + 无未决申请”；
   共用设施义务须依赖地块所涉用途的管护时段全部被有效承接，且只能整项释放。
7. **受理不等于生效**：对接方 POST 只回 `unknown`，须凭编号轮询；只有 `applied`/`stopped` 是明确结果。
   `unknown` 期间不得就同一余额重复发函；`stopped` 确认撤止后方可重新申请。
8. **发函后降级**：已 `applied` 的部分保留凭证并进入 `top-up-required`（项目办可见需补担保的
   地块/用途及撤项生效日）；未生效且无法确认撤止的业务保持未决，不能立即当成可重新释放。

## HTTP 接口

命令（POST，JSON）：

| 路径 | 作用 |
| --- | --- |
| `/inspections` | 登记检测/设施证明（含 `supersedes` 撤项） |
| `/acceptances/parcels` | 运营方书面接管地块（地块+用途+接管日期） |
| `/acceptances/maintenance` | 运营方书面承接设施管护（用途+每日时段，可带 `acceptOn`/`receivedOn`） |
| `/declarations` | 分批申报验收，返回逐栏核验结果 |
| `/declarations/{id}/reviews` | 项目办评审，拆 `signable`/`pending`/`rejected` |
| `/declarations/{id}/pending/resolve` | 处理待核缺项（`completed`/`rejected`） |
| `/guarantees/releases` | 向担保机构发函申请释放 |
| `/guarantees/releases/{id}/sync` | 单独核对担保机构生效情况 |

查询（GET，均支持 `?asOf=YYYY-MM-DD` 历史回溯）：

| 路径 | 作用 |
| --- | --- |
| `/guarantees/status` | 各担保分项的管护义务、已接走份额、责任余额与状态 |
| `/vouchers/maintenance` | 旧单位业务凭单：各设施各用途的覆盖并集、承担人与缺口时段 |
| `/confirmation-sheet` | 对外运营确认单：当下允许范围 + 接管方当时书面义务 |
| `/top-ups` | 需补充担保才能恢复的地块/用途，与被阻断的新增激活 |
| `/declarations/{id}` | 申报内容与历次评审 |
| `/parcels/{id}/dossier` | 地块档案：证书、接管、申报、撤项、担保分项一处汇集 |
| `/events` | 只追加审计日志 |

## 状态口径

地块义务（按用途分列）：`eligible` / `not-eligible` / `release-pending-confirmation` /
`released` / `rights-continue` / `activation-blocked` / `top-up-required`。
共用设施义务：`eligible` / `not-eligible` / `release-pending-confirmation` /
`released` / `activation-blocked` / `top-up-required`。

## 样例剧情（与 fixtures 对应）

- IN4（12-12）认定 D3 的 cultivation、storage 均合格；IN5（12-19）撤下 cultivation，只留 storage。
- OP6/OP7 与 OP10/OP11 分别由 OP1、OP2 承接 D3 两用途管护，存在分担与重叠；
  12-18 起 storage 并集恰好覆盖 09:00–21:00，cultivation 始终留有 07:00–08:00、19:00–20:00 缺口。
- GR4 对 L1 的释放经历 `unknown → applied`（12-18 生效）；IN5 降级后 L1 已生效部分转
  `top-up-required`，共用义务 L3 进入新增阻断，项目办可在 `/top-ups` 看到补担保清单。
