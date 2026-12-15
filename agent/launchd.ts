import { homedir } from "node:os";
import { mkdir, rm } from "node:fs/promises";

export interface Service {
  name: string;
  command: string;
  cwd: string;
  env: Record<string, string>;
  keepAlive: boolean;
  autostart: boolean;
}

export interface ServiceStatus {
  loaded: boolean;
  state: string;
  pid?: number;
  lastExitCode?: string;
  runs?: number;
}

const UID = process.getuid!();
const DOMAIN = `gui/${UID}`;
const LABEL_PREFIX = "com.mac-admin.";

export const DATA_DIR = `${homedir()}/Library/Application Support/mac-admin`;
export const PLIST_DIR = `${DATA_DIR}/launchd`;
export const LOG_DIR = `${homedir()}/Library/Logs/mac-admin`;

export const label = (_name: string) => `${LABEL_PREFIX}${_name}`;
export const plistPath = (_name: string) => `${PLIST_DIR}/${label(_name)}.plist`;
export const logPath = (_name: string) => `${LOG_DIR}/${_name}.log`;
const target = (_name: string) => `${DOMAIN}/${label(_name)}`;

async function launchctl(..._args: string[]): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn(["launchctl", ..._args], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out: out + err };
}

async function launchctlOrThrow(..._args: string[]): Promise<void> {
  const { code, out } = await launchctl(..._args);
  if (code !== 0) throw new Error(`launchctl ${_args[0]} failed (${code}): ${out.trim()}`);
}

const xml = (_s: string) =>
  _s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function renderPlist(_service: Service, _path: string): string {
  const env = { PATH: _path, PYTHONUNBUFFERED: "1", ..._service.env };
  const envXml = Object.entries(env)
    .map(([_k, _v]) => `\t\t<key>${xml(_k)}</key>\n\t\t<string>${xml(_v)}</string>`)
    .join("\n");
  const log = xml(logPath(_service.name));

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${label(_service.name)}</string>
\t<key>ProgramArguments</key>
\t<array>
\t\t<string>/bin/bash</string>
\t\t<string>-c</string>
\t\t<string>${xml(_service.command)}</string>
\t</array>
\t<key>WorkingDirectory</key>
\t<string>${xml(_service.cwd)}</string>
\t<key>EnvironmentVariables</key>
\t<dict>
${envXml}
\t</dict>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>KeepAlive</key>
\t<${_service.keepAlive}/>
\t<key>ThrottleInterval</key>
\t<integer>10</integer>
\t<key>ProcessType</key>
\t<string>Interactive</string>
\t<key>StandardOutPath</key>
\t<string>${log}</string>
\t<key>StandardErrorPath</key>
\t<string>${log}</string>
</dict>
</plist>
`;
}

export async function writePlist(_service: Service, _path: string): Promise<void> {
  await mkdir(PLIST_DIR, { recursive: true });
  await mkdir(LOG_DIR, { recursive: true });
  const file = plistPath(_service.name);
  await Bun.write(file, renderPlist(_service, _path));
  const lint = Bun.spawnSync(["plutil", "-lint", file]);
  if (lint.exitCode !== 0) throw new Error(`Invalid plist: ${lint.stdout.toString()}`);
}

export async function removePlist(_name: string): Promise<void> {
  await rm(plistPath(_name), { force: true });
}

export async function status(_name: string): Promise<ServiceStatus> {
  const { code, out } = await launchctl("print", target(_name));
  if (code !== 0) return { loaded: false, state: "stopped" };

  const field = (_key: string) => out.match(new RegExp(`^\\t${_key} = (.*)$`, "m"))?.[1];
  const pid = field("pid");
  const runs = field("runs");
  return {
    loaded: true,
    state: field("state") ?? "unknown",
    ...(pid ? { pid: Number(pid) } : {}),
    ...(runs ? { runs: Number(runs) } : {}),
    lastExitCode: field("last exit code"),
  };
}

async function waitUnloaded(_name: string): Promise<void> {
  for (let i = 0; i < 50; i++) {
    if (!(await status(_name)).loaded) return;
    await Bun.sleep(100);
  }
  throw new Error(`${label(_name)} did not unload in time`);
}

export async function start(_name: string): Promise<void> {
  if ((await status(_name)).loaded) return launchctlOrThrow("kickstart", target(_name));
  await launchctlOrThrow("bootstrap", DOMAIN, plistPath(_name));
}

// bootout instead of kill: with KeepAlive, launchd would respawn a killed process.
export async function stop(_name: string): Promise<void> {
  if (!(await status(_name)).loaded) return;
  await launchctlOrThrow("bootout", target(_name));
  await waitUnloaded(_name);
}

export async function restart(_name: string): Promise<void> {
  if ((await status(_name)).loaded) return launchctlOrThrow("kickstart", "-k", target(_name));
  await start(_name);
}

export async function reload(_name: string): Promise<void> {
  await stop(_name);
  await start(_name);
}
