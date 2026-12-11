# 已有主干 CI 证据（只读核对）

- 仓库：ripotala2024/cnb-mcp-tunnel
- 主干 SHA：`758d4a9c9c137e2362bf4d3eb1d1576da3d4a867`
- 工作流：[Build and publish GHCR image #48180225703](https://github.com/Lingmiao-Agent-OS/cnb-mcp-tunnel/actions/runs/48180225703)
- [AMD64 job](https://github.com/Lingmiao-Agent-OS/cnb-mcp-tunnel/actions/runs/48180225703/job/147880882308)；[ARM64 job](https://github.com/Lingmiao-Agent-OS/cnb-mcp-tunnel/actions/runs/48180225703/job/147880882797)；[manifest job](https://github.com/Lingmiao-Agent-OS/cnb-mcp-tunnel/actions/runs/48180225703/job/147881291494)

## 日志观察值

| 架构 | 限额 | 工具数 | cgroup peak bytes | 结果 |
|---|---:|---:|---:|---|
| AMD64 | 256 MiB | 18 | 69005312 | PASS |
| AMD64 | 128 MiB | 18 | 68956160 | PASS |
| ARM64 | 256 MiB | 18 | 67731456 | PASS |
| ARM64 | 128 MiB | 18 | 67973120 | PASS |

双架构的原生 Git 工作区生命周期与官方 CLI 兼容性测试均有 PASS 日志。

## GHCR 发布摘要

- multiarch：`sha256:b3a6069bce2ef70670109aa392c99bb88a2fc6daf34d679bdc09acdc49b89fb0`
- amd64：`sha256:8ad40284bfd08aef87d1d5c0c89a8de7f922ad40cb7eb75779ebdca7ab01a8af`
- arm64：`sha256:798ca8888fb93f13650aa5ee81a983f67bebfb76c6aa2972483ec1cba12e54e3`

这些是读取已有 CI job 日志获得的证据，不是本轮触发的构建。Smoke 测试是禁网的独立 MCP 进程，不包括完整 Tunnel、真实 CNB API、代理、OpenAI 控制面及 K3s 生产负载；不构成 128 MiB 生产容量承诺。
