const routes = { list: [], status: {}, editing: null, suggestions: [], active: -1 };
const routeDialog = $("#route-dialog");
const routeForm = $("#route-form");
const upstreamInput = routeForm.elements["upstream"];
const suggestionList = $("#suggestions");

const routePath = (_name) => `routes/${encodeURIComponent(_name)}`;

function renderRoutes() {
  const body = $("#routes");
  body.replaceChildren();
  setCount("#count-routes", routes.list.filter((_r) => _r.enabled).length);
  setCount("#tab-count-routes", routes.list.length);

  for (const route of routes.list) {
    const up = routes.status[route.name];
    const led = up === undefined ? "" : up ? "up" : "down";
    const host = `${route.name}.${app.zone}`;

    body.append(el("tr", { className: route.enabled ? "" : "off" },
      el("td", {}, el("span", { className: `led ${route.enabled ? led : ""}`, title: up ? "Upstream answers" : "Upstream does not answer" })),
      el("td", {}, el("a", { href: `https://${host}`, target: "_blank", rel: "noopener", className: "mono", textContent: host })),
      el("td", { className: "mono", textContent: route.upstream }),
      el("td", { className: "hide-sm" },
        route.auth ? el("span", { className: "tag", textContent: "Login" }) : null,
        route.hostHeader ? el("span", { className: "tag mono", textContent: `Host ${route.hostHeader}` }) : null,
        route.enabled ? null : el("span", { className: "tag", textContent: "Off" }),
      ),
      el("td", { className: "actions" },
        actionButton(route.enabled ? "Turn off" : "Turn on", () => toggleRoute(route)),
        actionButton("Edit", () => openRouteDialog(route)),
        actionButton("Delete", () => deleteRoute(route), true),
      ),
    ));
  }

  if (!routes.list.length) {
    body.append(emptyRow(5, "No routes yet. Give a service or container its own address.",
      el("button", { textContent: "Add route", onclick: () => openRouteDialog() })));
  }
}

async function refreshRouteStatus() {
  try {
    routes.status = await api("GET", "status");
    renderRoutes();
  } catch {}
}

async function saveRoutes(_task) {
  showError();
  try {
    routes.list = await _task();
    renderRoutes();
    renderServices();
    refreshRouteStatus();
    return true;
  } catch (e) {
    showError(e.message);
    return false;
  }
}

function toggleRoute(_route) {
  saveRoutes(() => api("PUT", routePath(_route.name), { ..._route, enabled: !_route.enabled }));
}

function deleteRoute(_route) {
  if (!confirm(`Delete ${_route.name}.${app.zone}?`)) return;
  saveRoutes(() => api("DELETE", routePath(_route.name)));
}

function openRouteDialog(_route, _prefillName) {
  const fields = routeForm.elements;
  routeForm.reset();
  routes.editing = _route?.name ?? null;
  if (_prefillName) fields["name"].value = _prefillName;
  if (_route) {
    fields["name"].value = _route.name;
    fields["upstream"].value = _route.upstream;
    fields["hostHeader"].value = _route.hostHeader ?? "";
    fields["auth"].checked = _route.auth;
    fields["enabled"].checked = _route.enabled;
  }
  $("#route-title").textContent = _route ? `Edit ${_route.name}.${app.zone}` : "Add route";
  $("#route-submit").textContent = _route ? "Save route" : "Add route";
  routeDialog.showModal();
  fields["name"].focus();
  return loadSuggestions();
}

routeForm.addEventListener("submit", async (_e) => {
  _e.preventDefault();
  const data = new FormData(routeForm);
  const body = {
    name: data.get("name"),
    upstream: data.get("upstream"),
    hostHeader: data.get("hostHeader"),
    auth: data.get("auth") === "on",
    enabled: data.get("enabled") === "on",
  };
  const ok = await saveRoutes(() =>
    routes.editing ? api("PUT", routePath(routes.editing), body) : api("POST", "routes", body),
  );
  if (ok) routeDialog.close();
});

$("#add-route").addEventListener("click", () => openRouteDialog());

