"use strict";
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { spawnSync, spawn } = require("node:child_process");

const APP_DIR = path.resolve(__dirname, "..");
const CFG_DIR = path.join(APP_DIR, "cfg");
const BIN_DIR = path.join(path.dirname(require.resolve("@aaaa1633/vless/install.js")), "bin");
const ARCHITECTURES = { x64: "amd64", arm64: "arm64" };
const ARCHITECTURE = ARCHITECTURES[process.arch];
const WARP_ENABLE = (process.env.WARP_ENABLE || "auto").trim().toLowerCase();

const CONFIG = {
  cpu: { maxProcs: 1, gc: 300, wgWorkers: 1, nice: 5 },
  network: {
    timeout: 8000,
    ipv4Checks: ["https://api4.ipify.org", "https://ipv4.icanhazip.com"],
    ipv6Checks: ["https://api6.ipify.org", "https://ipv6.icanhazip.com"]
  },
  warp: {
    enable: WARP_ENABLE,
    endpoint: {
      ipv4: "162.159.192.1",
      ipv6: "2606:4700:d0::a29f:c001"
    },
    dns: {
      ipv4: "1.1.1.1",
      ipv6: "2606:4700:4700::1111",
      serverName: "cloudflare-dns.com"
    }
  },
  paths: {
    home: APP_DIR,
    bin: BIN_DIR,
    cfg: CFG_DIR,
    singBox: path.join(BIN_DIR, `sing-box-linux-${ARCHITECTURE}`),
    wgcf: path.join(BIN_DIR, `wgcf-linux-${ARCHITECTURE}`),
    singBoxConfig: path.join(CFG_DIR, "sing-box-config.json"),
    nginxConfig: path.join(CFG_DIR, "nginx.conf"),
    account: path.join(CFG_DIR, "wgcf-account.toml"),
    profile: path.join(CFG_DIR, "wgcf-profile.conf")
  }
};

const Platform = {
  detect() {
    if (process.platform !== "linux") throw new Error("Only Linux is supported.");
    return {
      platform: process.platform,
      processArchitecture: process.arch,
      architecture: ARCHITECTURE
    };
  },
  ensureDirectories() {
    fs.mkdirSync(CONFIG.paths.cfg, { recursive: true, mode: 0o700 });
  }
};

const FileSystem = {
  exists(file) {
    return fs.existsSync(file);
  },
  writeAtomic(file, data, mode = 0o600) {
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(temp, data, { encoding: "utf8", mode, flag: "wx" });
      fs.renameSync(temp, file);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch {}
      throw error;
    }
  }
};

