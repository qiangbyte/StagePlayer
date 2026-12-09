# Windows 代码签名与安装包发布

StagePlayer 使用 NSIS 安装包（`演出播放器_x.y.z_x64-setup.exe`）。未签名时，SmartScreen 会提示「未知发布者」。

## 1. 准备证书

任选其一：

- **EV / OV 代码签名证书**（DigiCert、Sectigo、GlobalSign 等）
- 组织内部 **自建 CA**（仅内网分发）

导出为 `.pfx`，并牢记密码。建议用环境变量保存，不要写进仓库：

```bat
set SP_CODE_SIGN_PFX=D:\certs\stageplayer.pfx
set SP_CODE_SIGN_PASSWORD=********
```

## 2. 签名安装包

打包完成后：

```bat
npm run build
npm run release:prep
```

用 `signtool`（Windows SDK）签名：

```bat
signtool sign /fd SHA256 /f "%SP_CODE_SIGN_PFX%" /p "%SP_CODE_SIGN_PASSWORD%" /tr http://timestamp.digicert.com /td SHA256 ^
  "release-upload\vX.Y.Z\stage-player-setup.exe"
```

也可同时签便携 `stage-player.exe`。

## 3. 与在线更新的关系

在线更新优先下载 `stage-player-setup.exe`，退出旧进程后启动安装向导。  
**签名后的安装包**能显著降低现场「被系统拦截 / 不敢点安装」的摩擦。

## 4. 回滚建议

- 安装目录旁保留上一版 `installers\`
- 用户数据在 `data\` / AppData，覆盖安装不删数据
