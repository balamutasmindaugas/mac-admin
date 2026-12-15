const svc = { list: [], editing: null, portCheck: { timer: null, seq: 0 }, log: { name: null, offset: null, timer: null } };
const serviceDialog = $("#service-dialog");
const serviceForm = $("#service-form");
const logDialog = $("#log-dialog");
const LOG_MAX_CHARS = 200_000;
const PORT_RE = /^\d{1,5}$/;

const svcPath = (_name, _suffix = "") => `services/${encodeURIComponent(_name)}${_suffix}`;

function describe(_status) {
  if (_status.state === "running") return { text: "Running", detail: `pid ${_status.pid}`, led: "up", failing: false };
  if (!_status.loaded) return { text: "Stopped", led: "", failing: false };
  const code = _status.lastExitCode ?? "";
  if (code === "0") return { text: "Finished", led: "idle", failing: false };
  if (code === "(never exited)") return { text: "Starting", led: "idle", failing: false };
  return { text: `Exited with ${code}`, led: "down", failing: true };
}

function renderServices() {
  const body = $("#services");
  body.replaceChildren();
  const described = svc.list.map((_s) => describe(_s.status));
  setCount("#count-running", svc.list.filter((_s) => _s.status.state === "running").length);
  setCount("#count-failing", described.filter((_d) => _d.failing).length);
  setCount("#tab-count-services", svc.list.length);

  svc.list.forEach((service, _i) => {
    const { text, detail, led } = described[_i];
    const running = service.status.state === "running";
    const kind = service.keepAlive ? "" : " (one-shot)";

    body.append(el("tr", {},
      el("td", {}, el("span", { className: `led ${led}` })),
      el("td", { className: "name" }, el("strong", { textContent: service.name + kind }), el("small", { textContent: service.cwd.replace(/^\/Users\/[^/]+/, "~") + (service.port ? ` · :${service.port}` : "") })),
      el("td", { className: "state" }, text, detail ? el("small", { textContent: detail }) : null,
        service.portBusy ? el("small", { className: "port-busy", textContent: `port ${service.port} used by ${service.portBusy}` }) : null),
      el("td", { className: "mono cmd hide-sm", textContent: service.command, title: service.command }),
      el("td", { className: "actions" },
        running ? actionButton("Restart", () => serviceAction(service, "restart")) : actionButton(service.keepAlive ? "Start" : "Run", () => serviceAction(service, "start")),
        service.status.loaded ? actionButton("Stop", () => serviceAction(service, "stop")) : null,
        actionButton("Logs", () => openLog(service.name)),
        routeFor(service) ? actionButton("Edit route", () => openRouteDialog(routeFor(service))) : actionButton("Add route", () => addRouteForService(service)),
        actionButton("Edit", () => openServiceDialog(service)),
        actionButton("Delete", () => deleteService(service), true),
      ),
    ));
  });

  if (!svc.list.length) {
    body.append(emptyRow(5, "No services yet. Add a script or server to run it on this Mac.",
      el("button", { textContent: "Add service", onclick: () => openServiceDialog() })));
  }
}

async function refreshServices() {
  try {
    svc.list = await api("GET", "services");
    renderServices();
  } catch (e) {
    $("#services").replaceChildren(emptyRow(5, e.message));
  }
}

async function runService(_task) {
  showError();
  try {
    await _task();
    await refreshServices();
    return true;
  } catch (e) {
    showError(e.message);
    return false;
  }
}

function serviceAction(_service, _verb) {
  runService(() => api("POST", svcPath(_service.name, `/${_verb}`)));
  if (_verb !== "stop") openLog(_service.name);
}

function routeFor(_service) {
  return routes.list.find((_r) => _r.name === _service.name);
}

// A set PORT also fills the Host header: apps bound to localhost often reject other Host values (Deployer 403s).
async function addRouteForService(_service) {
  await openRouteDialog(null, _service.name);
  const { upstream, hostHeader } = routeForm.elements;
  const listening = routes.suggestions.find((_s) => _s.kind === "service" && _s.source === _service.name)?.upstream;
  const target = _service.port ? `host.docker.internal:${_service.port}` : listening;
  if (_service.port && !hostHeader.value) hostHeader.value = `localhost:${_service.port}`;
  if (target && !upstream.value) upstream.value = target;
  else if (!upstream.value) upstream.focus();
}

function deleteService(_service) {
  if (!confirm(`Delete ${_service.name}? It will be stopped first.`)) return;
  if (svc.log.name === _service.name) logDialog.close();
  runService(() => api("DELETE", svcPath(_service.name)));
}

function parseEnv(_text) {
  const env = {};
  for (const line of _text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 1) throw new Error(`Environment line needs KEY=VALUE: ${trimmed}`);
    env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1);
  }
  return env;
}

