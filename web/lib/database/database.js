import {createCatalog} from "./catalog.js";
import {catalogSelection, tableInspector} from "./inspector.js";
import {setupSQL, confirmDatabase} from "./sql.js";
import {menuFor, copyName, sqlActions} from "./menus.js";
import {handle} from "../workbench/notifications.js";
import {columnBranch, partitionBranch, setupTreeFilter, treeRow} from "./tree.js";
import {choiceButton, chooseCatalog, configuredProjects, defaultProject} from "./project-picker.js";
import {movableDialog} from "./movable-dialog.js";
import {$, element, iconButton} from "../../components/dom.js";
import {call} from "../api/workbench.js";

const storageKey = "pyxpl:database-connections";
const presets = {
  postgres: {host: "localhost", port: 5432, database: "postgres", user: "postgres", sslMode: "verify-full", autoJSON: false},
  mysql: {host: "localhost", port: 3306, database: "mysql", user: "root", sslMode: "preferred", autoJSON: false},
  sqlite: {path: ""},
  duckdb: {path: ""},
  adobe: {host: "", port: 80, database: "", user: "", sslMode: "require", autoJSON: true},
  bigquery: {billingProject: "", project: "", dataset: "", auth: "adc", credentialFile: ""},
};
const fields = ["name", "path", ...Object.keys(presets.postgres), ...Object.keys(presets.bigquery)];
const profileFields = ["id", "preset", "projects", "hiddenProjects", "hiddenDatasets", "saveMode", "tunnel", ...fields];
const presetNames = {postgres: "PostgreSQL", mysql: "MySQL", sqlite: "SQLite", duckdb: "DuckDB", adobe: "Adobe Query Service", bigquery: "BigQuery"};
const presetIcons = {postgres: "postgres", mysql: "mysql", sqlite: "sqlite", duckdb: "duckdb", adobe: "adobe", bigquery: "bigquery"};
const connectionStatusLabels = {checking: "Connecting…", connected: "Connected", failed: "Connection failed"};
const isFilePreset = preset => preset === "sqlite" || preset === "duckdb";
const isServerPreset = preset => preset === "postgres" || preset === "mysql" || preset === "adobe";
const fileLabel = path => (path || "").split(/[\\/]/).filter(Boolean).at(-1) || path;

function loadProfiles() {
  try {
    const values = JSON.parse(localStorage.getItem(storageKey) || "[]");
    return values.filter((value) => value?.id && Object.hasOwn(presets, value.preset))
      .map((value) => Object.fromEntries(profileFields.map((field) => [field, value[field]])));
  } catch {
    return [];
  }
}

