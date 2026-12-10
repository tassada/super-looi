# Changelog

## [0.3.0] - 2026-12-10

- 对齐 `ARCH-V3-25` 冻结具身服务契约：新增多客户端控车租约共存（默认稳定 `client_id="super-looi-deepanobot"` 透传 `X-Client-Id` 与 WS/REST 请求体）、`CONTROL_LEASE_HELD`/`409` 无崩溃提示、显式 `force_takeover` 接管与释放，并保持硬件 `ESTOP` 永不受租约门控。
- 接入板端策略唯一真值（`GET/PUT /api/mgmt/v1/policy`）：支持四档速度（`gentle 45%` / `standard 65%` / `agile 85%` / `high 100%`，兼容旧 `slow` 别名）与 5 组 MCP 能力开关双向同步，对 V2.0 返回 `404` 的机器人自动优雅降级至本地模式。
- 扩充洁净工具面与管理面辅助接口：新增 VIO 闭环有界步进 `petrobot_step_move`、地点读写 `petrobot_list_places`/`petrobot_save_place`/`petrobot_delete_place` 与任务取消 `petrobot_cancel_task`，继续严格禁止向 LLM 暴露 `robot_enroll_person`、裸 `drive` 与 `explore*` 建图。

## [0.2.0] - 2026-12-10

- 插件名称升级为 `DeepanoBot`，新增免手输自动连接配置（自动同步底座已连 X5 地址 + 一键局域网自动发现，手动地址折叠至高级选项）。
- 新增人选定固定速度档位（慢速 40% / 标准 70% / 高速 100%），透明展示底盘物理与伴侣限速上限并通过 `speed_scale` 透传至车端，AI 不可越权超速。
- 新增连接后分组能力勾选（实时动态注册/卸载语音与任务 Agent MCP 工具），默认开启状态查询、紧急停车/本地喊停、伴侣微动作、体感反馈与前置摄像头人脸微转，将高危建图移出语音工具、人员建档改为配置页手动触发。

## [0.1.0] - 2026-12-09

- 首次发布 PetRobot X5 EBC-v1 热插拔连接插件，支持自动重连 `/ws/ebc/v1` 与拉取 `/api/ebc/v1/{capabilities,state}`。
- 接入 LLM 上下文切片、7 项安全语义工具（严禁暴露裸 `drive` 速度接口）与本地急停/停车用户轮次快路径拦截。
- 接入 10 类 `BodyEvent` 体感表情与 Layer 0 主动播报闸门，以及 `COMPANION_INTERACT` + `NORMAL` 条件下的前置人脸微转（`±8°` 死区 + `400ms` 冷却）。
