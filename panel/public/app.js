const app = { zone: "", hostIp: "" };

const $ = (_sel) => document.querySelector(_sel);

function el(_tag, _props = {}, ..._children) {
  const node = Object.assign(document.createElement(_tag), _props);
  node.append(..._children.filter((_c) => _c !== null && _c !== undefined && _c !== false));
  return node;
}

async function api(_method, _path, _body) {
  const res = await fetch(`/api/${_path}`, {
    method: _method,
    headers: { "Content-Type": "application/json", "X-Panel": "1" },
    body: _body ? JSON.stringify(_body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `Request failed with HTTP ${res.status}`);
  return data;
}

// Errors go to the open form dialog if there is one, otherwise to the page banner.
function showError(_message) {
  document.querySelectorAll(".form-error, #error").forEach((_box) => (_box.hidden = true));
  if (!_message) return;
  const box = document.querySelector("dialog[open] .form-error") ?? $("#error");
  box.textContent = _message;
  box.hidden = false;
}

function emptyRow(_cols, _text, _button) {
  return el("tr", {}, el("td", { colSpan: _cols, className: "empty" }, _text, _button));
}

function actionButton(_label, _onclick, _danger = false) {
  return el("button", { className: _danger ? "act danger" : "act", textContent: _label, onclick: _onclick });
}

function setupDialog(_dialog) {
  _dialog.querySelectorAll("[data-close]").forEach((_b) => _b.addEventListener("click", () => _dialog.close()));
  _dialog.addEventListener("click", (_e) => {
    if (_e.target === _dialog) _dialog.close();
  });
  _dialog.addEventListener("close", () => showError());
}

document.querySelectorAll("dialog").forEach(setupDialog);

const TABS = ["services", "routes", "connect"];

function selectTab(_name) {
  const name = TABS.includes(_name) ? _name : "services";
  for (const tab of TABS) {
    $(`#tab-${tab}`).hidden = tab !== name;
    $(`[data-tab="${tab}"]`).setAttribute("aria-selected", String(tab === name));
  }
  if (location.hash !== `#${name}`) history.replaceState(null, "", `#${name}`);
}

document.querySelectorAll("[data-tab]").forEach((_b) => _b.addEventListener("click", () => selectTab(_b.dataset.tab)));
selectTab(location.hash.slice(1));

function setCount(_id, _value) {
  const node = $(_id);
  node.textContent = _value;
  node.parentElement.classList.toggle("zero", _value === 0);
}

function renderPlate() {
  $("#zone").textContent = app.zone;
  $("#host-ip").textContent = `*.${app.zone} resolves to ${app.hostIp}`;
  document.title = `${app.zone} · mac-admin`;
  document.querySelectorAll(".zone-wildcard").forEach((_n) => (_n.textContent = `*.${app.zone}`));
  document.querySelectorAll(".zone-suffix").forEach((_n) => (_n.textContent = `.${app.zone}`));
  $("#connect-script").textContent = `./connect.sh ${app.zone} ${app.hostIp}`;
  $("#connect-resolver").textContent = [
    "sudo mkdir -p /etc/resolver",
    `printf "nameserver ${app.hostIp}\\nport 5300\\n" | sudo tee /etc/resolver/${app.zone}`,
  ].join("\n");
  $("#connect-ca").textContent = [
    `curl -fsSk -o /tmp/mac-admin-ca.crt https://admin.${app.zone}/ca.crt`,
    "sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain /tmp/mac-admin-ca.crt",
  ].join("\n");
}
