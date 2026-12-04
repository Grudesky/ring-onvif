const $ = (selector) => document.querySelector(selector);
let dirty = false;
let busy = false;
let revision = 0;
let loaded = false;

function message(text = "") {
  $("#action-error").textContent = text;
  $("#action-error").hidden = !text;
}

async function api(path, body) {
  const response = await fetch(`/api/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Request failed");
  return result;
}

function summary(value) {
  const labels = {
    "waiting-token": "Waiting for a separate Ring token",
    connecting: "Connecting to Ring",
    ready: value.exporting
      ? "Connected - ONVIF exports running"
      : "Connected - exports stopped",
    error: "Action required",
    stopped: "Stopped",
  };
  $("#phase").textContent = value.error
    ? value.exporting
      ? "Exports running - check reported error"
      : "Action required"
    : labels[value.phase] || value.phase;
  $("#server-error").textContent = value.error || "";
  $("#server-error").hidden = !value.error;
  const m = value.metrics;
  $("#metrics").textContent =
    `${m.activeStreams} active upstreams | ${m.rssMiB.toFixed(1)} MiB RSS | ${m.cpuPercentOfOneCore.toFixed(1)}% of one CPU core | ${m.rtpMbps.toFixed(2)} Mbps video input`;
  $("#token-status").textContent = value.hasToken
    ? "A dedicated token is saved privately. Replace it only if needed."
    : "No Ring credentials saved.";
}

function render(value) {
  summary(value);
  $("#enabled").checked = value.config.enabled;
  $("#username").value = value.config.username;
  $("#credential-username").textContent = value.config.username;
  $("#discovery").checked = value.config.discovery;
  $("#addresses").replaceChildren(
    ...value.addresses.map((address) => {
      const option = document.createElement("option");
      option.value = address;
      return option;
    }),
  );
  const cameras = new Map(
    value.cameras.map((camera) => [camera.cameraId, camera]),
  );
  for (const saved of value.config.cameras) {
    if (!cameras.has(saved.cameraId))
      cameras.set(saved.cameraId, {
        cameraId: saved.cameraId,
        name: "Configured camera (currently unavailable)",
        model: "Selection preserved",
      });
  }
  $("#cameras").replaceChildren();
  let index = 0;
  for (const camera of cameras.values()) {
    const saved = value.config.cameras.find(
      (item) => item.cameraId === camera.cameraId,
    );
    const fragment = $("#camera-template").content.cloneNode(true);
    const article = fragment.querySelector("article");
    article.dataset.id = String(camera.cameraId);
    fragment.querySelector(".camera-name").textContent = camera.name;
    fragment.querySelector(".camera-meta").textContent =
      `${camera.model} | Ring ID ${camera.cameraId}`;
    const selected = fragment.querySelector(".selected");
    selected.checked = Boolean(saved);
    const defaults = saved || {
      address: value.addresses[0] || "",
      onvifPort: 8000 + index,
      rtspPort: 8554 + index,
      width: 1920,
      height: 1080,
      frameRate: 15,
      resolution: "1080p",
      transcodeVideo: false,
    };
    for (const input of fragment.querySelectorAll(
      ".camera-fields input, .camera-fields select",
    )) {
      if (input.type === "checkbox")
        input.checked = Boolean(defaults[input.name]);
      else input.value = defaults[input.name];
    }
    const resolution = fragment.querySelector('[name="resolution"]'),
      width = fragment.querySelector('[name="width"]'),
      height = fragment.querySelector('[name="height"]');
    function syncResolution() {
      const preset =
        resolution.value === "1080p"
          ? [1920, 1080]
          : resolution.value === "4k"
            ? [3840, 2160]
            : null;
      if (preset) {
        width.value = String(preset[0]);
        height.value = String(preset[1]);
      }
      width.readOnly = Boolean(preset);
      height.readOnly = Boolean(preset);
    }
    syncResolution();
    resolution.addEventListener("change", syncResolution);
    for (const dimension of [width, height])
      dimension.addEventListener("input", () => {
        resolution.value = "custom";
        syncResolution();
      });
    function select() {
      article.querySelector(".camera-fields").hidden = !selected.checked;
      for (const input of article.querySelectorAll(
        ".camera-fields input, .camera-fields select",
      ))
        input.disabled = !selected.checked;
    }
    selected.addEventListener("change", select);
    select();
    $("#cameras").append(fragment);
    index++;
  }
  if (!cameras.size) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "Connect to Ring to load the named-camera list.";
    $("#cameras").append(empty);
  }
  dirty = false;
}

async function action(operation) {
  if (busy) return;
  busy = true;
  revision++;
  message();
  const controls = [...document.querySelectorAll("button,input")].map(
    (element) => [element, element.disabled],
  );
  for (const [element] of controls) element.disabled = true;
  try {
    await operation();
  } catch (error) {
    message(error.message || "Connection failed; retry.");
  } finally {
    for (const [element, disabled] of controls)
      if (element.isConnected) element.disabled = disabled;
    busy = false;
  }
}

async function loadState() {
  const [status, credentials] = await Promise.all([
    api("status"),
    api("credentials", {}),
  ]);
  return { status, credentials };
}

function renderState({ status, credentials }) {
  render(status);
  renderCredentials(credentials);
  loaded = true;
}

function renderCredentials(credentials) {
  for (const [selector, value] of [
    ["#credential-username", credentials.username],
    ["#credential-password", credentials.password],
  ]) {
    if ($(selector).textContent !== value) $(selector).textContent = value;
  }
}

$("#config-form").addEventListener("input", () => {
  dirty = true;
  $("#save-status").textContent = "Unsaved changes";
});
$("#config-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void action(async () => {
    const cameras = [];
    for (const card of document.querySelectorAll(".camera")) {
      if (!card.querySelector(".selected").checked) continue;
      const camera = { cameraId: Number(card.dataset.id) };
      for (const input of card.querySelectorAll(
        ".camera-fields input, .camera-fields select",
      )) {
        camera[input.name] =
          input.type === "checkbox"
            ? input.checked
            : input.name === "address"
              ? input.value.trim()
              : input.name === "resolution"
                ? input.value
                : Number(input.value);
      }
      cameras.push(camera);
    }
    const value = await api("config", {
      enabled: $("#enabled").checked,
      username: $("#username").value.trim(),
      discovery: $("#discovery").checked,
      cameras,
    });
    render(value);
    $("#save-status").textContent = "Saved and applied";
  });
});
$("#reload").addEventListener("click", () => {
  if (dirty && !confirm("Discard unsaved camera changes?")) return;
  void action(async () => {
    render(await api("status"));
    $("#save-status").textContent = "";
  });
});
$("#retry").addEventListener("click", () => {
  void action(async () => {
    const value = await api("retry", {});
    summary(value);
    if (!dirty) render(value);
  });
});
$("#token-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (
    dirty &&
    !confirm(
      "Connecting reloads the camera list. Discard unsaved camera changes?",
    )
  )
    return;
  const token = $("#ring-token").value.trim();
  $("#ring-token").value = "";
  void action(async () => render(await api("token", { token })));
});
window.addEventListener("beforeunload", (event) => {
  if (dirty) {
    event.preventDefault();
    event.returnValue = "";
  }
});
setInterval(async () => {
  if (busy) return;
  const current = revision;
  try {
    const state = await loadState();
    if (current === revision) {
      if (!loaded && !dirty) {
        renderState(state);
        message();
      } else {
        summary(state.status);
        renderCredentials(state.credentials);
      }
    }
  } catch {
    if (current === revision) {
      $("#phase").textContent = "Service unavailable";
      $("#server-error").textContent =
        "Unable to refresh status. Check the service or SSH tunnel, then retry.";
      $("#server-error").hidden = false;
    }
  }
}, 5000);
void action(async () => renderState(await loadState()));
