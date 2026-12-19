import {defaultBook, newCell} from "./model.js";

export const sampleRows = [
  ["order_id", "channel", "amount"],
  ["1001", "Direct", "84.50"], ["1002", "Marketplace", "52.00"],
  ["1003", "Direct", "120.00"], ["1004", "Retail", "39.99"],
  ["1005", "Marketplace", "75.25"], ["1006", "Retail", "62.00"],
];
export const sampleReadme = "# Customer orders\n\nAn example notebook that groups a small set of customer orders by channel.\n\nRun the cells in order, then inspect the live variables or query them from the console.";
export const sampleVariables = [
  {name: "orders", type: "list", value: "6 items"},
  {name: "revenue", type: "dict", value: "3 items"},
  {name: "total", type: "float", value: "433.74"},
];

export function sampleBook() {
  const book = defaultBook();
  const csv = sampleRows.map((row) => "    " + JSON.stringify(row.join(",") + "\n")).join("\n");
  const setup = newCell("code", "import csv\nfrom collections import defaultdict\nfrom io import StringIO");
  const aggregate = newCell("code", "source = StringIO(\n" + csv + "\n)\norders = list(csv.DictReader(source))\n\nrevenue = defaultdict(float)\nfor order in orders:\n    revenue[order[\"channel\"]] += float(order[\"amount\"])\n\ntotal = round(sum(revenue.values()), 2)\nprint(f\"Total revenue: \${total:,.2f}\")");
  const display = newCell("code", "from IPython.display import HTML, display\n\nranking = sorted(revenue.items(), key=lambda row: row[1], reverse=True)\nrows = \"\".join(f\"<tr><td>{channel}</td><td>\${amount:,.2f}</td></tr>\"\n               for channel, amount in ranking)\ndisplay(HTML(f\"<table><tr><th>Channel</th><th>Revenue</th></tr>{rows}</table>\"))");
  setup.execution_count = 1;
  aggregate.execution_count = 2;
  aggregate.outputs = [{output_type: "stream", name: "stdout", text: "Total revenue: $433.74\n"}];
  display.execution_count = 3;
  display.outputs = [{output_type: "display_data", metadata: {}, data: {"text/html": "<table><tr><th>Channel</th><th>Revenue</th></tr><tr><td>Direct</td><td>$204.50</td></tr><tr><td>Marketplace</td><td>$127.25</td></tr><tr><td>Retail</td><td>$101.99</td></tr></table>"}}];
  book.cells = [setup, aggregate, display, newCell("markdown", "### Review\nCompare revenue by channel and use the console to inspect individual orders.")];
  return book;
}
