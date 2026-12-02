# 工作台启动与事件订阅

`useAppBootstrap` 负责启动加载。`useIpcEventBridge` 是事件安装与释放的唯一协调入口，在窗口挂载时保持显式的订阅顺序安装一次，仅在卸载时先丢弃会话消息批次再释放订阅；切换会话只按需同步当前会话的 Capture 状态，不重建 IPC 订阅。

- `conversationSubscriptions`：流式消息、handoff、工具完成；高频 patch 使用 `conversationEventBatcher`，terminal 先刷新对应消息。
- `sessionSubscriptions`：会话记录、usage、trace、Agent、证据、run 与项目输入；会话记录按 revision 进 `sessionRecordStore`（按会话分键，不经 gate），其余当前会话直接写活动 slice，后台会话写入所属 `bySessionId` LRU 缓存（`sessionLru.ts`，上限 16 个会话）。
- `useSessionSurfaceBootstrap`：按 session id 加载当前会话的 history、trace、证据链与 workflow 状态，会话记录变化不重拉。
- `captureSubscriptions`：冻结 scope 的 context/opened-capture 投影、设备事件和首次查询；异步返回重新核对活动 scope，不能污染新会话。
- `shellSubscriptions`：Terminal 日志、主题和窗口菜单命令；新工作区仍调用统一的 `resetWorkbenchStores`。

这些模块负责订阅，不创建第二套状态或 IPC API。新增事件须同时给出订阅释放路径、会话归属与负路径测试。`check:session-projection` 从协调入口追踪真实导入，检查门禁不依赖所有处理器挤在同一个文件。
