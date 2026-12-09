# Changelog

## [0.1.0] - 2026-12-09

- 首次发布 PetRobot X5 EBC-v1 热插拔连接插件，支持自动重连 `/ws/ebc/v1` 与拉取 `/api/ebc/v1/{capabilities,state}`。
- 接入 LLM 上下文切片、7 项安全语义工具（严禁暴露裸 `drive` 速度接口）与本地急停/停车用户轮次快路径拦截。
- 接入 10 类 `BodyEvent` 体感表情与 Layer 0 主动播报闸门，以及 `COMPANION_INTERACT` + `NORMAL` 条件下的前置人脸微转（`±8°` 死区 + `400ms` 冷却）。
