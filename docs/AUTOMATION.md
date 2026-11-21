# NInfer 定时与在场自动化

这套脚本让 AI 只在电脑没人用的时候运行，并在夜里停掉 AI、让整机睡眠，早上再自动醒来启动。

## 行为总览

| 场景 | 行为 |
| --- | --- |
| 本地键鼠有输入（60 秒内） | 停止 engine/guard/dsh，释放显存和内存（看门狗 30 秒轮询） |
| 本地正在用，但 Eta 还有请求在跑 | 最多等 180 秒，然后仍停止 |
| 本地空闲 10 分钟 | 如果处于 08:00–04:00 且 GPU 空闲，自动启动 AI |
| 04:00 | 停止 AI；如果本地空闲满 10 分钟、没有其他登录会话、GPU 空闲，则进入 S3 睡眠 |
| 04:00 时有人在用 | AI 仍然停止，但整机不睡；每 10 分钟重试，直到 07:30，仍有人用就放弃当晚睡眠 |
| 08:00 | 定时唤醒（WakeToRun）；如果本地有人用或 GPU 忙，则跳过，等在场看门狗在空闲后启动 |
| 08:00 唤醒后 | 启动 engine + guard + dsh，校验 1234/1236 和 Tailscale Serve 路由 |

手机通过 Tailscale 访问不算本地输入，所以电脑锁屏后 AI 可以继续服务。电脑解锁并有人动键鼠时，AI 才会退出。

## 文件

- `config/automation.json`：阈值和开关
- `scripts/automation-common.ps1`：空闲检测、GPU 检测、启停封装
- `scripts/presence.ps1`：30 秒循环的在场看门狗
- `scripts/night.ps1`：04:00 停 AI + 睡眠（可重试到 07:30）
- `scripts/morning.ps1`：08:00 唤醒后启动 AI + 校验 Tailscale
- `scripts/install-automation.ps1`：注册三个计划任务
- `scripts/uninstall-automation.ps1`：删除计划任务
- `scripts/automation-status.ps1`：查看当前状态
- `runtime/logs/automation.log`：统一日志，超过 5 MB 轮转

## 计划任务

任务都在当前用户下以 `Interactive` / `Limited` 运行，只在用户登录状态下有效：

- `NInfer Presence`：登录时启动，常驻；`MultipleInstances=IgnoreNew`
- `NInfer Night Sleep`：每天 04:00，不设置“错过就补跑”，避免早上才补睡
- `NInfer Morning Start`：每天 08:00，`WakeToRun=True`，允许在睡眠中唤醒

三个脚本用 `Local\NInferAutomation-<hash>` 互斥。08:00 看门狗和早晨任务同时想启动时，只有一个真正执行，另一个等待或跳过，不会互相把对方启动到一半的 engine 当成残缺部署停掉。

查看：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File E:\ai\ninfer\scripts\automation-status.ps1
```

## 配置

`config/automation.json` 的关键项：

- `StopAfterLocalInputSeconds`：本地输入后多久判定“有人在用”，默认 60
- `StartAfterIdleSeconds`：空闲多久后自动启动，默认 600（10 分钟）
- `StopGraceSeconds`：有人用时给正在进行的 Eta 请求的宽限，默认 180
- `ActiveHoursStart` / `ActiveHoursEnd`：允许自动启动的时间段，默认 08:00–04:00（跨午夜）
- `NightIdleSeconds`：04:00 睡眠前要求的本地空闲时间，默认 600
- `NightRetryUntil`：有人用时最晚重试到几点，默认 07:30
- `MorningIdleSeconds`：08:00 时本地空闲少于该值就跳过启动，默认 300
- `GpuMaxUtilizationPercent`：GPU 利用率高于该值不启动，默认 20
- `GpuMinFreeMiB`：GPU 空闲显存低于该值不启动，默认 13000（本机启动后约剩 1.5 GB）
- `PresenceEnabled`：总开关
- `AutoStartOnIdle`：关掉后只自动停、不自动启

改完配置后重启 `NInfer Presence` 任务才会生效：

```powershell
Stop-ScheduledTask -TaskName 'NInfer Presence'
Start-ScheduledTask -TaskName 'NInfer Presence'
```

## 手动操作

```powershell
# 临时关闭“在场自动停/启”，让 AI 一直开着（同事用电脑时也不退出）
New-Item -ItemType File -Path E:\ai\ninfer\runtime\presence-pause.flag -Force

# 恢复自动行为
Remove-Item E:\ai\ninfer\runtime\presence-pause.flag

# 手动停/启
E:\ai\ninfer\stop.cmd
E:\ai\ninfer\start.cmd

# 测试夜间流程：停 AI 但不真的睡眠
powershell -NoProfile -ExecutionPolicy Bypass -File E:\ai\ninfer\scripts\night.ps1 -NoSleep -Force

# 只查看夜间/早晨会怎么做，不改状态
powershell -NoProfile -ExecutionPolicy Bypass -File E:\ai\ninfer\scripts\night.ps1 -DryRun -Force
powershell -NoProfile -ExecutionPolicy Bypass -File E:\ai\ninfer\scripts\morning.ps1 -DryRun -Force
```

`-Force` 会绕过时间窗口和“本地有人”检查，只用于测试；不要把它放进计划任务。

## 睡眠与唤醒的前提

- 必须接电源。当前电源方案 `RTCWAKE` 交流电为 1、电池为 0；电池供电时 08:00 不会唤醒。
- 电源方案“允许使用唤醒定时器”在交流电下已启用。
- 使用的是 S3 待机（`powercfg -a` 显示支持待机/休眠，不支持 Modern Standby）。
- 建议保持笔记本开盖，或把“合盖时”设为“不采取任何操作”，否则唤醒后可能立刻又睡回去。
- 锁屏不影响 AI；注销或关机后，`Interactive` 计划任务不会运行，AI 也不会启动。

## 已知限制

- `GetLastInputInfo` 只反映键盘/鼠标，不包含手柄。手柄玩游戏时靠 GPU 利用率和显存检查兜底。
- 快速用户切换时，如果控制台切到另一个 Windows 账户，会被判定为“有人在用”，AI 会停止。
- 04:00 睡眠/08:00 唤醒没有在本机做过真实整夜测试；已经验证的是 `night.ps1 -NoSleep`、`morning.ps1`、任务注册和 `WakeToRun=True`。
- dsh 启动失败不会再连带停掉 engine/guard；Eta 仍然可用。日志里会出现 `dsh unavailable` 警告。
