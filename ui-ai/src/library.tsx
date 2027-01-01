import { Plot } from "./Plot";
import React from "react";
import { action, createLibrary, defineComponent, reactive, useStateField, useTriggerAction } from "@openuidev/react-lang";
import { z } from "zod/v4";

function formatNumber(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value);
  }
  return value == null ? "—" : String(value);
}

const anyChild = z.any();

const Stack = defineComponent({
  name: "Stack",
  description: "Vertical layout stack for dashboard sections.",
  props: z.object({
    children: z.array(anyChild),
    gap: z.enum(["sm", "md", "lg"]).optional(),
  }),
  component: ({ props, renderNode }) => (
    <div className={`openui-stack openui-gap-${props.gap || "md"}`}>
      {(props.children || []).map((child: unknown, i: number) => (
        <React.Fragment key={i}>{renderNode(child)}</React.Fragment>
      ))}
    </div>
  ),
});

const Row = defineComponent({
  name: "Row",
  description: "Horizontal flex row for KPI cards or side-by-side charts and filters.",
  props: z.object({
    children: z.array(anyChild),
    gap: z.enum(["sm", "md", "lg"]).optional(),
    wrap: z.boolean().optional(),
  }),
  component: ({ props, renderNode }) => (
    <div
      className={`openui-row openui-gap-${props.gap || "md"} ${props.wrap !== false ? "openui-wrap" : ""}`}
    >
      {(props.children || []).map((child: unknown, i: number) => (
        <div className="openui-row-item" key={i}>
          {renderNode(child)}
        </div>
      ))}
    </div>
  ),
});

const Grid = defineComponent({
  name: "Grid",
  description: "Responsive multi-column grid for cards and charts.",
  props: z.object({
    children: z.array(anyChild),
    columns: z.number().min(1).max(4).optional(),
  }),
  component: ({ props, renderNode }) => (
    <div
      className="openui-grid"
      style={{ gridTemplateColumns: `repeat(${Math.min(Math.max(props.columns || 2, 1), 4)}, minmax(0, 1fr))` }}
    >
      {(props.children || []).map((child: unknown, i: number) => (
        <div key={i} className="openui-grid-item">
          {renderNode(child)}
        </div>
      ))}
    </div>
  ),
});

const Card = defineComponent({
  name: "Card",
  description: "Bordered dashboard card container with an optional title and subtitle.",
  props: z.object({
    title: z.string().optional(),
    subtitle: z.string().optional(),
    children: z.array(anyChild),
  }),
  component: ({ props, renderNode }) => (
    <section className="openui-card">
      {(props.title || props.subtitle) && (
        <header className="openui-card-head">
          {props.title && <h3 className="openui-card-title">{props.title}</h3>}
          {props.subtitle && <p className="openui-card-subtitle">{props.subtitle}</p>}
        </header>
      )}
      <div className="openui-card-body">
        {(props.children || []).map((child: unknown, i: number) => (
          <React.Fragment key={i}>{renderNode(child)}</React.Fragment>
        ))}
      </div>
    </section>
  ),
});

const Heading = defineComponent({
  name: "Heading",
  description: "Section or dashboard title text.",
  props: z.object({
    text: z.string(),
    level: z.enum(["h1", "h2", "h3"]).optional(),
  }),
  component: ({ props }) => {
    const level = props.level || "h2";
    if (level === "h1") return <h1 className="openui-h1">{props.text}</h1>;
    if (level === "h3") return <h3 className="openui-h3">{props.text}</h3>;
    return <h2 className="openui-h2">{props.text}</h2>;
  },
});

const Text = defineComponent({
  name: "Text",
  description: "Plain body text or muted caption.",
  props: z.object({
    text: z.string(),
    muted: z.boolean().optional(),
  }),
  component: ({ props }) => (
    <p className={props.muted ? "openui-text openui-muted" : "openui-text"}>{props.text}</p>
  ),
});

const Callout = defineComponent({
  name: "Callout",
  description: "Highlighted insight, note, or warning box.",
  props: z.object({
    title: z.string().optional(),
    text: z.string(),
    tone: z.enum(["info", "success", "warning", "danger"]).optional(),
  }),
  component: ({ props }) => (
    <div className={`openui-callout openui-tone-${props.tone || "info"}`}>
      {props.title && <strong>{props.title}</strong>}
      <span>{props.text}</span>
    </div>
  ),
});

const StatCard = defineComponent({
  name: "StatCard",
  description: "Single KPI metric card with label, value, and optional delta/trend.",
  props: z.object({
    label: z.string(),
    value: z.union([z.string(), z.number()]),
    delta: z.string().optional(),
    tone: z.enum(["neutral", "positive", "negative"]).optional(),
  }),
  component: ({ props }) => (
    <div className="openui-stat">
      <div className="openui-stat-label">{props.label}</div>
      <div className="openui-stat-value">{formatNumber(props.value)}</div>
      {props.delta && (
        <div className={`openui-stat-delta openui-delta-${props.tone || "neutral"}`}>
          {props.delta}
        </div>
      )}
    </div>
  ),
});

