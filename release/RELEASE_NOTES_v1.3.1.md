# NTQQ_Response v1.3.1 热修复发布说明

本版本针对 v1.3.0 实测反馈的问题进行了精准定位与彻底修复：

## 1. 修复回复失效与点击通知无法弹出 QQ 窗口（提权隔离根因）
- **定位根因**：安装器以管理员权限启动后直接 `Process.Start` 拉起 `QQToastTray.exe`，导致托盘进程继承了高完整性（管理员）令牌；Windows 11 通知宿主 `ShellExperienceHost`（中等/AppContainer 完整性）受 UIPI 限制无法回调高权限 COM `INotificationActivationCallback`，从而使「发送回复」与「点击通知跳转」同时无响应。
- **彻底修复**：
  - 安装器（`SetupForm.cs`）在提权状态下改用 Explorer 桌面 Shell（`ShellWindows.FindWindowSW` → `IShellDispatch2.ShellExecute`）降权以标准用户权限启动 `QQToastTray.exe` 与 `QQ.exe`；
  - `QQToastTray.exe` 启动时增加自检（`Program.cs`）：若意外以管理员权限启动，自动通过 Explorer 降权重启自身，确保 Win11 Toast COM 回调 100% 畅通。

## 2. 彻底解决漏收特定联系人消息（融合 NTQQ 原生通知兜底）
- **修复私聊误判免打扰 Bug**：修复 `qq-bridge.js` 中 `processContactList` 将好友 `shieldFlag === 1` 误判为免打扰导致特定联系人消息被静默拦截的问题（仅当 `isMsgDisturb === true`、`notDisturb === true`、`notifiedType === 2` 或 `shieldFlag > 1` 时判定为免打扰）。
- **新增 NTQQ 原生通知 `toastXml` 权威兜底（`qq-bridge.js` v10）**：完整解析 NTQQ 原生 `Notification.prototype.show(toastXml)` 中的标题、正文、头像与会话参数；只要 QQ 原版判定应当弹出通知，立即清除该会话的错误免打扰标记，若内核监听因任何原因漏掉该消息则自动在 350ms 后兜底转发，做到 **QQ 原版会提醒的消息 100% 不漏收**。

## 3. 消除重复通知与重复发送
- **桥接端**：在异步 `await` 之前执行原子 `inFlightMsgIds` 去重，防止 `Kernel.onRecvMsg` 与 `IPC:onRecvActiveMsg` 竞态产生双通知；将原生通知屏蔽保活窗口从 8s 提升至 15s 并在 `/notify` 成功响应时同步刷新，防止 QQ 原版横幅漏弹；对下发指令按 `id` 去重。
- **托盘端**：为 `ToastInputKeyController` 的 `Enter` 发送增加 600ms 防抖与原子防重入锁；为 `ToastManager` 增加 1.5s `(sessionKey, replyText)` 双重去重保护。

## 4. 精简通知输入框占位提示
- 移除通知输入框内遮挡视野的快捷键虚字提示，恢复清爽的 `回复 联系人...`；回车发送方式依然可在托盘 Fluent 控制面板中自由切换。
