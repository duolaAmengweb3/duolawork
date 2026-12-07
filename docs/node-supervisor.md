# 执行节点启用受监督升级

节点需要 Node.js 24 或更新版本。当前发布产物中的 `dist/node-runner/index.mjs` 是完整运行包，`manifest.json` 仅由控制端读取，`supervisor.mjs` 是节点上的独立启动器。升级包由受信任的控制端分发，一次性链接 90 秒内有效，还需要该节点自己的认证。节点只接收和运行通过大小及 SHA-256 校验的单文件包。

## 现有用户级 systemd 节点

1. 用服务所属账号执行 `systemctl --user cat duolawork-desktop-node.service`，确认当前 Node.js 路径和 `--config` 指向的文件。先确认没有活跃回合，再操作已批准更新的服务。
2. 在现有服务目录（通常为 `~/.local/share/duolawork-desktop-node`）下建独立的 `supervised` 目录，将同一次构建的 `index.mjs` 和 `supervisor.mjs` 放入该目录。保留现有入口、节点配置、回执 outbox 和工作区。
3. 用 `systemctl --user edit duolawork-desktop-node.service` 覆盖下面几项。替换示例里的 Node.js 路径和配置文件名，保留原服务其他环境和工作目录。服务按 ControlGroup 停止，退出时由 systemd 回收监督器和子进程。

```ini
[Service]
ExecStart=
ExecStart=/path/to/node %h/.local/share/duolawork-desktop-node/supervised/supervisor.mjs --config %h/.local/share/duolawork-desktop-node/node.json
KillMode=control-group
Restart=always
RestartSec=2
```

4. 执行 `systemctl --user daemon-reload` 和 `systemctl --user restart duolawork-desktop-node.service`。确认「成员与用量」中节点在线、显示主机名和 commit，并用一次普通对话验证回程。之后可在控制端发布不同 commit 后发起「一键更新」。

下载校验后，节点等所有已开始的回合完成再换进程。候选版本在 30 秒观察窗内完成协议握手并保持存活，随后写入配置旁 `node-upgrades/current.json`。超时、握手失败或候选进程退出时，监督器从上一版入口重拉，并在重新连接时回报「已回滚」。

如需撤销首次接入监督器，移除本次添加的 systemd drop-in，重新加载并启动原入口。若此前已有其他 drop-in，只删除本次更改。保留节点配置及 outbox。

## 通过 SSH 接入的 Antigravity 账号

执行节点用 SSH 调用另一个系统账号中的 Antigravity 时，可启用该账号的额度查询。将 `scripts/agy-ssh-command.sh` 安装为由管理员维护的固定命令，保留专用 SSH 公钥原有的限制选项。固定命令的参数依次为工作目录、`agy` 路径、共用的账号配置参数、`--` 和原来的 ACP 参数。

```text
command="/usr/local/libexec/duolawork/agy-ssh-command /path/to/workspace /usr/local/bin/agy -- acp"
```

在节点中为对应成员的 `config` 设置 `"agyQuotaTransport": "ssh-forced-command"`。保留 `command` 和 `args` 中现有的 SSH 路由，`args` 以 SSH 目的地结尾。重新加载节点配置后，分别验收 ACP 握手和该成员 `/api/v2/members/<memberId>/quota?refresh=1` 返回的额度。对话、用量和积分查询应使用同一系统账号及同一份账号配置。