const BarChart = defineComponent({
  name: "BarChart",
  description: "Vertical SVG bar chart taking an array of row objects plus xKey and yKey.",
  props: z.object({
    title: z.string().optional(),
    data: z.array(z.record(z.string(), z.any())),
    xKey: z.string(),
    yKey: z.string(),
    color: z.string().optional(),
    height: z.number().min(120).max(480).optional(),
  }),
  component: ({ props }) => <Plot {...props} bars series={[props.yKey]} />,
});

const LineChart = defineComponent({
  name: "LineChart",
  description: "SVG line chart taking an array of row objects plus xKey and yKeys (array of numeric field names).",
  props: z.object({
    title: z.string().optional(),
    data: z.array(z.record(z.string(), z.any())),
    xKey: z.string(),
    yKeys: z.array(z.string()).min(1),
    height: z.number().min(120).max(480).optional(),
  }),
  component: ({ props }) => <Plot {...props} series={props.yKeys || []} />,
});

const Table = defineComponent({
  name: "Table",
  description: "Scrollable data table displaying an array of row objects.",
  props: z.object({
    title: z.string().optional(),
    columns: z.array(z.string()).optional(),
    data: z.array(z.record(z.string(), z.any())),
    maxRows: z.number().min(1).max(200).optional(),
  }),
  component: ({ props }) => {
    const rows = Array.isArray(props.data) ? props.data : [];
    const limit = props.maxRows || 50;
    const shown = rows.slice(0, limit);
    const cols =
      Array.isArray(props.columns) && props.columns.length
        ? props.columns
        : shown.length
          ? Object.keys(shown[0])
          : [];
    const numeric = new Set(cols.filter(col => typeof shown.find(row => row?.[col] != null)?.[col] === "number"));
    return (
      <div className="openui-table-wrap">
        {props.title && <div className="openui-chart-title">{props.title}</div>}
        {cols.length === 0 ? (
          <div className="openui-chart-empty">No rows</div>
        ) : (
          <div className="openui-table-scroll">
            <table className="openui-table">
              <thead>
                <tr>
                  {cols.map((col) => (
                    <th key={col} className={numeric.has(col) ? "openui-number" : undefined}>{col}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shown.map((row, ri) => (
                  <tr key={ri}>
                    {cols.map((col) => (
                      <td key={col} className={numeric.has(col) ? "openui-number" : undefined}>{formatNumber(row?.[col])}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {rows.length > shown.length && (
          <div className="openui-table-note">
            Showing {shown.length} of {rows.length} rows
          </div>
        )}
      </div>
    );
  },
});

const Select = defineComponent({
  name: "Select",
  description: "Dropdown filter control bound to a reactive $variable.",
  props: z.object({
    label: z.string().optional(),
    value: reactive(z.string()),
    options: z.array(z.string()),
  }),
  component: ({ props, id }) => {
    const { value, setValue } = useStateField(id, props.value);
    const current = value ?? "";
    return (
      <label className="openui-field" htmlFor={id}>
        {props.label && <span>{props.label}</span>}
        <select
          id={id}
          value={String(current)}
          onChange={(e) => setValue(e.target.value)}
        >
          {(props.options || []).map((opt) => (
            <option key={opt} value={opt}>
              {opt}
            </option>
          ))}
        </select>
      </label>
    );
  },
});

const TextInput = defineComponent({
  name: "TextInput",
  description: "Single-line text input bound to a reactive $variable.",
  props: z.object({
    label: z.string().optional(),
    value: reactive(z.string()),
    placeholder: z.string().optional(),
  }),
  component: ({ props, id }) => {
    const { value, setValue } = useStateField(id, props.value);
    const current = value ?? "";
    return (
      <label className="openui-field" htmlFor={id}>
        {props.label && <span>{props.label}</span>}
        <input
          id={id}
          type="text"
          value={String(current)}
          placeholder={props.placeholder}
          onChange={(e) => setValue(e.target.value)}
        />
      </label>
    );
  },
});

const Button = defineComponent({
  name: "Button",
  description: "Action button that triggers an OpenUI action.",
  props: z.object({
    label: z.string(),
    action: action().optional(),
  }),
  component: ({ props }) => {
    const triggerAction = useTriggerAction();
    return (
      <button
        type="button"
        className="openui-btn"
        onClick={() => triggerAction(props.label, undefined, props.action)}
      >
        {props.label}
      </button>
    );
  },
});

export const pyxplOpenUILibrary = createLibrary({
  root: "Stack",
  components: [
    Stack,
    Row,
    Grid,
    Card,
    Heading,
    Text,
    Callout,
    StatCard,
    BarChart,
    LineChart,
    Table,
    Select,
    TextInput,
    Button,
  ],
});