export function setupDatabase(state, features) {
  const passwords = new Map();
  const sshSecrets = new Map();
  const profiles = loadProfiles();
  const disconnected = new Set();
  const connectionChecks = new Map();
  const expandConnections = new WeakMap();
  const credentialsReady = call("LoadDatabaseCredentials").then((saved) => {
    for (const [id, cred] of Object.entries(saved ?? {})) {
      if (cred.password) passwords.set(id, cred.password);
      if (cred.sshPassword || cred.sshPassphrase) {
        sshSecrets.set(id, {sshPassword: cred.sshPassword || "", sshPassphrase: cred.sshPassphrase || ""});
      }
    }
  }).catch(() => {});
  const metadata = createCatalog(connection);
  const sql = setupSQL(state, features, profiles, connection, disconnected, metadata, revealTable, afterWrite, credentialsReady, beginConnectionCheck, checkDatabaseAccess);

  function checkDatabaseAccess(target, billingProject) {
    return target.preset === "bigquery"
      ? call("ConnectBigQuery", target, billingProject || "")
      : call("TestDatabaseConnection", target);
  }

  function showConnectionStatus(indicator, check) {
    const status = check?.status ?? "";
    indicator.hidden = !status;
    indicator.dataset.status = status;
    indicator.title = connectionStatusLabels[status] ?? "";
    indicator.setAttribute("aria-label", indicator.title);
  }

  function connectionStatusLabel(id) {
    return connectionStatusLabels[connectionChecks.get(id)?.status] ??
      (disconnected.has(id) ? "Disconnected" : "Not checked");
  }

  function updateConnectionStatus(id) {
    const row = [...$("database-list").children].find(node => node.dataset.profileId === id);
    const indicator = row?.querySelector(".db-connection-status");
    if (indicator) showConnectionStatus(indicator, connectionChecks.get(id));
    const inspectedStatus = $("selection-details").querySelector("[data-connection-status-for]");
    if (inspectedStatus?.dataset.connectionStatusFor === id) {
      inspectedStatus.textContent = connectionStatusLabel(id);
    }
  }

  function beginConnectionCheck(profile) {
    const check = {status: "checking"};
    connectionChecks.set(profile.id, check);
    updateConnectionStatus(profile.id);
    return connected => {
      if (connectionChecks.get(profile.id) !== check) return false;
      if (connected == null) check.status = "";
      else check.status = connected && !disconnected.has(profile.id) ? "connected" : "failed";
      updateConnectionStatus(profile.id);
      return check.status === "connected";
    };
  }
  const consoleAction = profile => ({label: "New SQL console", action: () => sql.openSQL(profile)});
  const clearFilter = setupTreeFilter();
  const dialog = $("database-connection");
  movableDialog(dialog, $("database-dialog-head"));
  const form = $("database-form");
  const status = $("database-form-status");
  const inputs = form.elements;
  const discovered = new Map();
  const preview = $("database-preview");
  let editing = null;
  const drafts = new Map();
  let selectedPreset = "postgres";
  let previewRequest = 0;

  function updateBigQueryAuth() {
    const key = inputs.preset.value === "bigquery" && inputs.auth.value === "service-account";
    $("bigquery-adc").hidden = key;
    $("bigquery-key-note").hidden = !key;
    $("copy-adc").textContent = "Copy";
    $("bigquery-key-field").hidden = !key;
    inputs.credentialFile.disabled = !key;
    inputs.credentialFile.required = key;
  }

  function setDBTab(tab) {
    const advanced = tab === "advanced";
    $("db-panel-general").hidden = advanced;
    $("db-panel-advanced").hidden = !advanced;
    for (const btn of document.querySelectorAll(".db-tab")) {
      const active = btn.dataset.dbTab === tab;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    }
  }
  for (const btn of document.querySelectorAll(".db-tab")) {
    btn.onclick = () => setDBTab(btn.dataset.dbTab);
  }

  function updateTunnelFields(preset = inputs.preset.value) {
    const supported = isServerPreset(preset);
    $("db-tunnel-unsupported").hidden = supported;
    $("db-tunnel-fields").hidden = $("db-tunnel-fields").disabled = !supported;
    const mode = supported ? inputs.tunnelMode.value : "direct";
    const ssh = mode === "ssh";
    const proxy = mode === "proxy";
    $("db-ssh-fields").hidden = !ssh;
    $("db-proxy-fields").hidden = !proxy;
    const useKey = ssh && inputs.sshAuth.value === "key";
    $("db-ssh-password-row").hidden = useKey;
    $("db-ssh-key-fields").hidden = !useKey;
    inputs.sshHost.disabled = inputs.sshPort.disabled = inputs.sshUser.disabled = inputs.sshAuth.disabled = !ssh;
    inputs.sshPassword.disabled = !ssh || useKey;
    inputs.sshKeyFile.disabled = inputs.sshPassphrase.disabled = !ssh || !useKey;
    inputs.sshHost.required = inputs.sshUser.required = ssh;
    inputs.sshKeyFile.required = useKey;
    inputs.proxyUrl.disabled = !proxy;
    inputs.proxyUrl.required = proxy;
  }

  function setForm(config) {
    const adobe = config.preset === "adobe";
    const mysql = config.preset === "mysql";
    const bigQuery = config.preset === "bigquery";
    const fileDB = isFilePreset(config.preset);
    inputs.preset.value = config.preset;
    $("postgres-fields").hidden = $("postgres-fields").disabled = !isServerPreset(config.preset);
    $("file-db-fields").hidden = $("file-db-fields").disabled = !fileDB;
    $("bigquery-fields").hidden = $("bigquery-fields").disabled = !bigQuery;
    $("create-sqlite-file").hidden = config.preset !== "sqlite";
    $("file-db-note").textContent = config.preset === "duckdb"
      ? "Choose an existing DuckDB file or enter :memory:. Downloads the verified DuckDB DLL on first Windows use."
      : "Choose an existing SQLite database file, or click New file… to create one.";
    inputs.path.placeholder = config.preset === "duckdb" ? "C:\\data\\analytics.duckdb or :memory:" : "C:\\data\\analytics.sqlite";
    const sslModes = adobe
      ? ["verify-full", "verify-ca", "require"]
      : mysql
        ? ["true", "preferred", "skip-verify", "false"]
        : ["verify-full", "verify-ca", "require", "prefer", "disable"];
    inputs.sslMode.replaceChildren(...sslModes.map((mode) => new Option(mode, mode)));
    inputs.saveMode.value = config.saveMode || "session";
    for (const field of fields) {
      if (field === "autoJSON") inputs[field].checked = config[field];
      else inputs[field].value = config[field] ?? presets[config.preset]?.[field] ?? presets.bigquery[field] ?? "";
    }
    const t = config.tunnel ?? {};
    inputs.tunnelMode.value = t.mode || "direct";
    inputs.sshHost.value = t.sshHost || "";
    inputs.sshPort.value = t.sshPort || 22;
    inputs.sshUser.value = t.sshUser || "";
    inputs.sshAuth.value = t.sshAuth || "password";
    inputs.sshKeyFile.value = t.sshKeyFile || "";
    inputs.proxyUrl.value = t.proxyUrl || "";
    $("database-auto-json").hidden = !adobe;
    const extra = (editing?.projects ?? []).filter(id => id !== defaultProject(editing));
    $("additional-projects").textContent = extra.length ? "Additional projects: " + extra.join(", ") : "";
    $("additional-projects").hidden = !extra.length;
    updateBigQueryAuth();
    updateTunnelFields(config.preset);
  }

  function readTunnelForm() {
    if (!isServerPreset(inputs.preset.value)) return undefined;
    const mode = inputs.tunnelMode.value;
    if (!mode || mode === "direct") return undefined;
    if (mode === "proxy") return {mode: "proxy", proxyUrl: inputs.proxyUrl.value.trim()};
    return {
      mode: "ssh",
      sshHost: inputs.sshHost.value.trim(),
      sshPort: inputs.sshPort.valueAsNumber || 22,
      sshUser: inputs.sshUser.value.trim(),
      sshAuth: inputs.sshAuth.value,
      sshKeyFile: inputs.sshAuth.value === "key" ? inputs.sshKeyFile.value.trim() : "",
    };
  }

  function readForm() {
    const profile = {
      id: editing?.id ?? crypto.getRandomValues(new Uint32Array(4)).join("-"),
      name: inputs.name.value.trim(),
      preset: inputs.preset.value,
    };
    if (isFilePreset(profile.preset)) {
      return {...profile, path: inputs.path.value.trim()};
    }
    if (profile.preset === "bigquery") {
      return {
        ...profile,
        billingProject: inputs.billingProject.value.trim(),
        project: inputs.project.value.trim(),
        projects: (editing?.projects ?? []).filter(id => id !== defaultProject(editing)),
        hiddenProjects: editing?.hiddenProjects ?? [],
        hiddenDatasets: editing?.hiddenDatasets ?? {},
        dataset: inputs.dataset.value.trim(),
        auth: inputs.auth.value,
        credentialFile: inputs.auth.value === "service-account" ? inputs.credentialFile.value.trim() : "",
      };
    }
    const tunnel = readTunnelForm();
    return {
      ...profile,
      host: inputs.host.value.trim(),
      port: inputs.port.valueAsNumber,
      database: inputs.database.value,
      user: inputs.user.value,
      sslMode: inputs.sslMode.value,
      saveMode: inputs.saveMode.value || "session",
      autoJSON: inputs.autoJSON.checked,
      ...(tunnel ? {tunnel} : {}),
    };
  }

  function connectForm(profile) {
    editing = profile;
    $("google-account").textContent = "";
    $("google-manual").open = false;
    showSetup("unknown");
    setDBTab("general");
    selectedPreset = profile?.preset ?? "postgres";
    setForm(profile ?? {...presets.postgres, preset: selectedPreset});
    inputs.password.value = passwords.get(profile?.id) ?? "";
    const sshSecret = sshSecrets.get(profile?.id);
    inputs.sshPassword.value = sshSecret?.sshPassword ?? "";
    inputs.sshPassphrase.value = sshSecret?.sshPassphrase ?? "";
    status.textContent = "";
    $("database-connection-title").textContent = profile ? "Edit connection" : "Add connection";
    dialog.showModal();
  }

  form.oninput = () => { status.textContent = ""; };
  $("database-provider").onchange = () => {
    const draft = {};
    for (const field of Object.keys(presets[selectedPreset])) {
      draft[field] = field === "autoJSON" ? inputs[field].checked : inputs[field].value;
    }
    draft.password = inputs.password.value;
    drafts.set(selectedPreset, draft);
    selectedPreset = inputs.preset.value;
    const next = drafts.get(selectedPreset) ?? presets[selectedPreset];
    setForm({...next, preset: selectedPreset, name: inputs.name.value});
    inputs.password.value = next.password ?? "";
  };

  $("copy-adc").onclick = async (event) => {
    const button = event.currentTarget;
    const command = $("adc-command");
    try {
      await navigator.clipboard.writeText(command.textContent);
      button.textContent = "Copied";
    } catch {
      window.getSelection().selectAllChildren(command);
      button.textContent = "Press Ctrl+C";
    }
  };

  inputs.auth.onchange = updateBigQueryAuth;
  inputs.tunnelMode.onchange = () => updateTunnelFields();
  inputs.sshAuth.onchange = () => updateTunnelFields();
  $("pick-ssh-key").onclick = async () => {
    try {
      const path = await call("Pick", "ssh-key", "");
      if (path && dialog.open) {
        inputs.sshKeyFile.value = path;
        status.textContent = "";
      }
    } catch (error) {
      status.dataset.state = "error";
      status.textContent = error.message || String(error);
    }
  };
  $("pick-db-file").onclick = async () => {
    const kind = inputs.preset.value === "duckdb" ? "duckdb" : "sqlite";
    try {
      const path = await call("Pick", kind, state.project.path || "");
      if (path && dialog.open && isFilePreset(inputs.preset.value)) {
        inputs.path.value = path;
        status.textContent = "";
      }
    } catch (error) {
      status.dataset.state = "error";
      status.textContent = error.message || String(error);
    }
  };
  $("create-sqlite-file").onclick = async () => {
    try {
      const path = await call("PickCreateSQLite", state.project.path || "");
      if (!path) return;
      await call("CreateSQLite", path);
      if (dialog.open && inputs.preset.value === "sqlite") {
        inputs.path.value = path;
        status.dataset.state = "success";
        status.textContent = "Created new SQLite database.";
      }
    } catch (error) {
      status.dataset.state = "error";
      status.textContent = error.message || String(error);
    }
  };
  $("pick-bigquery-key").onclick = async () => {
    try {
      const path = await call("Pick", "bigquery-credentials", "");
      if (path && dialog.open && inputs.auth.value === "service-account") {
        inputs.credentialFile.value = path;
        status.textContent = "";
      }
    } catch (error) {
      status.dataset.state = "error";
      status.textContent = error.message || String(error);
    }
  };

  $("database-start").onclick = $("add-database").onclick = () => connectForm(null);
  $("database-close").onclick = $("database-cancel").onclick = () => dialog.close();
  dialog.onclose = () => { drafts.clear(); inputs.password.value = ""; inputs.sshPassword.value = ""; inputs.sshPassphrase.value = ""; };

  function showSetup(state) {
    const messages = {
      unknown: "Already signed in? Check your account. For browser sign-in, check the Google Cloud CLI first.",
      ready: "Signing in can replace local credentials shared by other apps on this Windows account. Choose projects in the explorer after connecting.",
      missing: "Google Cloud CLI was not found. Run the installer, then check again.",
      override: "GOOGLE_APPLICATION_CREDENTIALS takes priority over local sign-in. Check the account from that file.",
      custom: "CLOUDSDK_CONFIG is set. Restart with the default CLI configuration for guided sign-in.",
      manual: "Use the terminal instructions below to sign in.",
    };
    $("google-setup-info").textContent = messages[state];
    $("google-login").hidden = state !== "ready";
    $("download-cli").hidden = state !== "missing";
    $("check-cli").hidden = state === "ready";
    $("check-cli").textContent = state === "missing" ? "Check again" : "Check Google Cloud CLI";
    $("google-manual").hidden = state === "override" || state === "custom";
  }

  const cancelLogin = $("cancel-google-login");
  cancelLogin.onclick = async () => {
    try {
      await call("CancelBigQuerySignIn");
    } catch (error) {
      status.textContent = error.message || String(error);
    }
  };

  async function runAction(message, action, login = false) {
    const controls = Array.from(inputs);
    const previouslyDisabled = controls.map((control) => control.disabled);
    controls.forEach((control) => { control.disabled = true; });
    status.dataset.state = "pending";
    status.textContent = message;
    cancelLogin.hidden = !login;
    cancelLogin.disabled = !login;
    $("database-cancel").hidden = login;
    try {
      const result = await action();
      status.dataset.state = "success";
      status.textContent = result ?? "";
    } catch (error) {
      status.dataset.state = "error";
      status.textContent = error.message || String(error);
    } finally {
      cancelLogin.hidden = true;
      $("database-cancel").hidden = false;
      controls.forEach((control, index) => { control.disabled = previouslyDisabled[index]; });
    }
  }

  $("check-cli").onclick = () => runAction("Checking Google Cloud CLI…", async () => {
    showSetup(await call("GoogleCloudSetupStatus"));
  });
  $("download-cli").onclick = () => runAction("Opening Google’s installer download…", async () => {
    await call("DownloadGoogleCloudCLI");
    return "After installation, choose Check again.";
  });
  $("check-adc").onclick = () => runAction("Checking Google credentials…", async () => {
    $("google-account").textContent = "";
    $("google-account").textContent = await call("CheckBigQueryADC");
  });

  async function connectBigQuery(profile) {
    status.textContent = "Checking BigQuery access…";
    profile.billingProject = await call("ConnectBigQuery", connection(profile), profile.billingProject);
    return profile;
  }

  $("google-login").onclick = () => {
    if (!form.reportValidity()) return;
    runAction("Finish signing in with Google in your browser…", async () => {
      $("google-account").textContent = "";
      await call("SignInBigQuery");
      cancelLogin.hidden = true;
      saveProfile(await connectBigQuery(readForm()));
    }, true);
  };

  $("database-test").onclick = () => {
    if (!form.reportValidity()) return;
    const profile = readForm();
    const target = profile.preset === "bigquery" ? connection(profile) : {
      ...profile,
      password: inputs.password.value,
      ...(profile.tunnel?.mode === "ssh" ? {
        tunnel: {
          ...profile.tunnel,
          sshPassword: inputs.sshPassword.value,
          sshPassphrase: inputs.sshPassphrase.value,
        },
      } : {}),
    };
    runAction("Testing connection…", async () => {
      if (profile.preset === "bigquery") await connectBigQuery(profile);
      else await call("TestDatabaseConnection", target);
      return "Connection succeeded. Save to browse your data.";
    });
  };
  dialog.oncancel = (event) => {
    if ($("database-test").disabled) event.preventDefault();
  };

  form.onsubmit = (event) => {
    event.preventDefault();
    if ($("database-test").disabled) return;
    const profile = readForm();
    if (profile.preset === "bigquery") {
      runAction("Connecting…", async () => saveProfile(await connectBigQuery(profile)));
      return;
    }
    runAction("Saving connection…", async () => {
      await saveProfile(profile);
    });
  };

  function storeProfile(profile) {
    const updated = profiles.some(item => item.id === profile.id) ? profiles.map((item) => item.id === profile.id ? profile : item) : [...profiles, profile];
    try {
      localStorage.setItem(storageKey, JSON.stringify(updated));
    } catch {
      throw new Error("Could not save the connection settings.");
    }
    profiles.splice(0, profiles.length, ...updated);
  }

  async function saveProfile(profile) {
    storeProfile(profile);
    disconnected.delete(profile.id);
    connectionChecks.delete(profile.id);
    updateConnectionStatus(profile.id);
    metadata.clear(profile.id); discovered.delete(profile.id);
    if (profile.preset === "bigquery" || isFilePreset(profile.preset)) {
      passwords.delete(profile.id);
      sshSecrets.delete(profile.id);
    } else {
      const saveMode = profile.saveMode || "session";
      const password = inputs.password.value;
      const sshPassword = inputs.sshPassword.value;
      const sshPassphrase = inputs.sshPassphrase.value;
      if (saveMode === "never") {
        passwords.delete(profile.id);
        sshSecrets.delete(profile.id);
      } else {
        passwords.set(profile.id, password);
        if (profile.tunnel?.mode === "ssh") {
          sshSecrets.set(profile.id, {sshPassword, sshPassphrase});
        } else {
          sshSecrets.delete(profile.id);
        }
      }
      await call("SaveDatabaseCredential", profile.id, {
        user: profile.user || "",
        password: saveMode === "forever" ? password : "",
        sshPassword: saveMode === "forever" && profile.tunnel?.mode === "ssh" ? sshPassword : "",
        sshPassphrase: saveMode === "forever" && profile.tunnel?.mode === "ssh" ? sshPassphrase : "",
        saveMode,
      });
    }
    dialog.close();
    render(profile.id);
  }

  function connection(profile) {
    if (isFilePreset(profile.preset)) return {preset: profile.preset, path: profile.path || ""};
    if (profile.preset !== "bigquery") {
      const secret = sshSecrets.get(profile.id);
      const tunnel = profile.tunnel?.mode === "ssh"
        ? {...profile.tunnel, sshPassword: secret?.sshPassword ?? "", sshPassphrase: secret?.sshPassphrase ?? ""}
        : profile.tunnel;
      return {...profile, password: passwords.get(profile.id) ?? "", ...(tunnel ? {tunnel} : {})};
    }
    const {preset, project, dataset, auth, credentialFile} = profile;
    return {preset, project, dataset, auth, credentialFile};
  }

  async function showPreview(profile, table) {
    const request = ++previewRequest;
    const target = $("database-preview-data");
    const message = $("database-preview-status");
    $("database-preview-title").textContent = (profile.project ? profile.project + "." : "") + table.schema + "." + table.name;
    target.replaceChildren();
    message.textContent = "Loading preview…";
    preview.showModal();
    try {
      const result = await call("DatabasePreview", connection(profile), table.schema, table.name, true);
      if (request !== previewRequest) return;
      message.textContent = result.rows.length + (result.limited ? " rows shown · preview limit reached" : " rows");
      const scroller = element("div", "preview-scroll");
      scroller.tabIndex = 0;
      scroller.setAttribute("aria-label", "Database preview results");
      const grid = element("table", "file-table");
      const header = grid.createTHead().insertRow();
      for (const column of result.columns) header.append(element("th", "", column.name));
      const body = grid.createTBody();
      for (const row of result.rows) {
        const line = body.insertRow();
        for (const cell of row) line.append(element("td", "", cell));
      }
      scroller.append(grid);
      target.append(scroller);
    } catch (error) {
      if (request === previewRequest) message.textContent = error.message || String(error);
    }
  }
  preview.onclose = () => { previewRequest++; };

  function tableNode(profile, table) {
    const details = element("details", "database-table");
    details.dataset.catalogPath = JSON.stringify([profile.preset === "bigquery" ? profile.project : "", table.schema, table.name].filter(Boolean));
    const isView = ["v", "m", "VIEW", "MATERIALIZED_VIEW"].includes(table.kind);
    const summary = treeRow("table", table.name, isView ? "layers" : "table", isView ? "View" : "");
    const columns = element("div", "database-columns");
    const queryRequired = profile.preset === "bigquery" && (isView || table.kind === "EXTERNAL");
    if (queryRequired) summary.title += " · Row preview requires a SQL job";
    const actions = sqlActions(profile, table.schema, table, sql.openSQL);
    const path = JSON.parse(details.dataset.catalogPath).join(".");
    const inspector = tableInspector(table, path, profile.preset, actions, () => refresh.action());
    summary.addEventListener("click", event => {
      if (!event.target.closest("button")) inspector.select();
    });
    const refresh = {label: "Refresh", action: () => {
      loaded = false;
      details.open = true;
      details.ontoggle(true);
    }};
    menuFor(summary, () => [{label: "Inspect table", action: () => {
      inspector.select();
      details.open = true;
    }}, ...actions.table, !queryRequired && {label: "Preview rows", action: () => showPreview(profile, table)}, refresh]);
    details.append(summary, columns);
    let loading = false;
    let loaded = false;
    details.ontoggle = async force => {
      if (!details.open || loaded || loading) return;
      loading = true;
      inspector.update();
      columns.textContent = "Loading columns…";
      try {
        const result = await metadata.describe(profile, profile.project, table.schema, table.name, force === true);
        inspector.update(result);
        columns.replaceChildren(columnBranch(result.columns, actions, refresh, inspector.select));
        if (result.partitionCount != null) {
          const billing = profile.billingProject || profile.project;
          columns.append(partitionBranch(result.partitionCount, billing,
            () => call("BigQueryPartitions", connection(profile), billing, table.schema, table.name), actions));
        }
        loaded = true;
      } catch (error) {
        columns.textContent = error.message || String(error);
        inspector.update(null, columns.textContent);
      } finally {
        loading = false;
      }
    };
    return details;
  }

  function datasetNode(profile, dataset) {
    const node = element("details", "database-schema");
    node.dataset.catalogPath = JSON.stringify([profile.project, dataset]);
    const tables = element("div", "database-dataset-tables");
    const summary = treeRow("dataset", dataset, "schema");
    catalogSelection(summary, dataset, "Dataset", profile.project, "schema");
    menuFor(summary, () => [...sqlActions(profile, dataset, null, sql.openSQL), {label: "Refresh", action: () => {
      loaded = false;
      node.open = true;
      node.ontoggle(true);
    }}]);
    node.append(summary, tables);
    let loaded = false;
    let loading = false;
    node.ontoggle = async force => {
      if (!node.open || loaded || loading) return;
      loading = true;
      tables.textContent = "Loading tables and views…";
      try {
        const entries = await metadata.tables(profile, profile.project, dataset, force === true);
        tables.replaceChildren(...entries.map((table) => tableNode(profile, table)));
        if (!entries.length) tables.textContent = "No tables or views found.";
        loaded = true;
      } catch (error) {
        tables.textContent = error.message || String(error);
      } finally {
        loading = false;
      }
    };
    return node;
  }

  function bigQueryCatalog(profile, catalog, header, actions, cache = new Map()) {
    const details = catalog.parentElement;
    const loaders = [];
    const known = configuredProjects(profile);
    const hidden = profile.hiddenProjects ?? [];
    const visible = known.filter(id => !hidden.includes(id));
    const base = defaultProject(profile);
    function datasets(project) {
      if (!cache.has(project)) {
        const request = metadata.datasets(profile, project);
        cache.set(project, request);
        request.catch(() => cache.delete(project));
      }
      return cache.get(project);
    }
    function commit(changes) {
      const next = {...profile, ...changes};
      storeProfile(next);
      Object.assign(profile, changes);
      bigQueryCatalog(profile, catalog, header, actions, cache);
    }
    async function applyProjects(selected) {
      const added = selected.filter(id => !known.includes(id));
      if (!added.length && selected.length === visible.length && visible.every(id => selected.includes(id))) return;
      if (added.length && known.length + added.length > 16) {
        throw new Error("A connection supports up to 16 projects. Remove a project before adding another.");
      }
      for (const id of added) {
        try { await datasets(id); }
        catch (error) { throw new Error(id + ": " + (error.message || error)); }
      }
      commit({projects: [...known, ...added], hiddenProjects: known.filter(id => !selected.includes(id))});
    }

    let pending;
    async function discover() {
      pending ??= call("BigQueryProjects", connection(profile));
      try {
        const ids = await pending;
        if (count.isConnected) {
          discovered.set(profile.id, ids);
          count.textContent = visible.length + " of " + new Set([...known, ...ids]).size;
        }
        return ids;
      } finally {
        pending = null;
      }
    }
    const count = choiceButton("projects", visible.length, new Set([...known, ...discovered.get(profile.id) ?? []]).size,
      anchor => chooseCatalog(anchor, {
        kind: "projects", known, hidden, defaultID: base, preview: datasets, save: applyProjects, discover,
      }));
    if (!discovered.has(profile.id)) count.textContent = known.length ? visible.length + " of …" : "Choose…";
    header.querySelector(".catalog-count")?.remove();
    header.insertBefore(count, header.querySelector(".db-more"));
    const manual = element("form", "catalog-manual");
    manual.hidden = true;
    const input = element("input");
    input.placeholder = "Project ID";
    input.required = true;
    input.pattern = "[^\\s\\/]+";
    input.setAttribute("aria-label", "Project ID");
    const add = element("button", "pill", "Add");
    const error = element("small", "catalog-error");
    manual.append(input, add, error);
    manual.onsubmit = async event => {
      event.preventDefault();
      add.disabled = true;
      try { await applyProjects([...new Set([...visible, input.value.trim()])]); }
      catch (err) { error.textContent = err.message; }
      finally { add.disabled = false; }
    };
    actions.addProject = () => {
      details.open = true;
      manual.hidden = !manual.hidden;
      if (!manual.hidden) input.focus();
    };
    catalog.replaceChildren(manual);
    if (!visible.length) catalog.append(element("small", "db-hint", "Choose projects beside the connection name to browse datasets."));
    for (const project of visible) {
      const node = element("details", "database-schema");
      node.dataset.catalogPath = JSON.stringify([project]);
      const summary = treeRow("project", project, "project");
      catalogSelection(summary, project, "Project", "BigQuery", "project");
      const children = element("div", "database-catalog");
      const choices = element("span", "db-choices");
      summary.append(choices);
      node.append(summary, children);
      catalog.append(node);
      let loaded = false;
      let loading = false;
      function removeProject() {
        commit({projects: known.filter(id => id !== project), hiddenProjects: hidden.filter(id => id !== project)});
      }
      function refreshProject() {
        cache.delete(project);
        metadata.clear(profile.id);
        node.open = true;
        load();
      }
      menuFor(summary, () => [
        copyName(project), consoleAction({...profile, project}),
        {label: "Choose datasets…", action: () => choices.querySelector("button")?.click(), disabled: !loaded},
        {label: "Add project…", action: actions.addProject},
        project !== base && {label: "Remove project from tree", action: removeProject},
        {label: "Refresh", action: refreshProject, disabled: loading},
      ]);
      async function load() {
        if (loading) return;
        loading = true;
        children.textContent = "Loading datasets…";
        try {
          const all = await datasets(project);
          const renderDatasets = () => {
            const excluded = profile.hiddenDatasets?.[project] ?? [];
            const shown = all.filter(id => !excluded.includes(id));
            choices.replaceChildren(choiceButton("datasets", shown.length, all.length, anchor => chooseCatalog(anchor, {
              kind: "datasets", known: all, hidden: excluded, defaultID: project === base ? profile.dataset : "",
              save: selected => {
                const hiddenDatasets = {...profile.hiddenDatasets, [project]: all.filter(id => !selected.includes(id))};
                storeProfile({...profile, hiddenDatasets});
                profile.hiddenDatasets = hiddenDatasets;
                renderDatasets();
              },
            })));
            children.replaceChildren(...shown.map(id => datasetNode({...profile, project}, id)));
            if (!shown.length) children.append(element("small", "", all.length ? "All datasets hidden." : "No datasets found."));
          };
          renderDatasets();
          loaded = true;
        } catch (err) {
          choices.replaceChildren(iconButton("refresh", "Retry loading datasets for " + project, load));
          children.textContent = err.message || String(err);
          loaded = false;
        } finally {
          loading = false;
        }
      }
      node.ontoggle = () => { if (node.open && !loaded) load(); };
      loaders.push(() => { if (!loaded) load(); });
    }
    details.ontoggle = () => {
      if (!details.open) return;
      if (!discovered.has(profile.id)) discover().catch(() => {
        count.textContent = "Choose…";
      });
      loaders.forEach(start => start());
    };
    if (details.open) details.ontoggle();
  }

  const loginDialog = $("database-login");
  const loginForm = $("database-login-form");
  const loginStatus = $("database-login-status");
  let loginProfile = null;
  function openLogin(profile) {
    loginProfile = profile;
    $("database-login-target").textContent = (profile.name || (profile.database + " @ " + profile.host)) + " · " + presetNames[profile.preset];
    loginForm.elements.user.value = profile.user || "";
    loginForm.elements.password.value = passwords.get(profile.id) ?? "";
    loginForm.elements.saveMode.value = profile.saveMode || "session";
    loginStatus.textContent = "";
    loginDialog.showModal();
  }
  $("database-login-close").onclick = $("database-login-cancel").onclick = () => loginDialog.close();
  $("database-login-modify").onclick = () => {
    const p = loginProfile;
    loginDialog.close();
    if (p) connectForm(p);
  };
  loginForm.onsubmit = async (event) => {
    event.preventDefault();
    if (!loginProfile) return;
    const p = loginProfile;
    const user = loginForm.elements.user.value.trim();
    const password = loginForm.elements.password.value;
    const saveMode = loginForm.elements.saveMode.value || "session";
    loginStatus.textContent = "";
    const target = {...connection(p), user, password};
    const finish = beginConnectionCheck(p);
    try {
      await checkDatabaseAccess(target).catch(error => {
        finish(false);
        throw error;
      });
      finish(null);
      p.user = user;
      p.saveMode = saveMode;
      storeProfile(p);
      if (saveMode === "never") passwords.delete(p.id);
      else passwords.set(p.id, password);
      await call("SaveDatabaseCredential", p.id, {
        user,
        password: saveMode === "forever" ? password : "",
        sshPassword: saveMode === "forever" ? (sshSecrets.get(p.id)?.sshPassword ?? "") : "",
        sshPassphrase: saveMode === "forever" ? (sshSecrets.get(p.id)?.sshPassphrase ?? "") : "",
        saveMode,
      });
      disconnected.delete(p.id);
      metadata.clear(p.id);
      connectionChecks.delete(p.id);
      updateConnectionStatus(p.id);
      loginDialog.close();
      render(p.id);
    } catch (error) {
      loginStatus.textContent = error.message || String(error);
    }
  };
  loginDialog.onclose = () => { loginForm.elements.password.value = ""; };

  function profileNode(profile, open) {
    const node = element("div", "database-profile");
    node.dataset.profileId = profile.id;
    const actions = {};
    const title = profile.name || (profile.preset === "bigquery"
      ? defaultProject(profile) || presetNames.bigquery
      : isFilePreset(profile.preset)
        ? fileLabel(profile.path) || presetNames[profile.preset]
        : profile.database + " @ " + profile.host);
    const details = element("details");
    const provider = presetNames[profile.preset];
    const iconName = presetIcons[profile.preset] || "database";
    const summary = treeRow("connection", title, iconName, title === provider || profile.preset === "bigquery" ? "" : provider);
    summary.classList.add("db-preset-" + profile.preset);
    catalogSelection(summary, title, "Connection", provider, iconName, {
      id: profile.id,
      label: () => connectionStatusLabel(profile.id),
    });
    if (profile.preset === "bigquery") summary.title = title + " · BigQuery";
    const catalog = element("div", "database-catalog");
    details.append(summary, catalog);
    node.append(details);
    const offline = disconnected.has(profile.id);
    const status = element("span", "db-connection-status");
    status.setAttribute("role", "img");
    showConnectionStatus(status, connectionChecks.get(profile.id));
    summary.append(status);
    async function checkConnection() {
      const finish = beginConnectionCheck(profile);
      try {
        await credentialsReady;
        await checkDatabaseAccess(connection(profile), profile.billingProject);
        return finish(true);
      } catch (error) {
        finish(false);
        if (summary.isConnected) handle(error);
        return false;
      }
    }
    let expanding;
    async function expand(refresh = false) {
      if (expanding) return expanding;
      expanding = (async () => {
        if (!summary.isConnected) return false;
        if (refresh || connectionChecks.get(profile.id)?.status !== "connected") {
          if (!await checkConnection() || !summary.isConnected) return false;
        }
        details.open = true;
        return true;
      })();
      try {
        return await expanding;
      } finally {
        expanding = null;
      }
    }
    async function reconnect() {
      await credentialsReady;
      if (!summary.isConnected) return;
      if (isServerPreset(profile.preset) && !passwords.has(profile.id)) {
        openLogin(profile);
        return;
      }
      const finish = beginConnectionCheck(profile);
      try {
        await checkDatabaseAccess(connection(profile), profile.billingProject);
        disconnected.delete(profile.id);
        finish(true);
        render(profile.id);
      } catch (error) {
        finish(false);
        handle(error);
      }
    }
    menuFor(summary, () => [
      !offline && consoleAction(profile),
      !offline && profile.preset === "bigquery" && {label: "Choose projects…", action: () => summary.querySelector(".catalog-count").click()},
      !offline && profile.preset === "bigquery" && {label: "Add project…", action: async () => {
        if (details.open || await expand()) actions.addProject();
      }},
      {label: "Add connection…", action: () => connectForm(null)},
      {label: "Modify connection…", action: () => connectForm(profile)},
      {label: "Delete connection", danger: true, action: async () => {
        if (!await confirmDatabase("Delete connection?", "Remove " + title + " from this computer? The database is unchanged.", "Delete")) return;
        const rest = profiles.filter(item => item.id !== profile.id);
        try { localStorage.setItem(storageKey, JSON.stringify(rest)); } catch (error) { return handle(error); }
        profiles.splice(0, profiles.length, ...rest);
        passwords.delete(profile.id);
        sshSecrets.delete(profile.id);
        call("DeleteDatabaseCredential", profile.id).catch(() => {});
        metadata.clear(profile.id); discovered.delete(profile.id);
        disconnected.delete(profile.id);
        connectionChecks.delete(profile.id);
        updateConnectionStatus(profile.id);
        render();
      }},
      {sep: true},
      offline ? {label: "Connect", action: reconnect} : {label: "Disconnect", action: () => {
        disconnected.add(profile.id);
        connectionChecks.delete(profile.id);
        updateConnectionStatus(profile.id);
        metadata.clear(profile.id, false);
        render();
      }},
      !offline && {label: "Reconnect", action: reconnect},
      !offline && {label: "Refresh", action: async () => {
        if (!await expand(true)) return;
        metadata.clear(profile.id);
        discovered.delete(profile.id);
        refreshCatalog();
      }},
    ]);
    if (offline) {
      summary.classList.add("db-offline");
      summary.title += " · Disconnected";
      summary.append(iconButton("play", "Connect", reconnect));
      summary.onclick = event => { if (!event.target.closest("button")) { event.preventDefault(); reconnect(); } };
      return node;
    }
    let loaded = false;
    let loading = false;
    async function refreshCatalog() {
      if (loading) return;
      loading = true;
      catalog.textContent = "Loading catalog…";
      try {
        if (profile.preset === "bigquery") {
          bigQueryCatalog(profile, catalog, summary, actions);
          loaded = true;
          return;
        }
        const tables = await metadata.tables(profile, undefined, undefined, false, true);
        const schemas = new Map();
        for (const table of tables) {
          if (!schemas.has(table.schema)) {
            const schema = element("details", "database-schema");
            schema.dataset.catalogPath = JSON.stringify([table.schema]);
            const label = treeRow("dataset", table.schema, "schema");
            catalogSelection(label, table.schema, "Schema", title, "schema");
            menuFor(label, () => [...sqlActions(profile, table.schema, null, sql.openSQL), {label: "Refresh", action: refreshCatalog}]);
            schema.append(label);
            schemas.set(table.schema, schema);
          }
          schemas.get(table.schema).append(tableNode(profile, table));
        }
        catalog.replaceChildren(...schemas.values());
        if (!tables.length) catalog.textContent = "No tables or views found.";
        loaded = true;
      } catch (error) {
        catalog.textContent = error.message || String(error);
        loaded = false;
      } finally {
        loading = false;
      }
    }
    expandConnections.set(details, expand);
    summary.addEventListener("click", event => {
      if (event.defaultPrevented || details.open || event.target.closest("button, input, .db-choices")) return;
      event.preventDefault();
      expand();
    });
    details.ontoggle = () => {
      if (!details.open || !summary.isConnected) return;
      if (connectionChecks.get(profile.id)?.status !== "connected") {
        details.open = false;
        return;
      }
      if (!loaded) refreshCatalog();
    };
    if (open) queueMicrotask(expand);
    if (profile.preset === "bigquery") refreshCatalog();
    return node;
  }

  function render(openID) {
    clearFilter();
    if (state.active?.kind === "sql") state.active.sync();
    const list = $("database-list");
    $("database-empty").hidden = profiles.length > 0;
    list.hidden = $("database-search").hidden = $("collapse-database").hidden = !profiles.length;
    list.replaceChildren(...profiles.map((profile) => profileNode(profile, profile.id === openID)));
  }

  async function afterWrite(profile) {
    await metadata.clear(profile.id);
    const node = [...$("database-list").children].find(item => item.dataset.profileId === profile.id);
    if (!node || disconnected.has(profile.id) || !profiles.includes(profile)) return;
    node.replaceWith(profileNode(profile, node.querySelector("details").open));
  }

  async function revealTable(profile, path, isCurrent) {
    if (!isCurrent()) return;
    if (profile.preset === "bigquery" &&
      (profile.hiddenProjects?.includes(path[0]) || profile.hiddenDatasets?.[path[0]]?.includes(path[1]))) return;
    if ($("database-pane").hidden) $("toggle-database").click();
    clearFilter();
    const list = $("database-list");
    const profileNode = [...list.children].find(node => node.dataset.profileId === profile.id);
    const root = profileNode?.querySelector("details");
    const expand = expandConnections.get(root);
    if (!expand || (!root.open && !await expand()) || !isCurrent()) return;
    const paths = path.map((_, i) => JSON.stringify(path.slice(0, i+1)));
    const observer = new MutationObserver(reveal);
    const timeout = setTimeout(stop, 15000);
    observer.observe(root, {childList:true, subtree:true});
    reveal();

    function stop() {
      observer.disconnect();
      clearTimeout(timeout);
    }
    function reveal() {
      if (!isCurrent() || !root.isConnected) return stop();
      let branch = root;
      for (const key of paths) {
        branch = [...branch.querySelectorAll("[data-catalog-path]")].find(node => node.dataset.catalogPath === key);
        if (!branch) return;
        if (key !== paths.at(-1)) branch.open = true;
      }
      stop();
      const row = branch.querySelector("summary");
      row.focus({preventScroll:true});
      row.scrollIntoView({block:"nearest"});
    }
  }

  render();
  return sql;
}
