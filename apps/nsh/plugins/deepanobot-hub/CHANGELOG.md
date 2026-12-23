# Changelog

## [0.1.7] - 2026-12-23

- 对齐 V3 Stage 1 实体跟随（人/猫/狗）与协议契约 `v1.1.0`（同步 `contracts/` SSOT `SHA256SUMS`）：
  - `contracts.ts` 新增 `HubEntityKind`（`person | cat | dog`）、`parseStrictHubEntityKind`、`isRobotFollowMode`、`isRobotAutonomousDrivingMode`，扩展 `HubPersonSummary` 与 `HubRobotSummary` 跟随遥测字段；
  - `runtime/face-tracking.ts` 增加 `canEmitFaceMicroTurn` 模式硬互斥，在 `FOLLOW / MAP / NAV / ROAM` 自主驱动态即使 `companionPermitted` 滞后也严格禁止发送 `robot.drive` 脉冲；
  - `runtime/index.ts` 按 `welcome.capabilities`（`entity_follow_v1`）协商调用 `robot.entities.list`、`follow_person` 透传 `entity_id/entity_kind` 并映射实时 `active_target_kind / follow_track_state / active_tracking_source`；
  - `runtime/ai-tools.ts` 升级 `deepanobot_follow_person` 支持人/猫/狗实体且对未指定已建档 ID 的猫/狗请求 fail-closed（`ENTITY_ID_REQUIRED` / `ENTITY_KIND_MISMATCH`）；
  - `ui/StageDrawer.tsx` 与 `ui/StageCapsule.tsx` 展示实体类别标签与跟随锁定摘要。

## [0.1.6] - 2026-12-19

- 理解 A 持久 8 位主人密码与双端极简连接升级（零 Rust 宿主改动、零新增插件权限）：`contracts.ts` 裸非回环 IP 默认补全 `wss://<ip>:18443`，`HubHostProfile` 增按主机独立 `deviceId`，`pair_host` 支持 `mode: "auto"` 与 `joinPin`，新增 `selfRole`；`runtime/ws-client.ts` 与 `runtime/index.ts` 按 `challenge.claimed` 自动切换 `claim-code-v1` / `pair-code-v1`、每次重配独立轮换 `deviceId` 消除 `409`、`delete_host` 尽力调用 `hub.devices.revoke_self` 自注销并记录 `welcome.role`；`ui/SettingsView.tsx` 合并为单「连接」按钮（输 `000000` 或点「全新激活」展开 8 位主人密码输入框）、完善全中文报错并延后清空输入；`ui/StageCapsule.tsx` 未连接点击直达插件设置页；`ui/StageDrawer.tsx` S5 移除 `/cockpit` 按钮仅留「小嘀家网页管理台」二维码；同步 `contracts/` SSOT。

## [0.1.5] - 2026-12-19

- 消费级配对体验升级（对齐方案 C，零 Rust 宿主改动、零新增插件权限）：精简 `ui/SettingsView.tsx`，默认仅展示小嘀地址、配对码/初始密码及「配对加入 / 首次绑定」双主按钮与中文指引，将备注名称、备用地址、TLS 指纹与手动令牌折叠至「高级选项」，并将所有服务端关闭码与错误映射为中文提示。

## [0.1.4] - 2026-12-19

- 接入 Phase A 无云配对与 TLS TOFU/Pin（零 Rust 宿主改动、零新增插件权限，全复用既有 `network.websocket` 与 `storage.secrets`）：`contracts.ts` 为 `HubHostProfile` 增加 `tlsPinnedSha256`、新增 `pair_host` / `clear_tls_pin` 命令与 `normalizeSha256Hex`，`normalizeHubWsUrl` 对省略协议的 `:18443` 默认补全 `wss://`；`runtime/ws-client.ts` 与 `runtime/index.ts` 支持经 `wss://` 首次 `tlsTofu: true` 持久化 `tlsPeerSha256`（后续严格 `tlsPinnedSha256` 校验，遇 `ERR_TLS_PIN_MISMATCH` 立即停连），支持 `pair-code-v1` / `claim-code-v1` 一次性握手并将 `welcome.issued_token` 写入 `ctx.secrets` 后自动切换为 `hmac-sha256-v1`；`ui/SettingsView.tsx` 新增配对码/首次绑定入口与证书指纹展示/重置按钮；同步上游 `contracts/` SSOT（`edf293f`）。

## [0.1.3] - 2026-12-19

- Round-2 独立盲审收口：`runtime/ws-client.ts` `stopTeleop` 仅在活跃遥操向量存在（`prev !== null`）时补发零速帧，根除 `lease.preempted` 触发 `SteplessWheel.onRelease()` 后反向补发零速帧并覆写抢占提示的问题；`runtime/index.ts` `control_looi_body` 拦截改用受限 `ttlMs`（`100–500 ms`）单脉冲 `sendDrivePulse` 替代无期限 `12 Hz` 定时器；同步上游 `contracts/` SSOT（`stream` 新增 `confirm_interrupt_task`）。注：自 `d984fd5` 移除 `ai-tools.ts` 中 `@earendil-works/pi-schema` `compile()` 调用后，打包器 tree-shake 了 `~40 KB` 编译器运行时，因此 `.nshpkg` 体积由 `0.1.2` 的 `155,167 B` 缩减至 `~114 KB`，本次升版至 `0.1.3` 以保证版本与产物哈希一一对应。

## [0.1.2] - 2026-12-18

- 收口 `Phase 1b [T2]`（`SW-06 / ALG-01 / AC-06 / AC-11 / BL-008`）：新增 `runtime/face-tracking.ts` 对接 `vision.person-tracker` 前置镜像人脸追踪（`< 8°` 仅动眼 `setGaze` 不动轮，`>= 8°` 按 `+offsetX -> +u_ang` CCW 左转触发 `robot.drive` `bit4` 脉冲并遵守 `>= 400 ms` 冷却与 BLE/遥操退让）；新增 `runtime/ai-tools.ts` 注册 `deepanobot_*` 延迟任务工具；`StageCanvas` 支持等比缩略图轻点转世界坐标指点导航（`snapshotTapToWorld`）；`StageDrawer` `SteplessWheel` 绑定 `preemptResetSeq` 被顶物理归中。

## [0.1.1] - 2026-12-18

- 对齐 `D3-A+` 消费级五级多端抢占仲裁（`SW-10 / AC-13`）：记录 `welcome.scoped_client_id`，收到自身被顶 `evt: lease.preempted` 或 `evt: lease.rejected` 时在 `<= 200 ms` 内本地停发遥操保活流（不向接管端误发零速帧）并在 `StageCapsule` 展示语义 token 接管提示；同步 `contracts/` SSOT `SHA256SUMS` 与大图提交 `55 s` 超时下限。

## [0.1.0] - 2026-12-17

- 首次发布 PoC 薄插件（Phase 1，Host API v9，零宿主生产核心改动）：支持 `deepano.ws/1` 1-RTT HMAC-SHA256 握手、`ctrl` + 按需 `bulk` 双车道、4 秒建连超时多地址轮询、非阻塞读队列、前后台切态休眠与 `resume` 续传、`<20 ms` 语音急停拦截、LOOI BLE 在线自动退让、`12 Hz` 摇杆保活与 S1–S6 横屏 5 槽位界面。
