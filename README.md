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

PyXPL runs local Python kernels and supports notebook format 4. Markdown rendering covers common headings, emphasis, lists, and code. Interactive IPython widgets, remote kernels, and a debugger are outside this version’s scope.
