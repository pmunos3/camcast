/**
 * Autostart integration:
 *  - Linux:   systemd *user* service (~/.config/systemd/user/camcast.service)
 *  - macOS:   LaunchAgent (~/.Library/LaunchAgents/dev.camcast.plist)
 *  - Windows: a .bat in the Startup folder (start /min keeps it out of the way)
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";

export function currentLaunchCommand(): string[] {
  const bun = (globalThis as Record<string, unknown>).Bun as { embeddedFiles?: unknown } | undefined;
  if (bun?.embeddedFiles) return [process.execPath]; // compiled single binary
  // dev mode: re-invoke through the bun runtime
  const repoRoot = dirname(dirname(import.meta.path));
  return [process.execPath, join(repoRoot, "src", "cli.ts")];
}

function shellQuote(s: string): string {
  return /[\s"']/ .test(s) ? `"${s.replace(/(["\\$`])/g, "\\$1")}"` : s;
}

function systemdUnitPath(): string {
  return join(homedir(), ".config", "systemd", "user", "camcast.service");
}

function windowsStartupBat(): string {
  const appdata = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
  return join(appdata, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "camcast.bat");
}

function macLaunchAgentPath(): string {
  return join(homedir(), "Library", "LaunchAgents", "dev.camcast.plist");
}

function run(cmd: string, args: string[]): { code: number; out: string } {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  return { code: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

export function autostart(action: string): number {
  switch (action) {
    case "install": return autostartInstall();
    case "remove": return autostartRemove();
    case "status": return autostartStatus();
    default:
      console.error(`usage: camcast autostart <install|remove|status> (got "${action}")`);
      return 2;
  }
}

function autostartInstall(): number {
  const cmd = currentLaunchCommand();
  if (process.platform === "linux") {
    const path = systemdUnitPath();
    mkdirSync(dirname(path), { recursive: true });
    const execStart = cmd.map(shellQuote).join(" ");
    writeFileSync(path, `[Unit]
Description=camcast — USB camera to IP webcam server
After=network.target

[Service]
Type=simple
ExecStart=${execStart} run
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
`);
    console.log(`wrote ${path}`);
    let r = run("systemctl", ["--user", "daemon-reload"]);
    if (r.code !== 0) { console.error(`systemctl daemon-reload failed: ${r.out}`); return 1; }
    r = run("systemctl", ["--user", "enable", "--now", "camcast.service"]);
    if (r.code !== 0) { console.error(`enable --now failed: ${r.out}`); return 1; }
    console.log("camcast.service enabled and started (systemd user session)");
    console.log(`  logs: journalctl --user -u camcast.service -f`);
    return 0;
  }
  if (process.platform === "win32") {
    const path = windowsStartupBat();
    mkdirSync(dirname(path), { recursive: true });
    const exe = cmd.map((c) => (c.includes(" ") ? `"${c}"` : c)).join(" ");
    writeFileSync(path, `@echo off\r\nstart "" /min ${exe} run\r\n`);
    console.log(`wrote ${path}`);
    console.log("camcast will start (minimized) at next login");
    return 0;
  }
  if (process.platform === "darwin") {
    const path = macLaunchAgentPath();
    mkdirSync(dirname(path), { recursive: true });
    const argsXml = cmd.map((c) => `    <string>${c.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</string>`).join("\n");
    writeFileSync(path, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.camcast</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
    <string>run</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>${join(homedir(), "Library", "Logs", "camcast.log")}</string>
  <key>StandardErrorPath</key><string>${join(homedir(), "Library", "Logs", "camcast.log")}</string>
</dict>
</plist>
`);
    const uid = process.getuid?.() ?? 501;
    run("launchctl", ["bootout", `gui/${uid}/dev.camcast`]);
    const r = run("launchctl", ["bootstrap", `gui/${uid}`, path]);
    if (r.code !== 0) { console.error(`launchctl bootstrap failed: ${r.out}`); return 1; }
    console.log(`wrote ${path} and loaded it`);
    return 0;
  }
  console.error(`autostart install not implemented for ${process.platform}`);
  return 1;
}

function autostartRemove(): number {
  if (process.platform === "linux") {
    const path = systemdUnitPath();
    if (!existsSync(path)) { console.log("nothing to remove"); return 0; }
    run("systemctl", ["--user", "disable", "--now", "camcast.service"]);
    rmSync(path);
    run("systemctl", ["--user", "daemon-reload"]);
    console.log(`removed ${path}`);
    return 0;
  }
  if (process.platform === "win32") {
    const path = windowsStartupBat();
    if (!existsSync(path)) { console.log("nothing to remove"); return 0; }
    rmSync(path);
    console.log(`removed ${path}`);
    return 0;
  }
  if (process.platform === "darwin") {
    const path = macLaunchAgentPath();
    const uid = process.getuid?.() ?? 501;
    run("launchctl", ["bootout", `gui/${uid}/dev.camcast`]);
    if (existsSync(path)) rmSync(path);
    console.log(`removed ${path}`);
    return 0;
  }
  return 1;
}

function autostartStatus(): number {
  if (process.platform === "linux") {
    const path = systemdUnitPath();
    const enabled = run("systemctl", ["--user", "is-enabled", "camcast.service"]);
    const active = run("systemctl", ["--user", "is-active", "camcast.service"]);
    console.log(`unit file:  ${path} ${existsSync(path) ? "(exists)" : "(missing)"}`);
    console.log(`enabled:    ${enabled.out || "unknown"}`);
    console.log(`active:     ${active.out || "unknown"}`);
    return 0;
  }
  if (process.platform === "win32") {
    const path = windowsStartupBat();
    console.log(`startup bat: ${path} ${existsSync(path) ? "(exists)" : "(missing)"}`);
    return 0;
  }
  if (process.platform === "darwin") {
    const path = macLaunchAgentPath();
    console.log(`launch agent: ${path} ${existsSync(path) ? "(exists)" : "(missing)"}`);
    return 0;
  }
  return 1;
}

export { readFileSync };