function openServiceDialog(_service) {
  const fields = serviceForm.elements;
  serviceForm.reset();
  svc.editing = _service?.name ?? null;
  fields["name"].disabled = Boolean(_service);
  if (_service) {
    fields["name"].value = _service.name;
    fields["command"].value = _service.command;
    fields["cwd"].value = _service.cwd;
    const { PORT, ...env } = _service.env;
    fields["port"].value = PORT ?? "";
    fields["env"].value = Object.entries(env).map(([_k, _v]) => `${_k}=${_v}`).join("\n");
    fields["keepAlive"].checked = _service.keepAlive;
    fields["autostart"].checked = _service.autostart;
  }
  $("#service-title").textContent = _service ? `Edit ${_service.name}` : "Add service";
  $("#service-submit").textContent = _service ? "Save service" : "Add service";
  serviceDialog.showModal();
  fields[_service ? "command" : "name"].focus();
  checkPort();
}

function setPortStatus(_tone, _text, _suggestion) {
  const box = $("#port-status");
  box.className = `port-status ${_tone}`;
  box.replaceChildren(_text, _suggestion
    ? el("button", { type: "button", className: "act", textContent: `Use ${_suggestion}`, onclick: () => usePort(_suggestion) })
    : null);
}

function usePort(_port) {
  serviceForm.elements["port"].value = _port;
  checkPort();
}

async function checkPort() {
  const value = serviceForm.elements["port"].value.trim();
  const seq = ++svc.portCheck.seq;
  if (value && (!PORT_RE.test(value) || +value < 1 || +value > 65535)) return setPortStatus("bad", "Port must be 1-65535.");

  const query = new URLSearchParams({ service: svc.editing ?? "" });
  if (value) query.set("port", value);
  try {
    const report = await api("GET", `ports?${query}`);
    if (seq !== svc.portCheck.seq) return;
    if (!value) setPortStatus("", `Next free from 9100: ${report.suggestion}`, report.suggestion);
    else if (report.usedBy) setPortStatus("bad", `In use by ${report.usedBy}.`, report.suggestion);
    else setPortStatus("ok", report.own ? "In use by this service." : "Free.");
  } catch (e) {
    if (seq === svc.portCheck.seq) setPortStatus("bad", e.message);
  }
}

serviceForm.elements["port"].addEventListener("input", () => {
  clearTimeout(svc.portCheck.timer);
  svc.portCheck.timer = setTimeout(checkPort, 250);
});

serviceForm.addEventListener("submit", async (_e) => {
  _e.preventDefault();
  const data = new FormData(serviceForm);
  const port = String(data.get("port")).trim();
  let body;
  try {
    if (port && !PORT_RE.test(port)) throw new Error("Port must be 1-65535.");
    body = {
      name: svc.editing ?? data.get("name"),
      command: data.get("command"),
      cwd: data.get("cwd"),
      env: { ...parseEnv(data.get("env")), ...(port ? { PORT: port } : {}) },
      keepAlive: data.get("keepAlive") === "on",
      autostart: data.get("autostart") === "on",
    };
  } catch (e) {
    showError(e.message);
    return;
  }
  const ok = await runService(() =>
    svc.editing ? api("PUT", svcPath(svc.editing), body) : api("POST", "services", body),
  );
  if (ok) serviceDialog.close();
});

$("#add-service").addEventListener("click", () => openServiceDialog());

async function pollLog() {
  const { name, offset } = svc.log;
  if (!name) return;
  const pre = $("#log");
  try {
    const query = offset === null ? "" : `?offset=${offset}`;
    const chunk = await api("GET", svcPath(name, `/logs${query}`));
    if (svc.log.name !== name) return;
    const text = (chunk.reset ? "" : pre.textContent) + chunk.text;
    pre.textContent = text.length > LOG_MAX_CHARS ? text.slice(-LOG_MAX_CHARS) : text;
    svc.log.offset = chunk.offset;
    if ($("#log-follow").checked) pre.scrollTop = pre.scrollHeight;
  } catch (e) {
    pre.textContent = e.message;
  }
}

function openLog(_name) {
  if (svc.log.name !== _name) {
    svc.log = { ...svc.log, name: _name, offset: null };
    $("#log").textContent = "";
  }
  $("#log-title").textContent = `${_name} log`;
  if (!logDialog.open) logDialog.showModal();
  clearInterval(svc.log.timer);
  svc.log.timer = setInterval(pollLog, 2000);
  pollLog();
}

logDialog.addEventListener("close", () => {
  clearInterval(svc.log.timer);
  svc.log = { name: null, offset: null, timer: null };
});

$("#log-clear").addEventListener("click", async () => {
  if (!svc.log.name) return;
  try {
    await api("POST", svcPath(svc.log.name, "/logs/clear"));
    svc.log.offset = null;
    $("#log").textContent = "";
  } catch (e) {
    $("#log").textContent = e.message;
  }
});

async function init() {
  try {
    const data = await api("GET", "routes");
    app.zone = data.zone;
    app.hostIp = data.hostIp;
    routes.list = data.routes;
    renderPlate();
    renderRoutes();
    refreshRouteStatus();
  } catch (e) {
    showError(e.message);
  }
  refreshServices();
  setInterval(refreshServices, 5000);
  setInterval(refreshRouteStatus, 10000);
}

init();
