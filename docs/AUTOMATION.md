# NInfer 定时睡眠与唤醒

这台机器现在只跑两条定时任务：**每天 04:00 让整机睡眠，08:00 把整机叫醒**。

AI（engine / guard / dsh）不再自动启动，也不会因为有人在用电脑而自动停止——要用时手动运行 `start.cmd`，不用时手动 `stop.cmd`。

## 行为总览

| 场景 | 行为 |
| --- | --- |
| 04:00，本地空闲满 10 分钟 | 先停 AI（释放显存和内存），再进入 S3 睡眠 |
| 04:00，本地有人在用 | 不停 AI、不睡眠；每 10 分钟重试，到 07:30 仍有人用就放弃当晚睡眠 |
| 04:00，Eta 还有请求在跑 | 最多宽限 180 秒再停 |
| 08:00 唤醒 | `NInfer Morning Wake` 用 `WakeToRun` 把整机叫醒；醒来后 5 分钟内的 `SetThreadExecutionState` 只是防止刚醒又睡回去（检测到本地输入就提前结束）。**和 AI 无关**，AI 自动化怎么设置都照醒 |
| 其余时间 | 什么都不做 |

手机通过 Tailscale 访问不算本地输入，不会影响 04:00 的睡眠判断。

## 文件

- `config/automation.json`：阈值和开关
- `scripts/automation-common.ps1`：空闲检测、GPU 检测、启停封装
- `scripts/night.ps1`：04:00 停 AI + 睡眠（可重试到 07:30）
- `scripts/wake.ps1`：08:00 醒来后按住系统防回睡；不碰 AI
- `scripts/install-automation.ps1`：注册两个计划任务
- `scripts/uninstall-automation.ps1`：删除计划任务
- `scripts/automation-status.ps1`：查看当前状态
- `runtime/logs/automation.log`：统一日志，超过 5 MB 轮转
- `scripts/presence.ps1`、`scripts/morning.ps1`：旧的“在场看门狗 / 早晨自动启动 AI”，2026-11-22 起不再注册，保留仅供参考

## 计划任务

任务都在当前用户下以 `Interactive` / `Limited` 运行，只在用户登录状态下有效：

- `NInfer Night Sleep`：每天 04:00，不设置“错过就补跑”，避免早上才补睡
- `NInfer Morning Wake`：每天 08:00，`WakeToRun=True` —— **唤醒的唯一负责者**

唤醒定时器依赖电源策略「允许使用唤醒定时器」（`powercfg /query SCHEME_CURRENT SUB_SLEEP RTCWAKE`），本机交流电和电池都已设为 `1`；用户注销或关机后 Interactive 任务不会运行，也唤不醒。

两个脚本用 `Local\NInferAutomation-<hash>` 互斥。

查看：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File E:\ai\ninfer\scripts\automation-status.ps1
```

## 配置

`config/automation.json` 里现在真正起作用的项：

- `NightIdleSeconds`：04:00 睡眠前要求的本地空闲时间，默认 600
- `NightRetryUntil`：有人用时最晚重试到几点，默认 07:30
- `NightRetryIntervalSeconds`：重试间隔，默认 600
- `StopGraceSeconds`：给正在进行的 Eta 请求的宽限，默认 180
- `GpuMaxUtilizationPercent` / `GpuMinFreeMiB`：睡眠前的 GPU 空闲检查
- `LogMaxBytes`：日志轮转大小

`PresenceEnabled`、`AutoStartOnIdle`、`StartAfterIdleSeconds`、`MorningIdleSeconds` 等只被旧的 presence/morning 脚本读取，现在不起作用（已设为 false）。

## 手动操作

```powershell
# 今晚不睡（例如正在写小说）
New-Item -ItemType File -Path E:\ai\ninfer\runtime\keepawake.flag -Force

# 取消
Remove-Item E:\ai\ninfer\runtime\keepawake.flag

# 手动停/启 AI
E:\ai\ninfer\stop.cmd
E:\ai\ninfer\start.cmd

# 测试夜间流程：停 AI 但不真的睡眠
powershell -NoProfile -ExecutionPolicy Bypass -File E:\ai\ninfer\scripts\night.ps1 -NoSleep -Force

# 只查看夜间/早晨会怎么做，不改状态
powershell -NoProfile -ExecutionPolicy Bypass -File E:\ai\ninfer\scripts\night.ps1 -DryRun -Force
powershell -NoProfile -ExecutionPolicy Bypass -File E:\ai\ninfer\scripts\wake.ps1 -HoldMinutes 0
```

`-Force` 会绕过时间窗口检查，只用于测试；不要把它放进计划任务。

## 睡眠与唤醒的前提

- 电源方案 `RTCWAKE` 交流电和电池都是 `1`，两种供电下 08:00 都能唤醒。
- 使用的是 S3 待机（`powercfg -a` 显示支持待机/休眠，不支持 Modern Standby）。
- 本机空闲睡眠/休眠超时是 0（交流、电池都是），合盖动作也是“不采取任何操作”，所以 04:00 之外没有任何自动睡眠，08:00 醒来后也不会再自己睡回去；下一次睡眠就是第二天 04:00。
- 锁屏不影响唤醒；注销或关机后 `Interactive` 任务不会运行，也唤不醒。

## 已知限制

- `GetLastInputInfo` 只反映键盘/鼠标，不包含手柄；手柄玩游戏时靠 GPU 利用率兜底。
- 04:00 睡眠 / 08:00 唤醒还没有在本机做过真实整夜验证。
- 唤醒任务只按住系统，不启动任何 AI；醒来后要不要开 AI 由你自己决定。
