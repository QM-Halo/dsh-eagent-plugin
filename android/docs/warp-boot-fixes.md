# WARP 起通道修复记录（v1.1.2-android.152 / .153）

日期：2026-12-09
涉及文件：`lib/warp-egress.js`（twoPhaseSetup / startWarpExit / allUsable）、`index.js`（warpBudgetMs）

## 一、现象

1. 17:29 / 17:32 两轮：阶段② 连续 4 轮都是「12 条不是 usable」，数字一动不动。
2. 17:48 那轮：阶段② 从 10 条一路收敛到 1 条，阶段③ 跑 3 轮后停在
   `20/20，撞桶 0 · 不可用 1`，不上锁。
3. 面板同时显示「20 条在跑」和「账号池 0 个还能用 / 共 238 个」，看起来自相矛盾。
4. 每轮 40~57 秒，一条起不来的隧道白等 32 秒。

## 二、根因与修复

### 1. 端点回退把所有隧道拽回同一个死端点

`startWarpExit()` 里原先有 `ENDPOINT_FALLBACK_V1`：指定端点起不来、重试 3 次后，
降级为「账号原文件 + `-P 443`」。而**所有账号的原端点都是注册时 CF 写死的
`162.159.198.2`**。17:32:48 那一轮 8 条重抽，日志全是
`Using HTTP/2 endpoint 162.159.198.2:443`，8 条全灭。

修复：删除整段回退。起不来就如实返回 `ready=false`，由调用方换新端点重抽。

### 2. 并发取端点退化（ENDPOINT_STRIDE_V1）

原实现 `endpoints[epCursor++ % endpoints.length]` 在并发调用（`Promise.all` 里 8 条
同时重抽）时退化，整轮拿到的是同一个或高度相关的地址 —— 一旦该地址被墙，整轮全灭。

修复：互质步长 + 提高 IPv6 占比

```js
const nextEndpoint = () => {
  epCursor += 1;
  if (HAS_GLOBAL_V6 && epCursor % 2 === 0) return randomWarpEndpointV6();
  return endpoints[(epCursor * 43) % endpoints.length];  // 43 与 512 互质
};
```

43 与 512 互质，连续取必不重复。IPv6 端点占比 25% → 50%
（实测 v6 端点 3/3 建连成功，v4 只有 13/27）。

### 3. 重抽选号把「本轮已验证能连」的账号排除（REDRAW_POOL_V1）

阶段① 每尝试一次就消耗一个账号（实测 68 次尝试 = 68 个号）。阶段② 的重抽还带
`usedAccounts` 过滤并按 rank 排序，结果只能抽到上一轮就被标成 network 的老号，
阶段① 真正连上的那批反而被排除。

修复：

- 重抽只避开「正被活隧道占用」的账号（`redrawReserved`），rank 5 也允许复用；
- 每条最多 3 次（换账号 + 换端点），拿不到 /64 再换。

### 4. 账号状态被「起隧道失败」污染（ACC_STATE_V2）

这是「20/20 却 0/238」的来源。`startWarpExit()` 失败时执行
`markAccountState(id, { kind: 'network' })`，把**端点/网络问题记成了账号问题**。
一轮 66 次尝试就判死 60 多个号；几轮下来 238 个号里 151 个带 `network` 标记、
0 个 `usable`，于是面板显示 0。

修复：

- 启动失败只写 `lastStartFailAt` 时间戳，不改 `kind`；
- 账号 `kind` 只由探活写：隧道真出字才写 `{ kind: 'usable' }`，
  其它探活结果写 `lastProbe`，不动 `kind`。

### 5. 阶段③ 被预算掐掉（BUDGET_PHASE3_V1）

`warpBudgetMs() = 25000 + (10×2)×9000 + 30000 = 235s`。阶段① 用 30~60s、
阶段② 吃掉约 200s，阶段③ 只剩几秒。日志里
`17:52:02 第 3 轮` → `17:52:07 不上锁`，中间 5 秒，是
`if (Date.now() > deadlineAt) return false` 直接退出 —— **不是修不掉，是没时间修**。

修复：`redrawRoom` 30s → 120s，上限 300s → 420s（每批 10 条时预算 325s）。

### 6. 重抽快速失败（FAST_FAIL）

重抽调用从 `waitMs: 8000` + 默认 3 次重试，改成 `waitMs: 4000, retries: 0`。
一条失败从 32 秒降到 4 秒。`RETRIES_ZERO_FIX` 用 null 判断，避免
`Number(0) || 3` 把「明确要求 0 次」变成 3 次。

## 三、上锁条件

```js
const totalBad = dupA + dupB + cross.length + notUsable;
if (finalPorts.length >= want && totalBad === 0) lockRedraw(...);
```

三个条件缺一不可：

| 条件 | 含义 |
| --- | --- |
| `finalPorts.length >= want` | 20 条都起来 |
| `dup/cross === 0` | 两批 /64 互不重复 |
| `notUsable === 0` | 每条都确认能出字（quota / model / network 都不行） |

quota 是 **/64 额度桶**（不是账号）的属性，必须重抽换桶；
`resetInMs` 就是该桶的恢复时间。锁上一条 quota，等于锁上一颗随时 429 的雷。

未上锁不等于白起：隧道已 `markBatch` 登记，usable 的照常可用，
只是换批/补批不会把这批当成稳定的一代。

## 四、验证清单

日志顺序：

1. `IPv6 可用=... + 50% IPv6` —— 153 生效
2. 阶段① `共尝试 N 条`（N ≈ 60~70），耗时 30~60s
3. 阶段② 轮数逐轮下降：10 → 8 → 5 → … → 0
4. 阶段③ 撞桶 / 不可用 归零，出现 `重抽上锁`
5. 面板 `账号池 X 个还能用` 应为 20 左右，不再是 0

状态文件：

- `.warp/exit-state.json` —— 每个端口的 kind / ms / resetInMs
- `.warp/account-state.json` —— 账号 kind 分布
- `.warp/usque-<port>.log` —— 实际端点、`Connected to MASQUE server`
- `.warp/.tmp-accounts/` —— 端点改写后的临时账号副本（文件名带 `-ep-`）

## 五、版本

| 版本 | 内容 |
| --- | --- |
| 152 | 删除端点回退、互质步长、IPv6 50%、重抽快速失败 |
| 153 | 账号状态口径（探活才写 usable）、预算 235s → 325s |
