"""JSON-lines transport between Go and a local Jupyter Python kernel."""

import ast
import concurrent.futures
import importlib.metadata
import importlib.util
import json
import os
import queue
import subprocess
import sys
import sysconfig
import threading
import time


def environment_name():
    prefix = os.path.normpath(sys.prefix)
    if os.path.isdir(os.path.join(prefix, "conda-meta")):
        conda_prefix = os.environ.get("CONDA_PREFIX")
        conda_env = os.environ.get("CONDA_DEFAULT_ENV")
        if conda_env and conda_prefix and os.path.normcase(os.path.normpath(conda_prefix)) == os.path.normcase(prefix):
            return conda_env
        name = os.path.basename(prefix)
        parent = os.path.basename(os.path.dirname(prefix))
        if parent.lower() != "envs" and any(token in name.lower() for token in ("conda", "mamba", "miniforge")):
            return "base"
        return name
    if sys.prefix != getattr(sys, "base_prefix", sys.prefix) or hasattr(sys, "real_prefix"):
        return os.path.basename(prefix)
    return ""


def environment():
    packages = [
        {"name": dist.metadata.get("Name", ""), "version": dist.version}
        for dist in importlib.metadata.distributions()
    ]
    library_roots = {}
    for key, kind in (
        ("stdlib", "Standard library"),
        ("platstdlib", "Standard library"),
        ("purelib", "Site packages"),
        ("platlib", "Site packages"),
    ):
        path = sysconfig.get_path(key)
        if path and os.path.isdir(path):
            library_roots.setdefault(os.path.normcase(path), {"path": path, "kind": kind})

    dlls = os.path.join(sys.base_prefix, "DLLs")
    if os.path.isdir(dlls):
        library_roots.setdefault(os.path.normcase(dlls), {"path": dlls, "kind": "Extension modules"})

    return {
        "python": sys.executable,
        "libraryRoots": list(library_roots.values()),
        "version": sys.version.split()[0],
        "env": environment_name(),
        "jupyter": importlib.util.find_spec("ipykernel") is not None,
        "packages": sorted(packages, key=lambda entry: entry["name"].lower()),
    }


def reply(**message):
    print(json.dumps(message, ensure_ascii=True, default=str), flush=True)


DATAFRAME_PREVIEW_SOURCE = '''
import json

def dataframe_preview(frame):
    height, width = frame.shape
    preview = frame.iloc[:100, :40] if type(frame).__module__ == "pandas.core.frame" else frame[:100, :40]
    columns = [str(column) for column in preview.columns]
    dtypes = [str(dtype) for dtype in preview.dtypes]
    rows = []
    size = 0
    source = preview.itertuples(index=False, name=None) if hasattr(preview, "itertuples") else preview.iter_rows()
    for row in source:
        cells = []
        for value in row:
            if type(value).__module__ == "numpy" and type(value).__name__ == "ndarray":
                value = value.tolist()
            if isinstance(value, (dict, list, tuple)):
                try:
                    text = json.dumps(value, ensure_ascii=True, default=str)
                except (TypeError, ValueError, RecursionError):
                    text = str(value)
            else:
                text = str(value)
            if len(text) > 250_000:
                text = text[:250_000] + "… (value exceeds preview limit)"
            cells.append(text)
        row_size = len(json.dumps(cells))
        if size + row_size > 1_500_000:
            break
        size += row_size
        rows.append(cells)
    return {"shape": [height, width], "columns": columns, "dtypes": dtypes, "rows": rows}

'''


