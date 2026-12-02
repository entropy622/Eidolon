# NapCat Docker (OneBot v11) 共享 QQ 网关部署指南

通过 Docker 运行历史稳定版 `lmq8267/napcat:v4.18.38`（内置官方 Linux QQNT，**无需外部签名服务器、无需云端 Auth Token、完全不污染本机大号 QQ**）。

部署在你的 **Google Cloud (GCP) Linux 虚拟机**上后，既可以供你 Windows 开发机上的 Eidolon 远程连接，也可以供未来部署在服务器上的 Eidolon 共用。

---

## 一、在 Google Cloud 创建一台轻量 Linux 服务器（约 1 分钟）

1. 打开 [Google Cloud Compute Engine 实例页面](https://console.cloud.google.com/compute/instances)，点 **创建实例（Create Instance）**：
   - **名称**：`eidolon-qq`
   - **区域**：推荐 **`asia-east1`（台湾）** 或 **`asia-northeast1`（东京）**（连国内和 QQ 延迟最低）
   - **机型**：**`e2-small`**（2 vCPU / 2 GB 内存，跑 Linux QQ + NapCat + Eidolon 非常轻松）
   - **启动磁盘**：**Ubuntu 24.04 LTS**，20 GB 标准永久磁盘
2. 点开左侧 **VPC 网络 → 防火墙 → 创建防火墙规则**，放行 OneBot WebSocket 端口：
   - **流量方向**：入站（Ingress）
   - **目标**：网络中的所有实例（或打标签 `eidolon-qq`）
   - **来源 IPv4 范围**：建议只填你的本机出口 IP（如 `113.108.77.66/32`），或 `0.0.0.0/0`（此时务必在 NapCat 里配置强 `Access Token`！）
   - **协议和端口**：勾选 **TCP**，填 **`3001`**

---

## 二、在 GCP 虚拟机里一键启动 NapCat

在 GCP 控制台点实例右侧的 **SSH** 按钮进入终端，依次执行：

```bash
git clone https://github.com/entropy622/Eidolon.git
cd Eidolon/deploy/napcat
chmod +x setup-linux.sh
./setup-linux.sh
```

脚本会自动安装 Docker、生成随机高强度 `ONEBOT_TOKEN` 并启动 `eidolon-napcat` 容器。

---

## 三、扫码登录 QQ 小号并开启 3001 WebSocket

1. 查看 NapCat 容器日志获取 WebUI 登录令牌（也可以直接在日志里扫二维码）：
   ```bash
   sudo docker logs -n 50 eidolon-napcat
   ```
2. 在你的 Windows 电脑命令行运行 SSH 端口转发（不要把 6099 管理后台直接暴露到公网）：
   ```powershell
   ssh -L 6099:127.0.0.1:6099 <你的GCP用户名>@<GCP公网IP>
   ```
   *(若使用 GCP 网页版 SSH，也可在 WebUI 临时配置完即刻关闭外网 6099 端口。)*
3. 浏览器打开 `http://127.0.0.1:6099/webui`，输入日志里的 WebUI Token：
   - 用你刚注册的 **QQ 小号** 扫码登录；
   - 进入 **网络配置 → 新建 → WebSocket 服务器**：
     - 名称：`Eidolon`
     - Host：`0.0.0.0`
     - Port：`3001`
     - Token：填入 `setup-linux.sh` 生成的 `ONEBOT_TOKEN`
     - 勾选 **启用** 并保存。

---

## 四、在 Windows 的 Eidolon 中连接

打开 Eidolon → **「世界与QQ」** → **「OneBot v11」**：
- **WebSocket 地址**：`ws://<GCP公网IP>:3001`
- **Access Token**：填入刚才那串 `ONEBOT_TOKEN`
- 点击 **「保存并连接 QQ」**，右上角变绿即大功告成！
