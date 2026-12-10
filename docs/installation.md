# Task Continuum Installation Guide

English | [简体中文](installation.zh-CN.md)

Task Continuum connects your **local machine** to **VS Code Copilot** sessions running on your **Dev Box**, using a private **GitHub EMU** repository to sync task files and public SSH connection configuration.

**Self-contained:** No relay or backend server needed—uses only your private GitHub EMU repo and Microsoft Dev Tunnel.

## Contents

- **Setup on both machines (Dev Box + local machine)**
  - [Prerequisites](#prerequisites)
  - [Install Task Continuum](#install-task-continuum)
- **Configure on your Dev Box (Steps 1–6)**
  - [1. Create the task repository](#1-create-the-task-repository)
  - [2. Create the GitHub repository](#2-create-the-github-repository)
  - [3. Paste the repository URL](#3-paste-the-repository-url)
  - [4. Push from PowerShell](#4-push-from-powershell)
  - [5. Set up connections](#5-set-up-connections)
  - [6. Link to your session](#6-link-to-your-session)
- **Connect from your local machine (Step 7)**
  - [7. Connect your local machine to the Dev Box](#7-connect-your-local-machine-to-the-dev-box) ([Verify the connection](#verify-the-connection))

## Prerequisites

- **Microsoft Dev Tunnel CLI** — **must be installed on both your Dev Box and your local machine** to establish SSH connections between devices. Install it via PowerShell (`winget install Microsoft.devtunnel`) or [Microsoft's installation guide](https://learn.microsoft.com/en-us/azure/developer/dev-tunnels/get-started) **before launching Task Continuum** (installing it while Task Continuum is already open will keep showing **Install Dev Tunnel CLI** until you restart Task Continuum).
- **GitHub EMU account (`ALIAS_microsoft`)** — used to host your private repository for personal task configuration and public SSH connection configuration (do not use a personal GitHub account).
- **Git** — installed and authenticated to push/pull your GitHub EMU repository on both machines.
- **VS Code with GitHub Copilot** — installed and signed in on your Dev Box.

## Install Task Continuum

Install the latest Windows release on both your **Dev Box** and your **local machine** by running this command in PowerShell (or download `TaskContinuum-*-win-x64-setup.exe` manually from [GitHub Releases](https://github.com/Leoncl2025/TaskContinuum/releases/latest)):

```powershell
$b = 'https://github.com/Leoncl2025/TaskContinuum/releases/latest/download'; $f = ([regex]::Match((Invoke-RestMethod "$b/latest.yml"), '(?m)^path:\s*(\S+)')).Groups[1].Value; $p = Join-Path $env:TEMP $f; curl.exe -fL "$b/$f" -o $p; if ($LASTEXITCODE -eq 0) { Start-Process $p }
```

## 1. Create the task repository

Click **New repo** in **EXPLORER**.

![New repo](images/installation/new-repo.png)

Recommended local repository settings:

- **Parent directory:** `Q:\src\`
- **Repository name:** `task-tc`
- **Full path:** `Q:\src\task-tc`

Click **Create repository**.

This repo stores task files and public SSH connection configuration.
Never commit private keys, passwords, or access tokens.

![Local repository settings](images/installation/local-repository.png)

## 2. Create the GitHub repository

Click **Create on GitHub** to open GitHub.

![Create on GitHub](images/installation/create-on-github.png)

**Sign in with your GitHub EMU account (`ALIAS_microsoft`), not a personal account.**

- **Owner:** your EMU account or an allowed organization
- **Repository name:** `task-tc`
- **Visibility:** **Private**
- **README / .gitignore / license:** do not add

Click **Create repository**.

![GitHub repository settings](images/installation/github-repository.png)

## 3. Paste the repository URL

Back in Task Continuum, paste your repo URL into **GitHub repository URL**.

Example: `https://github.com/ALIAS_microsoft/task-tc`

Replace `ALIAS` with your EMU work alias.

![GitHub repository URL](images/installation/repository-url.png)

## 4. Push from PowerShell

Click **Get push commands**, then run the generated commands in PowerShell.

> **Note:** Replace `ALIAS_microsoft` and `Q:\src\task-tc` with your own GitHub EMU account and local repository path.

```powershell
git -C 'Q:\src\task-tc' remote add -- origin 'https://github.com/ALIAS_microsoft/task-tc'
if ($LASTEXITCODE -eq 0) { git -C 'Q:\src\task-tc' push --no-follow-tags --recurse-submodules=no -u -- origin 'refs/heads/main:refs/heads/main' }
```

If `origin` is already configured (e.g. `remote origin already exists`), push directly instead:

```powershell
git -C 'Q:\src\task-tc' push -u origin main
```

## 5. Set up connections

Click **Remote devices** in the activity bar.

![Remote devices](images/installation/remote-devices.png)

Click **Install Dev Tunnel CLI** and follow
[Microsoft's installation guide](https://learn.microsoft.com/en-us/azure/developer/dev-tunnels/get-started).

Run in PowerShell:

```powershell
winget install Microsoft.devtunnel
```

![Install Dev Tunnel CLI](images/installation/install-dev-tunnel-cli.png)

After installation, **restart Task Continuum** if it was already open—otherwise it will keep showing **Install Dev Tunnel CLI**. Then click **Refresh Dev Tunnel Status** (the refresh icon) and **Sign in with Microsoft** using your Microsoft work account.

> **Note:** If sign-in gets stuck, see [Windows Sign-in Recovery](remote-vscode.md#windows-sign-in-recovery).

![Sign in with Microsoft](images/installation/sign-in-microsoft.png)

Once signed in, click **Publish this machine**, then **Enable automatic links**.

See [Dev Tunnel setup](remote-vscode.md#managed-dev-tunnel--ssh).

## 6. Link to your session

Open **VS Code Copilot** and create a session. Select **Copilot** mode, not **Local**.

![VS Code Copilot mode](images/installation/vscode-copilot-mode.png)

Set **Autopilot** and **Allow all** (trusted workspaces only).

![Autopilot and Allow all](images/installation/vscode-autopilot-permissions.png)

Click **New task** or **Create first task**.

![Create a task](images/installation/create-task.png)

In **Quick create**, enter a **Task title** (e.g. `Test Task`), then click **Create task**.

![Create task dialog](images/installation/create-task-dialog.png)

Back in Task Continuum, select your task and open **Agent Host sessions**.

![Agent Host sessions button](images/installation/agent-host-entry.png)

Open **Link**, set **Show** to **Local sessions**, then click **Refresh** to load the latest sessions.

![Refresh local sessions](images/installation/refresh-local-sessions.png)

Click the chain icon (`Link <session> to <task>`) beside your session.

![Link a session to a task](images/installation/link-session-to-task.png)

With automatic links enabled for the same workspace, remote machines can see the linked local session.

## 7. Connect your local machine to the Dev Box

On your **local machine**, clone the same task repository (replace `ALIAS_microsoft` and adjust the local path if your machine does not have a `Q:` drive—any local folder works):

```powershell
git clone 'https://github.com/ALIAS_microsoft/task-tc' 'Q:\src\task-tc'
```

If you already cloned it, pull the latest changes instead:

```powershell
git -C 'Q:\src\task-tc' pull
```

Open Task Continuum, click the folder icon, and select your local `task-tc` folder.

![Open the task repo on your local machine](images/installation/open-local-repository.png)

Follow [5. Set up connections](#5-set-up-connections) on this machine using the **same Microsoft work account** as the Dev Box, and make sure **Enable automatic links** is turned on here as well. Wait for the devices to connect.

### Verify the connection

Select your task (e.g. `Test Task`) in Task Continuum on your local machine and open **Agent Host sessions**—the linked session from your Dev Box should appear and be ready to open. If the devices do not connect or sign-in stalls, see [Managed Dev Tunnel + SSH](remote-vscode.md#managed-dev-tunnel--ssh) and [Windows Sign-in Recovery](remote-vscode.md#windows-sign-in-recovery).
