# PyXPL

PyXPL is a Go and [MyGo](https://mygo.run/docs/getting-started) desktop app for working with local Jupyter notebooks. Its three-pane workspace brings the notebook, project files, and Python state together.

## Run on Windows

Install Go 1.27.4 or later, Python, and WebView2. From the project directory in PowerShell, run:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
go run .
```

If you already have a Python environment with `ipykernel` and your data packages, select its `python.exe` from the kernel menu or set `PYXPL_PYTHON` to its path before starting the app. On macOS or Linux, the corresponding virtual environment interpreter is `.venv/bin/python`.

Use `go tool mygo build -skip-installer` to build the standalone Windows executable. A workspace folder or notebook path can also be passed as the first argument, for example `go run . "C:\analysis\customer_orders.ipynb"`.

## Desktop updates

Updater-enabled releases check for updates shortly after startup and once a day while PyXPL is open. Use **Help → Check for Updates…**, **About**, or the command palette to check manually. After installing an update, save your notebooks and finish any running cells before choosing **Restart to Update…**. Restarting closes the current Python sessions.

To prepare the first updater-enabled release:

1. On Windows, generate a dedicated signing key with `go tool mygo keygen -o "$env:APPDATA\mygo\update-keys\pyxpl"`. Keep a secure backup and reuse the same key for future releases.
2. Set the GitHub Actions secret `MYGO_UPDATER_PRIVATE_KEY` to the contents of `mygo-update.key` and the repository variable `PYXPL_UPDATE_PUBLIC_KEY` to the contents of `mygo-update.pub`.
3. Use a public GitHub release repository. The workflow uses the current repository by default. For a separate public repository, set `PYXPL_RELEASE_REPOSITORY` and a `PYXPL_RELEASE_TOKEN` secret with permission to write its releases.
4. Set the version in `mygo.json` and run **Draft desktop release** from the default branch. Review and publish the `desktop-v<version>` draft with the signed archives, update manifests, and installers for Windows amd64 and arm64.
5. Install the first updater-enabled release manually. Check delivery by publishing a newer release signed with the same key and updating from the first release.

See the [MyGo auto-update documentation](https://mygo.run/docs/updates) for details about the signed update feed.

## Project layout

- `main.go` and `mygo.json` are the desktop entry point and packaging configuration.
- `backend/api` assembles the `Workbench` service, and `backend/gateway` connects it to the native window and WebView.
- `backend/internal/workspace` handles notebook persistence and file browsing. `backend/internal/python` manages interpreters, kernels, and the language server and embeds the Python bridge.
- `web/` contains the embedded frontend. `app.js` wires the UI, `components/` contains reusable rendering, and `lib/` contains the IPC client and feature modules for cells, editor integration, kernel controls, settings, and workspace navigation.

## Notebook workflow

1. Open the sample notebook or a local workspace folder. Open multiple `.ipynb` notebooks in tabs and preview Parquet, CSV, TSV, or text files in the Explorer. Parquet previews show up to 100 rows and use `pyarrow` in the default Python environment.
2. Add, edit, move, or delete Python and Markdown cells. Use **Ctrl+Enter** to run a cell, **Shift+Enter** to run and advance, and **Run all** to execute code cells in order.
3. Inspect variables and installed packages in the Inspector. Use the console to query or modify the active notebook’s variables. Saved text output, static images, and HTML tables appear beneath code cells.
4. Use **Ctrl+S** to save, or **Ctrl+Shift+S** to save a copy. Each notebook gets its own Python session. Relative Python paths resolve from the notebook’s folder when its kernel starts.

PyXPL remembers the Python interpreter you select or run for each saved notebook and restores it when you reopen that file. Use **Use default** in the kernel picker to clear the remembered choice. Interpreter paths are stored locally, outside the notebook file.

On restart, PyXPL restores your last workspace and its open saved notebook tabs in order, returning to the last active notebook. Each tab uses its remembered interpreter and starts a fresh kernel when you run code. Passing a folder or notebook path at launch opens that location instead.

### WSL workspaces on Windows

Choose **Open WSL Folder…** from the workspace menu, select an installed distribution, and browse to the Linux folder you want to open. Use the kernel picker to select a project virtual environment or enter an absolute Linux Python path. That environment needs `ipykernel` installed. Notebook code runs in the selected distribution with the notebook's Linux folder as its working directory.

The workspace, tabs, and Linux interpreter choices are restored on restart. The ty language server runs inside the distro and resolves imports using the notebook's selected Python environment. Use **Install ty** to install it into that environment.

PyXPL runs local Python kernels and supports notebook format 4. Markdown rendering covers common headings, emphasis, lists, and code. Interactive IPython widgets, remote kernels, and a debugger are outside this version’s scope.

## AI cell edits

Open **Settings → AI** to choose a provider and select a model from its live catalog. PyXPL lists models suited to cell editing and remembers a separate choice for each provider. Choose **Default** to use the configured default model, or refresh the list to check for new models. OpenAI needs `OPENAI_API_KEY` to list the models available to your account. OpenCode Go publishes a public list, and inference requires a subscription key.

Use **Thinking effort** to select a reasoning level when the model advertises supported levels. **Model default** uses the provider's existing setting.

On Windows, enter your OpenCode Go API key and click **Save key** to store it in Windows Credential Manager. Use **Remove saved key** to delete it. The saved key takes precedence over `OPENCODE_API_KEY`.

Choose **Use environment** to select the provider with `PYXPL_AI_PROVIDER` and inherit `PYXPL_AI_MODEL` when the model field is blank. The environment also supplies credentials for OpenAI and for OpenCode Go when there is no saved key.

| Provider | `PYXPL_AI_PROVIDER` | API key variable | Default model |
| --- | --- | --- | --- |
| OpenAI | `openai` (default) | `OPENAI_API_KEY` | `gpt-5.4-mini` |
| [OpenCode Go](https://opencode.ai/docs/console/go/) | `opencode-go` | `OPENCODE_API_KEY` | `gpt-5.6-luna` |
| [Codex (local)](https://learn.chatgpt.com/docs/app-server) | `codex` | Existing Codex ChatGPT login | Codex default |

Use a model that supports the Responses API, function calling, and structured output. Use an API key from a workspace with a Go subscription for OpenCode Go.

For **Codex (local)**, use a Codex release that supports isolated dynamic tools. On Windows, PyXPL can find the installed Codex desktop app even when it is absent from `PATH`. PyXPL can also find the CLI on `PATH`, or you can set `PYXPL_CODEX_PATH` to an absolute executable path. Run `codex login` and choose ChatGPT sign-in if you aren't already signed in. PyXPL uses that login and loads the model list from Codex.

PyXPL starts Codex in a temporary directory and requires it to confirm an isolated session with no execution environment before sending the cell. With workspace access enabled, the session can only request files via PyXPL's read-only workspace tools. With workspace access disabled, the session receives no tools. PyXPL blocks this provider when Codex reports administrator-managed hooks because those hooks can run outside the tool list.

Select a cell, click **AI Edit** in the notebook toolbar, and describe the change. The dialog starts with your saved provider, model, and thinking effort. You can change any of them for that dialog without updating Settings. Review the proposed diff, then click **Apply edit**. Use **Ctrl+Z** in the cell to undo the edit in one step.

**Include notebook context** shares the open notebook's cell sources, including unsaved changes, and short text output previews. Large notebooks prioritize cells near the selection and may include excerpts. With **Allow read-only workspace file access** enabled, the model can also browse the open workspace and request UTF-8 files up to 48 KiB. PyXPL excludes hidden entries, common credential files, and symlink paths. Clear both checkboxes to send only the selected cell and your instruction.