INSPECTOR_SOURCE = DATAFRAME_PREVIEW_SOURCE + '''
from itertools import islice

SPECIAL_NAMES = {"In", "Out", "_", "__", "___"}
FRAME_TYPES = {("polars.dataframe.frame", "DataFrame"), ("pandas.core.frame", "DataFrame")}
CHILD_LIMIT = 100

def dataframe(value):
    kind = type(value)
    return (kind.__module__, kind.__name__) in FRAME_TYPES

def complete_columns(name, prefix, kind):
    namespace = get_ipython().user_ns
    candidates = [namespace.get(name)] if name else namespace.values()
    frames = [frame for frame in candidates if dataframe(frame)
              and (not kind or type(frame).__module__.startswith(kind + "."))]
    if not frames:
        return None
    prefix = prefix.casefold()
    matches = {}
    for frame in frames:
        for column in frame.columns:
            if isinstance(column, str) and column.casefold().startswith(prefix):
                matches[column] = None
                if len(matches) == 80:
                    return list(matches)
    return list(matches)

def describe(name, value):
    kind = type(value)
    frame = dataframe(value)
    if frame:
        preview = " × ".join(map(str, value.shape))
    elif kind in (dict, list, tuple, set, range):
        preview = f"{len(value):,} items"
    elif kind is str:
        preview = repr(value[:80]) + ("…" if len(value) > 80 else "")
    elif kind in (int, float, complex, bool, type(None)):
        preview = repr(value)[:100]
    else:
        preview = ""
    return {"name": name, "type": kind.__name__, "value": preview,
            "expandable": frame or (kind in (dict, list, tuple) and bool(value)),
            "dataframe": frame}

def frame_children(value):
    def schema_type(dtype):
        kind = type(dtype).__name__
        if kind == "Struct":
            return {field.name: schema_type(field.dtype) for field in dtype.fields}
        if kind in ("Array", "List"):
            return {kind: schema_type(dtype.inner)}
        return str(dtype)

    polars = type(value).__module__ == "polars.dataframe.frame"
    columns = list(value.columns)
    dtypes = [str(dtype) for dtype in value.dtypes]
    schema = {name: schema_type(dtype) for name, dtype in value.schema.items()} if polars else dict(zip(columns, dtypes))
    return {"shape": value.shape, "height": value.shape[0], "width": value.shape[1],
            "columns": columns, "dtypes": dtypes, "schema": schema}

def inspect_value(name, path, view):
    value = get_ipython().user_ns[name]
    for index in path:
        if type(index) is not int or not 0 <= index < CHILD_LIMIT:
            raise ValueError("Invalid variable path")
        if dataframe(value):
            value = frame_children(value)
        if type(value) is dict:
            value = next(islice(value.values(), index, None))
        elif type(value) in (list, tuple):
            value = value[index]
        else:
            raise ValueError("Variable contents changed")
    if view:
        if not dataframe(value):
            raise ValueError("Variable is no longer a dataframe")
        return dataframe_preview(value)
    if dataframe(value):
        value = frame_children(value)
    if type(value) is dict:
        def key_label(key):
            if type(key) in (str, bool, int, float, type(None)):
                return str(key)[:120]
            return "[" + type(key).__name__ + "]"
        children = [describe(key_label(key), item) for key, item in islice(value.items(), CHILD_LIMIT)]
    elif type(value) in (list, tuple):
        children = [describe(f"[{index}]", item) for index, item in enumerate(value[:CHILD_LIMIT])]
    else:
        raise ValueError("Variable is no longer expandable")
    return {"children": children, "total": len(value)}

def inspect_variables():
    """Runs inside the notebook kernel with a separate local namespace."""
    items = []
    for name, value in list(get_ipython().user_ns.items()):
        special = name in SPECIAL_NAMES
        if (name.startswith("_") and not special) or name in {"get_ipython", "exit", "quit", "open"}:
            continue
        kind = type(value).__name__
        if kind in {"module", "function", "builtin_function_or_method", "type"}:
            continue
        try:
            items.append({**describe(name, value), "special": special})
        except Exception:
            continue
    ordinary = sorted((item for item in items if not item["special"]), key=lambda item: item["name"].lower())
    return ordinary[:200] + [item for item in items if item["special"]]
'''


# Supply the inspector as a user expression so it does not populate user globals
# or advance the notebook's execution counter.
def variable_expression(expression):
    return (
        "(lambda scope: (exec(" + repr(INSPECTOR_SOURCE) +
        ", scope), __import__('json').dumps(" + expression + "))[1])({'get_ipython': get_ipython})"
    )


VARIABLE_EXPRESSION = variable_expression("scope['inspect_variables']()")

