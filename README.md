# Antigravity Usage Heatmap

[![Build CI](https://github.com/TindalosKorone/antigravity-usage-heatmap/actions/workflows/ci.yml/badge.svg)](https://github.com/TindalosKorone/antigravity-usage-heatmap/actions/workflows/ci.yml)
[![License: BSD-3-Clause](https://img.shields.io/badge/License-BSD--3--Clause-blue.svg)](LICENSE)

本地只读的 Antigravity MCP App 插件，读取本机用量日志并统计 5 小时滚动额度与周订阅额度百分比，提供类似 GitHub 的交互式活动热力图。

A local, read-only Antigravity MCP App plugin that tracks 5-hour rolling and weekly subscription quota percentages with an interactive GitHub-style activity heatmap.

![Antigravity Usage Heatmap](assets/screenshot.jpg)

## Features

- **3-Tier Pool Separation（Gemini / 官方第三方 / 自接 API）**：将 **Gemini 额度池**、**官方第三方池（Claude / GPT-OSS）** 与 **自接 API / BYOK** 完全隔离；前两者独立计算 5 小时滚动窗口、周订阅额度、套餐预设与一键校准，自接 API（含外部网关、本地模型与非官方模型家族）不计入订阅额度与校准反推，按 Tokens 与步数独立展示（无自接活动时自动隐藏第 4 标签页）。
- **One-Click Model Reclassification & Directory Routing**：支持在模型列表一键调整归属池（含即时撤销）、目录级默认路由（如区分 `antigravity` 订阅与 `antigravity-cli` 自接 Key），以及快速场景预设（标准订阅 / Team & Enterprise / 纯 BYOK）。
- **GitHub-style Heatmap**：按本地时区精确分桶，支持周额度 % / 5h 额度 % / QU / Tokens / 步数切换、近一年 / 近 90 天与单日 24 小时明细下钻。
- **Fast Incremental Scanner**：`512 KiB` 分块流式扫描 + 字节偏移增量读取 + `node:sqlite` WAL 增量缓存（`usage-cache.db`，自动迁移旧版 `transcript-cache.json`）+ 8 天外冷数据 5 分钟桶降维，按需异步分片扫描不阻塞 MCP 握手，只读访问 `conversation_summaries.db`。
- **Local & Private**：纯 stdio MCP Server，无网络请求、无端口监听、不读写宿主全局配置。

## Quick Install

需要 `Node.js >= 22.5`（推荐 `Node.js 24`，使用内置 `node:sqlite`）。

```bash
# macOS / Linux
git clone https://github.com/TindalosKorone/antigravity-usage-heatmap.git ~/.gemini/config/plugins/usage-heatmap
cd ~/.gemini/config/plugins/usage-heatmap

# Windows (PowerShell)
# git clone https://github.com/TindalosKorone/antigravity-usage-heatmap.git "$env:USERPROFILE\.gemini\config\plugins\usage-heatmap"
# cd "$env:USERPROFILE\.gemini\config\plugins\usage-heatmap"

npm install
npm --prefix ui install
npm run build
```

> 也可以直接从 [GitHub Releases](https://github.com/TindalosKorone/antigravity-usage-heatmap/releases) 或 Actions Artifacts 下载已构建好的 `usage-heatmap-v*.zip` / `.tar.gz`，解压到 `~/.gemini/config/plugins/` 即可开箱即用（无需本地执行 `npm install` / `build`）。

完成后在 Antigravity 左侧边栏或辅助栏 `+` 菜单打开 **Usage Heatmap**（若暂未显示，刷新界面或重启客户端）。

### `agy` CLI 兼容说明

- **自动识别数据目录**：优先读取 `ANTIGRAVITY_DATA_DIR`（支持多路径分隔符），未设置时自动探测 `ANTIGRAVITY_APP_DATA_DIR`、`~/.gemini/antigravity-cli`、`~/.gemini/antigravity` 与 `~/.gemini/antigravity-ide`；若同时存在多个目录会自动合并统计。
- **Web UI**：通过 `agy --hub` 或 Antigravity 桌面端可打开完整交互式热力图面板。
- **插件校验**：可运行 `agy plugin validate ~/.gemini/config/plugins/usage-heatmap --strict` 验证清单与配置。

## Quota Formula & Calibration

```text
QU = (inputTokens × 1.0 + cacheReadTokens × 0.1 + outputTokens × 6.0) ÷ 1,000,000 × modelWeight
```

| Preset | Gemini 5h / Weekly | Official 3P (Claude / GPT-OSS) 5h / Weekly |
| --- | ---: | ---: |
| `free` | 5 / 20 QU | 2 / 8 QU |
| `pro` (1x) | 25 / 100 QU | 10 / 40 QU |
| `ultra5x` (5x, alias `ultra`) | 125 / 500 QU | 50 / 200 QU |
| `ultra20x` (20x) | 500 / 2000 QU | 200 / 800 QU |
| `auto` | Peak 5h / 7d × 1.15 | Peak 5h / 7d × 1.15 |

对照 Antigravity **Settings → Models & Usage**（或 `agy` CLI 的 `/usage` / `agy usage`）中的剩余百分比，在面板右上角 **校准与设置** 中选择目标订阅池（**Gemini** 或 **官方第三方池**）并填入即可独立反推真实额度上限；同一弹窗的 **来源与自接 API** 标签页可按目录或模型指定 `byok` / `ignored` 路由（也支持调用 `calibrate_quota` 传入 `pool`、`modelOverrides`、`dirDefaults`、`routingPreset`）。自接 API（BYOK）完全不参与订阅百分比与校准计算。

## Privacy & License

- 所有日志仅在本地只读解析；运行时缓存与设置保存在 `${PLUGIN_DATA}`（未展开时回退至插件目录 `data/`），不包含任何个人数据。
- Released under the [BSD-3-Clause License](LICENSE).
