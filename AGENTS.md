# Repository Guidelines

## Project Structure

PyXPL is a Go desktop app for local Jupyter notebooks. The root `main.go` embeds the frontend and packaging manifest and hands off to `backend/api`, which assembles the WebView's `Workbench` service. `backend/gateway` owns MyGo window, dialog, and file-watch integration. Notebook and file operations live in `backend/internal/workspace`. Kernel, interpreter, and language-server operations live in `backend/internal/python`, alongside the embedded JSON-lines bridge to `ipykernel`. Shared response types live in `backend/pkg/dto`. The embedded frontend starts in `web/app.js`, which wires feature modules in `web/lib` and reusable rendering in `web/components`. Keep notebook cells in `web/lib/notebook`, editor integration in `web/lib/editor`, kernel controls in `web/lib/kernel`, settings and layout in `web/lib/settings`, and workspace navigation in `web/lib/workspace`. Tests sit alongside their packages. Python dependencies are in `requirements.txt` and packaging settings are in `mygo.json`.

## Build, Test, and Development

Use Go 1.27.4 or newer, Python with `ipykernel`, and WebView2 on Windows.

- Create a local Python environment with `python -m venv .venv`, then run `.\.venv\Scripts\python.exe -m pip install -r requirements.txt` in PowerShell.
- Run `go run .` to open the desktop app. Pass a folder or `.ipynb` path as the first argument to open it directly.
- Run `go test ./...` for the default Go tests.
- Run `go tool mygo build -skip-installer` to produce the standalone Windows executable in `dist/windows-amd64/`.

## Coding Style

Format Go with `gofmt`. Use Go’s capitalization rules for exported and package-private names. Match the existing four-space Python indentation and two-space frontend indentation. Keep notebook persistence in the Go workspace package, Jupyter protocol handling in the Python bridge, and UI composition in `web/app.js`. Update both sides when changing an IPC method or JSON field.

## Testing

Use Go’s `testing` package and name tests `Test<Behavior>` in `*_test.go` files. The default suite checks notebook round-tripping and external edit conflicts. With a working Jupyter environment, run `$env:PYXPL_TEST_JUPYTER='1'; go test -v ./...` to check kernel state, outputs, interruption, and restart. For UI changes, check the affected workflow in the Windows desktop app.

## Commits and Pull Requests

Use short, imperative summaries such as `Preserve notebook metadata on save`. In a pull request, describe the user-visible change, list the checks you ran, link a related issue when available, and attach a screenshot for layout changes.

## Security and Build Artifacts

Keep `dist/`, `.runtime/`, and `.venv/` out of commits. If endpoint protection quarantines a build, record the detection name and file path for the security team’s review.