DATAFRAME_FORMATTER_SOURCE = DATAFRAME_PREVIEW_SOURCE + '''
from IPython.core.formatters import JSONFormatter

def nested_type(dtype, depth=0):
    if depth >= 40:
        return {}
    kind = type(dtype).__name__
    if kind == "Struct":
        return {"fields": [
            {"name": field.name, **nested_type(field.dtype, depth + 1)}
            for field in dtype.fields
        ]}
    if kind in ("List", "Array"):
        return {"item": nested_type(dtype.inner, depth + 1)}
    return {}

def dataframe_schema(frame):
    columns = {name: nested_type(dtype) for name, dtype in frame.schema.items()}
    nested = {name: schema for name, schema in columns.items() if schema}
    return nested or None

mime = "application/vnd.pyxpl.polars-schema+json"
formatter = JSONFormatter(format_type=mime, print_method="_repr_pyxpl_polars_schema_")
formatter.for_type_by_name("polars.dataframe.frame", "DataFrame", dataframe_schema)
get_ipython().display_formatter.formatters[mime] = formatter

mime = "application/vnd.pyxpl.dataframe+json"
formatter = JSONFormatter(format_type=mime, print_method="_repr_pyxpl_dataframe_")
for module in ("polars.dataframe.frame", "pandas.core.frame"):
    formatter.for_type_by_name(module, "DataFrame", dataframe_preview)
get_ipython().display_formatter.formatters[mime] = formatter
'''

class KernelReset(Exception):
    """The kernel had to stop after ignoring an interrupt."""