const GROUPS = [
  ["typed", "Port on this Mac"],
  ["network", "Containers on the mac-admin network"],
  ["published", "Containers with published ports"],
  ["service", "Services on this Mac"],
  ["host", "Other ports listening on this Mac"],
];

async function loadSuggestions() {
  try {
    routes.suggestions = await api("GET", "suggestions");
  } catch {
    routes.suggestions = [];
  }
  if (document.activeElement === upstreamInput) renderSuggestions();
}

function routeUsing(_upstream) {
  return routes.list.find((_r) => _r.upstream === _upstream && _r.name !== routes.editing);
}

function visibleSuggestions() {
  const query = upstreamInput.value.trim().toLowerCase();
  const matches = routes.suggestions.filter((_s) => !query || `${_s.upstream} ${_s.source} ${_s.detail}`.toLowerCase().includes(query));
  const typed = `host.docker.internal:${query}`;
  if (!/^\d{1,5}$/.test(query) || matches.some((_s) => _s.upstream === typed)) return matches;
  return [{ upstream: typed, source: "", detail: "Anything listening on this port, even if not running yet", kind: "typed" }, ...matches];
}

function renderSuggestions() {
  const items = visibleSuggestions();
  suggestionList.replaceChildren();
  routes.active = Math.min(routes.active, items.length - 1);

  if (!routes.suggestions.length) {
    suggestionList.append(el("li", { className: "note", textContent: "No running containers or services with open ports." }));
  }

  let index = 0;
  for (const [kind, title] of GROUPS) {
    const group = items.filter((_s) => _s.kind === kind);
    if (!group.length) continue;
    suggestionList.append(el("li", { className: "group", role: "presentation", textContent: title }));
    for (const suggestion of group) {
      const position = index++;
      const used = routeUsing(suggestion.upstream);
      const detail = [suggestion.source, suggestion.detail, used ? `already routed as ${used.name}` : null].filter(Boolean).join(", ");
      suggestionList.append(el("li", {
        role: "option",
        id: `suggestion-${position}`,
        ariaSelected: String(position === routes.active),
        onmousedown: (_e) => {
          _e.preventDefault();
          pickSuggestion(suggestion);
        },
      }, el("span", { className: "mono", textContent: suggestion.upstream }), el("small", { textContent: detail })));
    }
  }

  const open = suggestionList.childElementCount > 0;
  suggestionList.hidden = !open;
  upstreamInput.setAttribute("aria-expanded", String(open));
  upstreamInput.setAttribute("aria-activedescendant", routes.active >= 0 ? `suggestion-${routes.active}` : "");
  $(`#suggestion-${routes.active}`)?.scrollIntoView({ block: "nearest" });
}

function closeSuggestions() {
  routes.active = -1;
  suggestionList.hidden = true;
  upstreamInput.setAttribute("aria-expanded", "false");
}

function slug(_name) {
  return _name.toLowerCase().replace(/[-_]\d+$/, "").replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63);
}

function pickSuggestion(_suggestion) {
  upstreamInput.value = _suggestion.upstream;
  const nameField = routeForm.elements["name"];
  if (!nameField.value && _suggestion.source) nameField.value = slug(_suggestion.source);
  closeSuggestions();
}

upstreamInput.addEventListener("focus", () => {
  renderSuggestions();
  loadSuggestions();
});
upstreamInput.addEventListener("input", () => {
  routes.active = -1;
  renderSuggestions();
});
upstreamInput.addEventListener("blur", closeSuggestions);
upstreamInput.addEventListener("keydown", (_e) => {
  const items = visibleSuggestions();
  if (_e.key === "ArrowDown" || _e.key === "ArrowUp") {
    _e.preventDefault();
    if (suggestionList.hidden) return renderSuggestions();
    const step = _e.key === "ArrowDown" ? 1 : -1;
    routes.active = (routes.active + step + items.length) % items.length;
    renderSuggestions();
  } else if (_e.key === "Enter" && !suggestionList.hidden && routes.active >= 0) {
    _e.preventDefault();
    pickSuggestion(items[routes.active]);
  } else if (_e.key === "Escape" && !suggestionList.hidden) {
    _e.preventDefault();
    closeSuggestions();
  }
});
