import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { Renderer, type ActionEvent } from "@openuidev/react-lang";
import { pyxplOpenUILibrary } from "./library";
import "./styles.css";

interface MountOptions {
  response: string | null;
  isStreaming?: boolean;
  initialState?: Record<string, any>;
  onStateUpdate?: (state: Record<string, unknown>) => void;
  onError?: (errors: unknown[]) => void;
  onAction?: (event: ActionEvent) => void;
  toolProvider?: Record<string, (args: Record<string, unknown>) => Promise<unknown>> | null;
}

function DashboardView(props: MountOptions) {
  const [errors, setErrors] = useState<string[]>([]);
  return (
    <div className="openui-root">
      <Renderer
        library={pyxplOpenUILibrary}
        response={props.response}
        isStreaming={Boolean(props.isStreaming)}
        initialState={props.initialState}
        toolProvider={props.toolProvider || undefined}
        onStateUpdate={props.onStateUpdate}
        onAction={props.onAction}
        onError={(errs) => {
          const list = Array.isArray(errs) ? errs : [];
          setErrors(
            list
              .filter((e: any) => e?.severity !== "warning")
              .map((e: any) => e?.message || String(e))
          );
          props.onError?.(list);
        }}
      />
      {errors.length > 0 && (
        <div className="openui-render-error">{errors.join("\n")}</div>
      )}
    </div>
  );
}

export function mount(container: HTMLElement, initialOptions: MountOptions) {
  const root = createRoot(container);
  let current = initialOptions;
  const render = () => root.render(<DashboardView {...current} />);
  render();
  return {
    update(next: Partial<MountOptions>) {
      current = { ...current, ...next };
      render();
    },
    unmount() {
      root.unmount();
    },
  };
}

export function systemPrompt(): string {
  try {
    return pyxplOpenUILibrary.prompt();
  } catch {
    return "";
  }
}

export const library = pyxplOpenUILibrary;