class KernelBridge:
    def __init__(self):
        self.manager = None
        self.client = None
        self.lock = threading.Lock()
        self.stopping = threading.Event()
        self.interrupt_requested = threading.Event()
        self.interrupt_at = None

    def start(self, workspace_root):
        try:
            from jupyter_client import KernelManager
            import ipykernel  # noqa: F401
        except ImportError as error:
            raise RuntimeError(
                "This interpreter needs ipykernel. Install it with "
                "python -m pip install ipykernel, or choose a Jupyter-ready interpreter."
            ) from error

        with self.lock:
            if self.stopping.is_set():
                raise RuntimeError("The kernel is shutting down.")
            self.manager = KernelManager(kernel_name="python3")
            # Run the selected interpreter even when a user kernelspec names a
            # different environment.
            self.manager.kernel_spec.argv = [
                sys.executable, "-m", "ipykernel_launcher", "-f", "{connection_file}"
            ]
            self.manager.kernel_spec.env = {}
            self.manager.kernel_spec.interrupt_mode = "signal"
            self.manager.start_kernel(stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            self.client = self.manager.blocking_client()
            self.client.start_channels()
        self.client.wait_for_ready(timeout=20)
        startup_source = DATAFRAME_FORMATTER_SOURCE
        if workspace_root:
            startup_source = (
                "import sys\n"
                f"if {workspace_root!r} not in sys.path:\n"
                f"    sys.path.append({workspace_root!r})\n"
                + startup_source
            )
        message_id = self.client.execute(
            "exec(" + repr(startup_source) + ", {'get_ipython': get_ipython})",
            silent=True, store_history=False, allow_stdin=False,
        )
        self.shell_reply(message_id)

    def execute(self, source, bundled_runtime, workspace_root):
        interpreter = {"python": sys.executable, "bundledRuntime": bundled_runtime}
        try:
            if self.client is None:
                self.start(workspace_root)
            reply(started=True)
            if self.interrupt_requested.is_set():
                reply(result={"status": "interrupted", "outputs": [], "variables": self.variables(), **interpreter})
                return

            message_id = self.client.execute(source, allow_stdin=False, stop_on_error=True)
            if self.interrupt_requested.is_set():
                self.interrupt()
            outputs = self.collect_outputs(message_id)
            result = self.shell_reply(message_id)
            variables = self.variables() if not self.stopping.is_set() else []
            reply(result={
                "executionCount": result.get("execution_count"),
                "status": result.get("status"),
                "outputs": outputs,
                "variables": variables,
                **interpreter,
            })
        except KernelReset:
            self.reset()
            reply(result={
                "status": "reset",
                "outputs": [{
                    "output_type": "stream", "name": "stderr",
                    "text": "The kernel did not respond to the interrupt and was stopped. Run a cell to start a fresh session.",
                }],
                "variables": [],
                **interpreter,
            })
        except Exception as error:
            if self.manager is not None and (
                self.client is None or not self.manager.is_alive() or isinstance(error, RuntimeError)
            ):
                self.reset()
            reply(error=str(error) or type(error).__name__)

    def collect_outputs(self, message_id):
        outputs = []
        display_ids = {}
        clear_pending = False
        size = 0
        truncated = False
        while not self.stopping.is_set():
            if self.interrupt_at is not None and time.monotonic() - self.interrupt_at >= 3:
                raise KernelReset()
            try:
                message = self.client.get_iopub_msg(timeout=0.4)
            except queue.Empty:
                if not self.manager.is_alive():
                    raise RuntimeError("The Jupyter kernel stopped. Run the cell again to start a new kernel.")
                continue
            if message["parent_header"].get("msg_id") != message_id:
                continue
            kind, content = message["msg_type"], message["content"]
            if kind == "status" and content.get("execution_state") == "idle":
                return outputs
            if kind == "clear_output":
                clear_pending = content.get("wait", False)
                if not clear_pending:
                    outputs, display_ids, size, truncated = [], {}, 0, False
                continue
            if kind not in {"stream", "error", "display_data", "execute_result", "update_display_data"}:
                continue
            if clear_pending:
                outputs, display_ids, clear_pending, size, truncated = [], {}, False, 0, False
            fields = {
                "stream": ("name", "text"),
                "error": ("ename", "evalue", "traceback"),
                "display_data": ("data", "metadata"),
                "update_display_data": ("data", "metadata"),
                "execute_result": ("data", "metadata", "execution_count"),
            }[kind]
            output = {key: content[key] for key in fields if key in content}
            output["output_type"] = "display_data" if kind == "update_display_data" else kind
            size += len(json.dumps(output, ensure_ascii=True, default=str))
            if size > 8_000_000 or len(outputs) >= 2500:
                if not truncated:
                    outputs.append({"output_type": "stream", "name": "stderr", "text": "Output truncated by PyXPL.\n"})
                    truncated = True
                continue
            display_id = content.get("transient", {}).get("display_id")
            if kind == "update_display_data":
                for index in display_ids.get(display_id, []):
                    outputs[index] = {**outputs[index], "data": output["data"], "metadata": output["metadata"]}
            else:
                if display_id:
                    display_ids.setdefault(display_id, []).append(len(outputs))
                outputs.append(output)
        raise RuntimeError("The kernel was stopped.")

    def shell_reply(self, message_id):
        while not self.stopping.is_set():
            message = self.client.get_shell_msg(timeout=12)
            if message["parent_header"].get("msg_id") == message_id:
                return message["content"]
        raise RuntimeError("The kernel was stopped.")

    def variables(self):
        try:
            return self.variable_query(VARIABLE_EXPRESSION)
        except (RuntimeError, KeyError, ValueError, SyntaxError, queue.Empty):
            return []

    def variable_query(self, expression):
        message_id = self.client.execute(
            "", silent=True, store_history=False, user_expressions={"variables": expression}, allow_stdin=False
        )
        result = self.shell_reply(message_id)["user_expressions"]["variables"]
        if result["status"] != "ok":
            raise RuntimeError(result.get("evalue") or "Unable to inspect variables")
        return json.loads(ast.literal_eval(result["data"]["text/plain"]))

    def inspect_variable(self, request):
        try:
            if self.client is None or self.manager is None or not self.manager.is_alive():
                raise RuntimeError("Run a cell to start the kernel")
            expression = VARIABLE_EXPRESSION
            if "name" in request:
                args = (request["name"], request["path"], request["view"])
                expression = variable_expression("scope['inspect_value'](*" + repr(args) + ")")
            reply(result=self.variable_query(expression))
        except Exception as error:
            reply(error=str(error) or "Unable to inspect variables")

    def complete(self, source, cursor):
        try:
            if self.client is None or self.manager is None or not self.manager.is_alive():
                reply(result={"matches": [], "start": cursor, "end": cursor})
                return
            message_id = self.client.complete(source, cursor)
            content = self.shell_reply(message_id)
            meta = content.get("metadata", {})
            types = {}
            for item in meta.get("_jupyter_types_experimental", []) or []:
                if isinstance(item, dict) and item.get("text"):
                    types[item["text"]] = item.get("type", "")
            reply(result={
                "matches": content.get("matches", [])[:80],
                "start": content.get("cursor_start", cursor),
                "end": content.get("cursor_end", cursor),
                "types": types,
            })
        except Exception:
            reply(result={"matches": [], "start": cursor, "end": cursor})

    def complete_columns(self, name, prefix, kind):
        try:
            args = (name, prefix, kind)
            expression = variable_expression("scope['complete_columns'](*" + repr(args) + ")")
            reply(result=self.variable_query(expression))
        except Exception:
            reply(result=[])

    def inspect(self, source, cursor):
        try:
            if self.client is None or self.manager is None or not self.manager.is_alive():
                reply(result={"found": False, "text": ""})
                return
            message_id = self.client.inspect(source, cursor, detail_level=0)
            content = self.shell_reply(message_id)
            found = bool(content.get("found"))
            text = content.get("data", {}).get("text/plain", "") if found else ""
            reply(result={"found": found, "text": text})
        except Exception:
            reply(result={"found": False, "text": ""})

    def interrupt(self):
        if self.interrupt_at is None:
            self.interrupt_at = time.monotonic()
        self.interrupt_requested.set()
        with self.lock:
            if self.manager is not None and self.manager.has_kernel:
                self.manager.interrupt_kernel()

    def reset(self):
        with self.lock:
            if self.client is not None:
                self.client.stop_channels()
                self.client = None
            if self.manager is not None:
                if self.manager.has_kernel:
                    self.manager.shutdown_kernel(now=True)
                self.manager = None


def serve():
    bridge = KernelBridge()
    worker = concurrent.futures.ThreadPoolExecutor(max_workers=1)
    try:
        for line in sys.stdin:
            request = json.loads(line)
            if request["op"] == "interrupt":
                bridge.interrupt()
            elif request["op"] == "execute":
                bridge.interrupt_at = None
                bridge.interrupt_requested.clear()
                worker.submit(
                    bridge.execute, request["source"], request.get("bundledRuntime", False),
                    request.get("workspaceRoot", ""),
                )
            elif request["op"] == "complete":
                worker.submit(bridge.complete, request["source"], int(request.get("cursor", 0)))
            elif request["op"] == "complete_columns":
                worker.submit(bridge.complete_columns, request["name"], request["prefix"], request["kind"])
            elif request["op"] == "inspect":
                worker.submit(bridge.inspect, request["source"], int(request.get("cursor", 0)))
            elif request["op"] == "variable":
                worker.submit(bridge.inspect_variable, request)
    finally:
        bridge.stopping.set()
        worker.shutdown(wait=True, cancel_futures=True)
        bridge.reset()


def parquet_preview(path):
    try:
        from pyarrow import types as pa_types
        from pyarrow.parquet import ParquetFile
    except ImportError:
        sys.exit("Install pyarrow in PyXPL's default Python environment (python -m pip install pyarrow).")

    row_limit = 100
    value_limit = 512
    json_limit = 64 * 1024
    try:
        with ParquetFile(path) as file:
            schema = file.schema_arrow
            rows = [schema.names]
            types = [str(field.type) for field in schema]
            is_nested = [
                pa_types.is_nested(field.type)
                for field in schema
            ]
            total_rows = file.metadata.num_rows
            truncated = total_rows > row_limit
            remaining = row_limit
            for batch in file.iter_batches(batch_size=row_limit):
                columns = batch.columns
                for index in range(min(batch.num_rows, remaining)):
                    row = []
                    for col_idx, column in enumerate(columns):
                        scalar = column[index]
                        if not scalar.is_valid:
                            text = "null"
                        elif is_nested[col_idx]:
                            text = json.dumps(scalar.as_py(), default=str, ensure_ascii=False)
                            if len(text) > json_limit:
                                text = text[:json_limit] + "…"
                                truncated = True
                        else:
                            text = str(scalar)
                            if len(text) > value_limit:
                                text = text[:value_limit] + "…"
                                truncated = True
                        row.append(text)
                    rows.append(row)
                remaining = row_limit - (len(rows) - 1)
                if remaining == 0:
                    break
    except (OSError, ValueError) as error:
        sys.exit(str(error))
    return {"rows": rows, "types": types, "totalRows": total_rows, "truncated": truncated}


if __name__ == "__main__":
    if sys.argv[1] == "environment":
        print(json.dumps(environment(), ensure_ascii=True))
    elif sys.argv[1] == "parquet-preview":
        print(json.dumps(parquet_preview(sys.argv[2])))
    else:
        serve()
