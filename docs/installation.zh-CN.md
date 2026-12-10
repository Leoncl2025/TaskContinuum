# Task Continuum 安装指南

[English](installation.md) | 简体中文

Task Continuum 可以将你的**本机**连接到运行在 **Dev Box** 上的 **VS Code Copilot** 会话，并通过一个私有的 **GitHub EMU** 仓库同步任务文件和公共 SSH 连接配置。

**完全自给自足：** 无需中继或后端服务，仅靠你自己的私有 GitHub EMU 仓库和 Microsoft Dev Tunnel 即可工作。

## 目录

- **双机准备（Dev Box + 本机）**
  - [前置准备](#前置准备)
  - [安装 Task Continuum](#安装-task-continuum)
- **Dev Box 端配置（第 1～6 步）**
  - [1. 创建任务仓库](#1-创建任务仓库)
  - [2. 创建 GitHub 仓库](#2-创建-github-仓库)
  - [3. 粘贴仓库 URL](#3-粘贴仓库-url)
  - [4. 在 PowerShell 中推送仓库](#4-在-powershell-中推送仓库)
  - [5. 配置设备连接](#5-配置设备连接)
  - [6. 关联 Copilot 会话](#6-关联-copilot-会话)
- **本机端接入（第 7 步）**
  - [7. 将本机连接到 Dev Box](#7-将本机连接到-dev-box)（含[验证连接是否成功](#验证连接是否成功)）

## 前置准备

- **Microsoft Dev Tunnel CLI** — **Dev Box 和本机都必须安装**，用于在设备之间建立 SSH 连接。建议在**启动 Task Continuum 之前**通过 PowerShell 安装（`winget install Microsoft.devtunnel`），或参考 [Microsoft Dev Tunnel 安装指南](https://learn.microsoft.com/en-us/azure/developer/dev-tunnels/get-started)（若在打开 Task Continuum 后才安装，界面会一直提示 **Install Dev Tunnel CLI**，需要重启 Task Continuum）。
- **GitHub EMU 账号（`ALIAS_microsoft`）** — 用于托管存放个人任务配置和公共 SSH 连接配置的私有仓库（请勿使用个人 GitHub 账号）。
- **Git** — 两台机器上均需安装并配置好可推拉该 GitHub EMU 仓库的凭据。
- **VS Code 及 GitHub Copilot** — 在 Dev Box 上安装并完成登录。

## 安装 Task Continuum

在 **Dev Box** 和**本机**上分别打开 PowerShell，运行以下命令安装最新 Windows 版本（也可以从 [GitHub Releases](https://github.com/Leoncl2025/TaskContinuum/releases/latest) 手动下载 `TaskContinuum-*-win-x64-setup.exe` 安装）：

```powershell
$b = 'https://github.com/Leoncl2025/TaskContinuum/releases/latest/download'; $f = ([regex]::Match((Invoke-RestMethod "$b/latest.yml"), '(?m)^path:\s*(\S+)')).Groups[1].Value; $p = Join-Path $env:TEMP $f; curl.exe -fL "$b/$f" -o $p; if ($LASTEXITCODE -eq 0) { Start-Process $p }
```

## 1. 创建任务仓库

在 **EXPLORER** 中点击 **New repo**。

![New repo](images/installation/new-repo.png)

推荐的本地仓库配置：

- **Parent directory:** `Q:\src\`
- **Repository name:** `task-tc`
- **Full path:** `Q:\src\task-tc`

点击 **Create repository**。

该仓库用于存放任务文件和公共 SSH 连接配置。
切勿提交私钥、密码或访问令牌（access token）。

![Local repository settings](images/installation/local-repository.png)

## 2. 创建 GitHub 仓库

点击 **Create on GitHub** 打开 GitHub 页面。

![Create on GitHub](images/installation/create-on-github.png)

**请使用你的 GitHub EMU 账号（`ALIAS_microsoft`）登录，不要使用个人账号。**

- **Owner:** 你的 EMU 账号或允许的组织
- **Repository name:** `task-tc`
- **Visibility:** **Private**
- **README / .gitignore / license:** 不要勾选添加

点击 **Create repository**。

![GitHub repository settings](images/installation/github-repository.png)

## 3. 粘贴仓库 URL

回到 Task Continuum，将仓库地址粘贴到 **GitHub repository URL**。

示例：`https://github.com/ALIAS_microsoft/task-tc`

将 `ALIAS` 替换为你的 EMU 工作别名。

![GitHub repository URL](images/installation/repository-url.png)

## 4. 在 PowerShell 中推送仓库

点击 **Get push commands**，然后在 PowerShell 中运行生成的命令。

> **提醒：** 请将命令中的 `ALIAS_microsoft` 和 `Q:\src\task-tc` 替换为你自己的 GitHub EMU 账号和本地仓库路径。

```powershell
git -C 'Q:\src\task-tc' remote add -- origin 'https://github.com/ALIAS_microsoft/task-tc'
if ($LASTEXITCODE -eq 0) { git -C 'Q:\src\task-tc' push --no-follow-tags --recurse-submodules=no -u -- origin 'refs/heads/main:refs/heads/main' }
```

如果提示 `remote origin already exists`（已经配置过 `origin`），直接推送即可：

```powershell
git -C 'Q:\src\task-tc' push -u origin main
```

## 5. 配置设备连接

在左侧活动栏点击 **Remote devices**。

![Remote devices](images/installation/remote-devices.png)

点击 **Install Dev Tunnel CLI**，并参考
[Microsoft 安装指南](https://learn.microsoft.com/en-us/azure/developer/dev-tunnels/get-started)。

在 PowerShell 中运行：

```powershell
winget install Microsoft.devtunnel
```

![Install Dev Tunnel CLI](images/installation/install-dev-tunnel-cli.png)

安装完成后，如果是在打开 Task Continuum 后才安装的 Dev Tunnel，**必须先重启 Task Continuum**（否则会一直提示 **Install Dev Tunnel CLI**），然后点击 **Refresh Dev Tunnel Status**（刷新图标）并点击 **Sign in with Microsoft** 使用 Microsoft 工作账号登录。

> **提示：** 如果登录卡住，请参考 [Windows Sign-in Recovery](remote-vscode.md#windows-sign-in-recovery)。

![Sign in with Microsoft](images/installation/sign-in-microsoft.png)

登录成功后，先点击 **Publish this machine**，再点击 **Enable automatic links**。

详见 [Dev Tunnel setup](remote-vscode.md#managed-dev-tunnel--ssh)。

## 6. 关联 Copilot 会话

打开 **VS Code Copilot** 并创建一个会话。模式请选择 **Copilot**，不要选 **Local**。

![VS Code Copilot mode](images/installation/vscode-copilot-mode.png)

将权限设置为 **Autopilot** 和 **Allow all**（仅在可信工作区中使用）。

![Autopilot and Allow all](images/installation/vscode-autopilot-permissions.png)

点击 **New task** 或 **Create first task**。

![Create a task](images/installation/create-task.png)

在 **Quick create** 中输入 **Task title**（例如 `Test Task`），然后点击 **Create task**。

![Create task dialog](images/installation/create-task-dialog.png)

回到 Task Continuum，选中你刚创建的任务，打开 **Agent Host sessions**。

![Agent Host sessions button](images/installation/agent-host-entry.png)

打开 **Link**，将 **Show** 设为 **Local sessions**，再点击 **Refresh** 加载最新会话列表。

![Refresh local sessions](images/installation/refresh-local-sessions.png)

点击目标会话旁边的链条图标（`Link <session> to <task>`）将其关联到任务。

![Link a session to a task](images/installation/link-session-to-task.png)

当同一工作区开启了 automatic links 后，远程设备即可看到已关联的本地会话。

## 7. 将本机连接到 Dev Box

在**本机**上克隆同一个任务仓库（将 `ALIAS_microsoft` 替换为你的账号；如果本机没有 `Q:` 盘，改成任意本地路径均可）：

```powershell
git clone 'https://github.com/ALIAS_microsoft/task-tc' 'Q:\src\task-tc'
```

如果本机已经克隆过，拉取最新代码即可：

```powershell
git -C 'Q:\src\task-tc' pull
```

打开 Task Continuum，点击文件夹图标，选择你本机的 `task-tc` 目录。

![Open the task repo on your local machine](images/installation/open-local-repository.png)

在本机上使用与 Dev Box **相同的 Microsoft 工作账号**，按照 [5. 配置设备连接](#5-配置设备连接) 完成设置，并确保同样开启了 **Enable automatic links**。等待设备完成连接。

### 验证连接是否成功

在本机的 Task Continuum 中选中你的任务（例如 `Test Task`）并打开 **Agent Host sessions**，如果能看到并打开 Dev Box 上关联的会话，即表示配置成功。如果设备未连接或登录卡住，请参考 [Managed Dev Tunnel + SSH](remote-vscode.md#managed-dev-tunnel--ssh) 和 [Windows Sign-in Recovery](remote-vscode.md#windows-sign-in-recovery)。