const HTTP = {
  async get(url, timeout = 30000) {
    const response = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(timeout),
      headers: {
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept": "text/plain, */*;q=0.9"
      }
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${url}`);
    return response;
  }
};

const Network = {
  async checkIP(urls, version) {
    for (const url of urls) {
      try {
        const response = await HTTP.get(url, CONFIG.network.timeout);
        const address = (await response.text()).trim();
        if (net.isIP(address) === version) return address;
      } catch {}
    }
    return null;
  },
  async detect() {
    console.log("[VLESS] 正在检测公网网络及 CPU 架构...");
    const [ipv4, ipv6, platform] = await Promise.all([
      this.checkIP(CONFIG.network.ipv4Checks, 4),
      this.checkIP(CONFIG.network.ipv6Checks, 6),
      Promise.resolve().then(() => Platform.detect())
    ]);
    console.log(`[VLESS] CPU 架构: ${platform.architecture} (${platform.processArchitecture})`);
    console.log(`[VLESS] IPv4: ${ipv4 || "不可用"}`);
    console.log(`[VLESS] IPv6: ${ipv6 || "不可用"}`);
    if (!ipv4 && !ipv6) throw new Error("IPv4 和 IPv6 均不可用，无法启动服务");
    const result = {
      ipv4,
      ipv6,
      ipv4Available: Boolean(ipv4),
      ipv6Available: Boolean(ipv6),
      platform,
      warpFamilies: [],
      endpointFamily: null
    };
    this.resolveWarpPlan(result);
    this.logWarpPlan(result);
    return result;
  },
  resolveWarpPlan(network) {
    const mode = CONFIG.warp.enable;
    if (!["auto", "ipv4", "ipv6", "all"].includes(mode)) {
      throw new Error(`WARP_ENABLE 配置无效: ${mode}，允许值为 ipv4、ipv6、all；留空时使用 auto`);
    }
    if (mode === "all") {
      network.warpFamilies = ["ipv4", "ipv6"];
    } else if (mode === "ipv4") {
      network.warpFamilies = ["ipv4"];
      if (network.ipv4Available && !network.ipv6Available) {
        network.warpFamilies = ["ipv4", "ipv6"];
      }
    } else if (mode === "ipv6") {
      network.warpFamilies = ["ipv6"];
      if (network.ipv6Available && !network.ipv4Available) {
        network.warpFamilies = ["ipv4", "ipv6"];
      }
    } else if (network.ipv4Available && !network.ipv6Available) {
      network.warpFamilies = ["ipv6"];
    } else if (network.ipv6Available && !network.ipv4Available) {
      network.warpFamilies = ["ipv4"];
    }
    if (network.warpFamilies.length === 0) {
      network.endpointFamily = null;
      return;
    }
    network.endpointFamily = network.ipv4Available ? "ipv4" : "ipv6";
  },
  logWarpPlan(network) {
    if (network.warpFamilies.length === 0) {
      console.log("[VLESS] WARP: 未启用，双栈直连");
      return;
    }
    const targets = network.warpFamilies.map(family => family.toUpperCase()).join(" + ");
    console.log(`[VLESS] WARP: 已启用，代理目标 ${targets}`);
    console.log(`[VLESS] WireGuard Endpoint 使用 IPv${network.endpointFamily === "ipv4" ? "4" : "6"}`);
  }
};

const Installer = {
  ensureBinary(file, name) {
    if (!FileSystem.exists(file)) {
      throw new Error(`custom-vless 缺少 ${name} 二进制文件: ${file}`);
    }
    fs.chmodSync(file, 0o755);
  },
  ensureSingBox() {
    this.ensureBinary(CONFIG.paths.singBox, "sing-box");
  },
  ensureWgcf() {
    this.ensureBinary(CONFIG.paths.wgcf, "wgcf");
  }
};

const Process = {
  children: new Map(),
  shuttingDown: false,

  run(binary, args, cwd) {
    const result = spawnSync(binary, args, {
      cwd,
      stdio: "inherit",
      env: process.env
    });
    if (result.error) throw new Error(`Execute ${binary} error: ${result.error.message}`);
    if (result.signal) throw new Error(`${path.basename(binary)} terminated by ${result.signal}`);
    if (result.status !== 0) {
      throw new Error(`${path.basename(binary)} exited with status ${result.status}`);
    }
  },

  startManaged(binary, args, options, name) {
    const child = spawn(binary, args, options);
    this.children.set(child, name);

    child.on("error", error => {
      console.error(`[VLESS] ${name} 启动错误: ${error.message}`);
      this.stopAll(1);
    });

    child.on("exit", (code, signal) => {
      this.children.delete(child);
      if (this.shuttingDown) return;
      console.error(`[VLESS] ${name} 意外退出，状态码: ${code}, 信号: ${signal}`);
      this.stopAll(code ?? 1);
    });

    return child;
  },

  startSingBox() {
    const { singBox, singBoxConfig, home } = CONFIG.paths;
    this.run(singBox, ["check", "-c", singBoxConfig], home);
    return this.startManaged(singBox, ["run", "-c", singBoxConfig], {
      cwd: home,
      stdio: "inherit",
      env: {
        ...process.env,
        GOMAXPROCS: String(CONFIG.cpu.maxProcs),
        GOGC: String(CONFIG.cpu.gc),
        LC_ALL: "zh_CN.UTF-8"
      }
    }, "sing-box");
  },

  startNginx() {
    const { nginxConfig, home } = CONFIG.paths;
    this.run("/usr/sbin/nginx", ["-t", "-c", nginxConfig], home);
    return this.startManaged("/usr/sbin/nginx", [
      "-c", nginxConfig,
      "-g", "daemon off;"
    ], {
      cwd: home,
      stdio: "inherit",
      env: process.env
    }, "nginx");
  },

  startSSH() {
    return this.startManaged("/usr/sbin/sshd", ["-D", "-e"], {
      stdio: "inherit",
      env: process.env
    }, "sshd");
  },

  installShutdownHandlers() {
    process.on("SIGTERM", () => this.stopAll(0));
    process.on("SIGINT", () => this.stopAll(0));
  },

  stopAll(exitCode = 0) {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    process.exitCode = exitCode;

    console.log("\n[VLESS] 正在关闭所有服务...");

    for (const child of this.children.keys()) {
      try {
        child.kill("SIGTERM");
      } catch {}
    }

    const forceExit = setTimeout(() => {
      for (const child of this.children.keys()) {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
    }, 3000);

    forceExit.unref();
  }
};

const Warp = {
  run(args) {
    Process.run(CONFIG.paths.wgcf, args, CONFIG.paths.cfg);
  },
  ensureAccount() {
    if (FileSystem.exists(CONFIG.paths.account)) return;
    console.log("[VLESS] 正在注册 WARP 账号...");
    this.run(["register", "--accept-tos"]);
  },
  ensureProfile() {
    if (FileSystem.exists(CONFIG.paths.profile)) return;
    console.log("[VLESS] 正在生成 WARP 配置...");
    this.run(["generate", "--keepalive=25"]);
  },
  parseProfile() {
    const content = fs.readFileSync(CONFIG.paths.profile, "utf8");
    const sections = {};
    let currentSection = "";
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || line.startsWith(";")) continue;
      const sectionMatch = line.match(/^\[([^\]]+)\]$/);
      if (sectionMatch) {
        currentSection = sectionMatch[1].toLowerCase();
        sections[currentSection] ||= {};
        continue;
      }
      const separator = line.indexOf("=");
      if (separator < 0 || !currentSection) continue;
      const key = line.slice(0, separator).trim().toLowerCase();
      const value = line.slice(separator + 1).trim();
      sections[currentSection][key] = value;
    }
    const iface = sections.interface || {};
    const peer = sections.peer || {};
    const addresses = (iface.address || "").split(",").map(value => value.trim()).filter(Boolean);
    const allowedIPs = (peer.allowedips || "").split(",").map(value => value.trim()).filter(Boolean);
    const endpointMatch = (peer.endpoint || "").match(/^(?:\[([^\]]+)\]|(.+)):(\d+)$/);
    let reserved = [0, 0, 0];
    if (peer.reserved) {
      const parsed = peer.reserved.split(",").map(value => Number.parseInt(value.trim(), 10));
      if (parsed.length === 3 && parsed.every(value => Number.isInteger(value) && value >= 0 && value <= 255)) {
        reserved = parsed;
      }
    }
    const profile = {
      privateKey: iface.privatekey,
      publicKey: peer.publickey,
      addresses,
      allowedIPs,
      port: endpointMatch ? Number.parseInt(endpointMatch[3], 10) : 0,
      mtu: Number.parseInt(iface.mtu || "1280", 10),
      keepalive: Number.parseInt(peer.persistentkeepalive || "25", 10),
      reserved,
      presharedKey: peer.presharedkey || ""
    };
    if (!profile.privateKey || !profile.publicKey || !profile.port || !profile.addresses.length) {
      throw new Error("WARP 配置不完整，请检查 wgcf-profile.conf");
    }
    if (!Number.isInteger(profile.mtu) || profile.mtu < 576 || profile.mtu > 65535) {
      throw new Error("WARP MTU 配置无效");
    }
    if (profile.addresses.some(address => !net.isIP(address.split("/")[0]))) {
      throw new Error("WARP 接口地址无效");
    }
    if (!profile.allowedIPs.includes("0.0.0.0/0") || !profile.allowedIPs.includes("::/0")) {
      throw new Error("WARP AllowedIPs 缺少 0.0.0.0/0 或 ::/0");
    }
    return profile;
  },
  async initialize() {
    Installer.ensureWgcf();
    this.ensureAccount();
    this.ensureProfile();
    return this.parseProfile();
  }
};

const SingBoxConfig = {
  buildDns(network) {
    const useIPv4 = network.ipv4Available;
    return {
      servers: [{
        type: "tls",
        tag: "cloudflare-dns",
        server: useIPv4 ? CONFIG.warp.dns.ipv4 : CONFIG.warp.dns.ipv6,
        server_port: 853,
        tls: {
          enabled: true,
          server_name: CONFIG.warp.dns.serverName
        }
      }],
      strategy: useIPv4 ? "prefer_ipv4" : "prefer_ipv6"
    };
  },
  buildInbound(settings) {
    return {
      type: "vless",
      tag: "vless-in",
      listen: "127.0.0.1",
      listen_port: settings.port,
      users: [{ uuid: settings.uuid }],
      transport: {
        type: "ws",
        path: "/"
      }
    };
  },
  buildOutbounds() {
    return [{ type: "direct", tag: "direct" }];
  },
  buildRuleSets() {
    return [
      {
        tag: "geosite-google-gemini",
        type: "remote",
        format: "binary",
        url: "https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-google-gemini.srs",
        http_client: "rule-set-direct",
        update_interval: "1d"
      },
      {
        tag: "geosite-google",
        type: "remote",
        format: "binary",
        url: "https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-google.srs",
        http_client: "rule-set-direct",
        update_interval: "1d"
      }
    ];
  },
  buildRules(warpFamilies) {
    if (CONFIG.warp.enable === "all") {
      return [
        { action: "resolve" },
        {
          ip_cidr: ["0.0.0.0/0", "::/0"],
          action: "route",
          outbound: "warp"
        }
      ];
    }
    const rules = [
      {
        rule_set: ["geosite-google-gemini", "geosite-google"],
        action: "route",
        outbound: "direct"
      },
      { action: "resolve" },
      { ip_is_private: true, action: "route", outbound: "direct" }
    ];
    if (warpFamilies.includes("ipv4")) {
      rules.push({
        ip_cidr: ["0.0.0.0/0"],
        action: "route",
        outbound: "warp"
      });
    }
    if (warpFamilies.includes("ipv6")) {
      rules.push({
        ip_cidr: ["::/0"],
        action: "route",
        outbound: "warp"
      });
    }
    return rules;
  },
  buildWarpEndpoint(profile, network) {
    const endpointFamily = network.endpointFamily;
    const endpointAddress = CONFIG.warp.endpoint[endpointFamily];
    if (!endpointAddress) {
      throw new Error(`不支持的 WireGuard Endpoint 协议族: ${endpointFamily}`);
    }
    console.log(`[VLESS] WireGuard Endpoint: ${endpointAddress}:${profile.port}`);
    console.log(`[VLESS] WireGuard AllowedIPs: ${profile.allowedIPs.join(", ")}`);
    return {
      type: "wireguard",
      tag: "warp",
      system: false,
      workers: CONFIG.cpu.wgWorkers,
      mtu: profile.mtu,
      address: profile.addresses,
      private_key: profile.privateKey,
      peers: [{
        address: endpointAddress,
        port: profile.port,
        public_key: profile.publicKey,
        allowed_ips: profile.allowedIPs,
        persistent_keepalive_interval: profile.keepalive,
        reserved: profile.reserved,
        ...(profile.presharedKey ? { pre_shared_key: profile.presharedKey } : {})
      }]
    };
  },
  build({ settings, network, warp }) {
    const useRuleSets = CONFIG.warp.enable !== "all";
    const config = {
      log: {
        level: "warn",
        timestamp: true
      },
      dns: this.buildDns(network),
      inbounds: [this.buildInbound(settings)],
      outbounds: this.buildOutbounds(),
      route: {
        auto_detect_interface: true,
        rules: this.buildRules(network.warpFamilies),
        final: "direct",
        ...(useRuleSets ? { rule_set: this.buildRuleSets() } : {})
      }
    };
    if (useRuleSets) {
      config.http_clients = [{ tag: "rule-set-direct" }];
    }
    if (network.warpFamilies.length > 0) {
      if (!warp) throw new Error("需要启用 WARP，但没有提供 WireGuard 配置");
      config.endpoints = [this.buildWarpEndpoint(warp, network)];
    }
    return config;
  },
  ensure(options) {
    const config = this.build(options);
    FileSystem.writeAtomic(CONFIG.paths.singBoxConfig, JSON.stringify(config, null, 2), 0o600);
    console.log("[VLESS] sing-box 配置已更新");
  }
};

const NginxConfig = {
  build(port, singBoxPort, network) {
    const dnsAddress = network.ipv4Available
      ? CONFIG.warp.dns.ipv4
      : `[${CONFIG.warp.dns.ipv6}]`;

    return `
worker_processes auto;
pid /run/nginx/nginx.pid;
error_log stderr warn;

events {
    worker_connections 1024;
}

http {
    include /etc/nginx/mime.types;
    default_type application/octet-stream;

    access_log /dev/stdout;

    map $http_upgrade $connection_upgrade {
        default upgrade;
        '' close;
    }

    server {
        listen 0.0.0.0:${port};
        server_name _;

        location = /dns-query {
            proxy_pass https://${dnsAddress}/dns-query;
            proxy_http_version 1.1;

            proxy_ssl_server_name on;
            proxy_ssl_name ${CONFIG.warp.dns.serverName};
            proxy_ssl_verify on;
            proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;

            proxy_set_header Host ${CONFIG.warp.dns.serverName};
            proxy_set_header X-Real-IP $remote_addr;
            proxy_set_header Connection "";

            proxy_request_buffering off;
        }

        location / {
            proxy_pass http://127.0.0.1:${singBoxPort};
            proxy_http_version 1.1;

            proxy_set_header Upgrade $http_upgrade;
            proxy_set_header Connection $connection_upgrade;
            proxy_set_header Host $host;
            proxy_set_header X-Real-IP $remote_addr;
            proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
            proxy_set_header X-Forwarded-Proto $http_x_forwarded_proto;
        }
    }
}
`.trimStart();
  },
  ensure(port, singBoxPort, network) {
    FileSystem.writeAtomic(
      CONFIG.paths.nginxConfig,
      this.build(port, singBoxPort, network),
      0o644
    );
    console.log("[VLESS] Nginx 配置已更新");
  }
};

function readPort(name, fallback) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${name} 环境变量无效`);
  }
  return value;
}

function readSettings() {
  const port = readPort("SINGBOX_PORT", 10000);
  const uuid = (process.env.UUID || "").trim();
  if (!uuid) throw new Error(".env 中未配置 UUID");
  return { port, uuid };
}

function configureSSH() {
  const password = process.env.ROOT_PASSWORD;
  if (!password) throw new Error("请设置 ROOT_PASSWORD 环境变量");

  const result = spawnSync("chpasswd", [], {
    input: `root:${password}\n`,
    encoding: "utf8",
    stdio: ["pipe", "inherit", "inherit"]
  });

  if (result.error) throw new Error(`设置 SSH 密码失败: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`设置 SSH 密码失败，状态码: ${result.status}`);
  console.log("[VLESS] SSH 密码已设置");
}

async function main() {
  if (!ARCHITECTURE) throw new Error(`Unsupported architecture: ${process.arch}`);

  const nginxPort = readPort("PORT", 8080);
  const settings = readSettings();

  if (nginxPort === settings.port) {
    throw new Error("PORT 和 SINGBOX_PORT 不能相同");
  }

  Platform.ensureDirectories();
  const network = await Network.detect();

  Installer.ensureSingBox();

  let warp = null;
  if (network.warpFamilies.length > 0) {
    console.log(`[VLESS] 正在初始化 WARP，代理目标: ${network.warpFamilies.map(value => value.toUpperCase()).join(" + ")}`);
    warp = await Warp.initialize();
  }

  SingBoxConfig.ensure({ settings, network, warp });
  NginxConfig.ensure(nginxPort, settings.port, network);

  console.log("----------------------------------------");
  console.log(`[VLESS] CPU 架构: ${network.platform.architecture}`);
  console.log(`[VLESS] IPv4: ${network.ipv4 || "不可用"}`);
  console.log(`[VLESS] IPv6: ${network.ipv6 || "不可用"}`);
  console.log(`[VLESS] WARP: ${network.warpFamilies.length
    ? `启用，代理 ${network.warpFamilies.map(value => value.toUpperCase()).join(" + ")}`
    : "禁用，双栈直连"}`);
  if (network.endpointFamily) {
    console.log(`[VLESS] WireGuard: IPv${network.endpointFamily === "ipv4" ? "4" : "6"} Endpoint`);
  }
  console.log(`[VLESS] Nginx HTTP: 0.0.0.0:${nginxPort}`);
  console.log(`[VLESS] DoH: /dns-query -> https://${dnsAddressForLog(network)}/dns-query`);
  console.log(`[VLESS] VLESS WebSocket: 127.0.0.1:${settings.port}`);
  console.log("[VLESS] SSH: 0.0.0.0:22");
  console.log("----------------------------------------");

  configureSSH();

  Process.installShutdownHandlers();
  Process.startSSH();
  Process.startNginx();
  Process.startSingBox();
}

function dnsAddressForLog(network) {
  return network.ipv4Available
    ? CONFIG.warp.dns.ipv4
    : `[${CONFIG.warp.dns.ipv6}]`;
}

main().catch(error => {
  console.error(`[VLESS] 启动失败: ${error.message}`);
  Process.stopAll(1);
});

