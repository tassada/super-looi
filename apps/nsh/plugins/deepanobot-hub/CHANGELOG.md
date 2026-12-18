# Changelog

## [0.1.2] - 2026-12-18

- 收口 `Phase 1b [T2]`（`SW-06 / ALG-01 / AC-06 / AC-11 / BL-008`）：新增 `runtime/face-tracking.ts` 对接 `vision.person-tracker` 前置镜像人脸追踪（`< 8°` 仅动眼 `setGaze` 不动轮，`>= 8°` 按 `+offsetX -> +u_ang` CCW 左转触发 `robot.drive` `bit4` 脉冲并遵守 `>= 400 ms` 冷却与 BLE/遥操退让）；新增 `runtime/ai-tools.ts` 注册 `deepanobot_*` 延迟任务工具；`StageCanvas` 支持等比缩略图轻点转世界坐标指点导航（`snapshotTapToWorld`）；`StageDrawer` `SteplessWheel` 绑定 `preemptResetSeq` 被顶物理归中。

## [0.1.1] - 2026-12-18

- 对齐 `D3-A+` 消费级五级多端抢占仲裁（`SW-10 / AC-13`）：记录 `welcome.scoped_client_id`，收到自身被顶 `evt: lease.preempted` 或 `evt: lease.rejected` 时在 `<= 200 ms` 内本地停发遥操保活流（不向接管端误发零速帧）并在 `StageCapsule` 展示语义 token 接管提示；同步 `contracts/` SSOT `SHA256SUMS` 与大图提交 `55 s` 超时下限。

## [0.1.0] - 2026-12-17

- 首次发布 PoC 薄插件（Phase 1，Host API v9，零宿主生产核心改动）：支持 `deepano.ws/1` 1-RTT HMAC-SHA256 握手、`ctrl` + 按需 `bulk` 双车道、4 秒建连超时多地址轮询、非阻塞读队列、前后台切态休眠与 `resume` 续传、`<20 ms` 语音急停拦截、LOOI BLE 在线自动退让、`12 Hz` 摇杆保活与 S1–S6 横屏 5 槽位界面。
