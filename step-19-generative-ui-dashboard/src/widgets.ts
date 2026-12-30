export const ORDERS_TABLE_URI = "ui://stockroom/orders-table.html";
export const SALES_CHART_URI = "ui://stockroom/sales-chart.html";
export const ORDER_FORM_URI = "ui://stockroom/order-form.html";

function wrapWidgetHtml(title: string, body: string, script: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${title}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #ffffff;
      --fg: #111827;
      --muted: #6b7280;
      --border: #e5e7eb;
      --card: #f9fafb;
      --accent: #2563eb;
      --accent-fg: #ffffff;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #111827;
        --fg: #f3f4f6;
        --muted: #9ca3af;
        --border: #374151;
        --card: #1f2937;
        --accent: #3b82f6;
        --accent-fg: #ffffff;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 14px;
      font-family: system-ui, -apple-system, sans-serif;
      background: var(--bg);
      color: var(--fg);
      font-size: 14px;
    }
    .header { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 12px; flex-wrap: wrap; }
    .title { font-weight: 700; font-size: 15px; }
    .controls { display: flex; gap: 6px; flex-wrap: wrap; }
    button, select, input {
      font: inherit;
      padding: 6px 10px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--card);
      color: var(--fg);
    }
    button.primary { background: var(--accent); color: var(--accent-fg); border-color: transparent; cursor: pointer; font-weight: 600; }
    button { cursor: pointer; }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    table { width: 100%; border-collapse: collapse; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
    th { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; background: var(--card); border: 1px solid var(--border); }
    .muted { color: var(--muted); font-size: 12px; }
    .bar-row { display: grid; grid-template-columns: 140px 1fr 80px; gap: 10px; align-items: center; margin-bottom: 8px; }
    .bar-track { height: 18px; background: var(--card); border: 1px solid var(--border); border-radius: 6px; overflow: hidden; }
    .bar-fill { height: 100%; background: var(--accent); border-radius: 6px; transition: width 0.25s ease; }
    .form-grid { display: grid; gap: 10px; max-width: 420px; }
    label { display: grid; gap: 4px; font-size: 13px; font-weight: 600; }
    #status-msg { margin-top: 10px; font-size: 13px; }
  </style>
</head>
<body>
  ${body}
  <script>
    let rpcId = 1;
    const pending = new Map();

    function sendRpc(method, params) {
      const id = rpcId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        window.parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
      });
    }

    function callTool(name, args) {
      return sendRpc("tools/call", { name, arguments: args || {} });
    }

    window.addEventListener("message", (event) => {
      const msg = event.data;
      if (!msg || msg.jsonrpc !== "2.0") return;
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || "RPC error"));
        else p.resolve(msg.result);
        return;
      }
      if (msg.method === "ui/notifications/tool-result" && msg.params) {
        if (typeof window.onToolResult === "function") {
          window.onToolResult(msg.params);
        }
      }
    });

    sendRpc("ui/initialize", {
      appInfo: { name: "${title}", version: "1.0.0" },
      appCapabilities: {},
      protocolVersion: "2026-01-26"
    }).then(() => {
      window.parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} }, "*");
    }).catch(() => {});

    ${script}
  </script>
</body>
</html>`;
}

export const ORDERS_TABLE_HTML = wrapWidgetHtml(
  "Stockroom Orders Table",
  `<div class="header">
    <div>
      <div class="title">Stockroom Orders</div>
      <div class="muted" id="meta">Waiting for tool data...</div>
    </div>
    <div class="controls">
      <select id="status-filter">
        <option value="">All statuses</option>
        <option value="pending">Pending</option>
        <option value="completed">Completed</option>
        <option value="cancelled">Cancelled</option>
      </select>
      <button id="refresh-btn">Refresh</button>
      <button id="next-btn" class="primary" disabled>Next Page</button>
    </div>
  </div>
  <table>
    <thead>
      <tr><th>Order</th><th>Date</th><th>Customer</th><th>Status</th><th>Items</th><th>Total</th></tr>
    </thead>
    <tbody id="rows"></tbody>
  </table>`,
  `let currentCursor = null;
   function renderOrders(data) {
     const sc = data.structuredContent || data;
     const orders = sc.orders || [];
     currentCursor = sc.nextCursor || null;
     document.getElementById("next-btn").disabled = !currentCursor;
     document.getElementById("meta").textContent = orders.length + " order(s) shown";
     const tbody = document.getElementById("rows");
     tbody.innerHTML = orders.map((o) =>
       "<tr><td><strong>" + o.order_id + "</strong></td>" +
       "<td>" + o.order_date + "</td>" +
       "<td>" + o.customer_name + "</td>" +
       "<td><span class=\\"badge\\">" + o.status + "</span></td>" +
       "<td>" + o.line_count + "</td>" +
       "<td>$" + Number(o.total_usd).toFixed(2) + "</td></tr>"
     ).join("");
   }
   window.onToolResult = renderOrders;
   document.getElementById("refresh-btn").addEventListener("click", async () => {
     const status = document.getElementById("status-filter").value || undefined;
     const res = await callTool("list_orders", { status, limit: 10 });
     if (res) renderOrders(res);
   });
   document.getElementById("status-filter").addEventListener("change", async () => {
     const status = document.getElementById("status-filter").value || undefined;
     const res = await callTool("list_orders", { status, limit: 10 });
     if (res) renderOrders(res);
   });
   document.getElementById("next-btn").addEventListener("click", async () => {
     if (!currentCursor) return;
     const status = document.getElementById("status-filter").value || undefined;
     const res = await callTool("list_orders", { status, limit: 10, cursor: currentCursor });
     if (res) renderOrders(res);
   });`
);

export const SALES_CHART_HTML = wrapWidgetHtml(
  "Stockroom Sales Chart",
  `<div class="header">
    <div>
      <div class="title">Stockroom Sales Summary</div>
      <div class="muted" id="chart-meta">Grouped revenue</div>
    </div>
    <div class="controls">
      <button data-group="month" class="primary">By Month</button>
      <button data-group="product">By Product</button>
      <button data-group="customer">By Customer</button>
    </div>
  </div>
  <div id="bars"></div>`,
  `function renderChart(data) {
     const sc = data.structuredContent || data;
     const rows = sc.rows || [];
     const groupBy = sc.groupBy || "month";
     document.getElementById("chart-meta").textContent = "Grouped by " + groupBy + " (" + rows.length + " entries)";
     document.querySelectorAll("[data-group]").forEach((btn) => {
       btn.className = btn.getAttribute("data-group") === groupBy ? "primary" : "";
     });
     const max = Math.max(1, ...rows.map((r) => Number(r.revenue_usd || 0)));
     document.getElementById("bars").innerHTML = rows.map((r) => {
       const label = r.month || r.product_name || r.customer_name || "Unknown";
       const val = Number(r.revenue_usd || 0);
       const pct = Math.round((val / max) * 100);
       return "<div class=\\"bar-row\\"><div>" + label + "</div>" +
         "<div class=\\"bar-track\\"><div class=\\"bar-fill\\" style=\\"width:" + pct + "%\\"></div></div>" +
         "<div style=\\"text-align:right;font-weight:600\\">$" + val.toFixed(2) + "</div></div>";
     }).join("");
   }
   window.onToolResult = renderChart;
   document.querySelectorAll("[data-group]").forEach((btn) => {
     btn.addEventListener("click", async () => {
       const groupBy = btn.getAttribute("data-group");
       const res = await callTool("get_sales_summary", { groupBy });
       if (res) renderChart(res);
     });
   });`
);

export const ORDER_FORM_HTML = wrapWidgetHtml(
  "Stockroom Create Order",
  `<div class="header">
    <div class="title">Create New Sales Order</div>
  </div>
  <form id="order-form" class="form-grid">
    <label>Customer
      <select id="customer">
        <option value="cust-ali">Karachi Foods (cust-ali)</option>
        <option value="cust-sara">Lahore Mart (cust-sara)</option>
        <option value="cust-omar">Islamabad Grocers (cust-omar)</option>
      </select>
    </label>
    <label>Product
      <select id="product">
        <option value="prod-basmati-rice-5kg">Basmati Rice 5kg ($18.50)</option>
        <option value="prod-cooking-oil-5l">Cooking Oil 5L ($26.00)</option>
        <option value="prod-black-tea-1kg">Black Tea 1kg ($14.50)</option>
        <option value="prod-vaccine-cooler-20l">Vaccine Cooler 20L ($125.00)</option>
      </select>
    </label>
    <label>Quantity
      <input id="qty" type="number" min="1" max="1000" value="5" required />
    </label>
    <label>Status
      <select id="status">
        <option value="pending">pending</option>
        <option value="completed">completed</option>
      </select>
    </label>
    <button type="submit" class="primary">Submit Order</button>
  </form>
  <div id="status-msg" class="muted"></div>`,
  `document.getElementById("order-form").addEventListener("submit", async (e) => {
     e.preventDefault();
     const statusEl = document.getElementById("status-msg");
     statusEl.textContent = "Submitting order...";
     try {
       const res = await callTool("create_order", {
         customerId: document.getElementById("customer").value,
         items: [{
           productId: document.getElementById("product").value,
           quantity: Number(document.getElementById("qty").value)
         }],
         status: document.getElementById("status").value
       });
       const order = res && res.structuredContent && res.structuredContent.order;
       statusEl.textContent = order
         ? "Created " + order.orderId + " ($" + order.totalUsd.toFixed(2) + ")"
         : "Order submitted.";
     } catch (err) {
       statusEl.textContent = "Error: " + (err && err.message ? err.message : "failed");
     }
   });`
);

export const TASK_STATUS_URI = "ui://stockroom/task-status.html";

export const TASK_STATUS_HTML = wrapWidgetHtml(
  "Task Status",
  `<h3>Sales Report Task</h3>
   <div id="task-badge" class="badge">Loading...</div>
   <div style="margin:8px 0;background:#e2e8f0;border-radius:6px;height:10px;overflow:hidden;">
     <div id="task-bar" style="background:#2563eb;height:100%;width:0%;transition:width 0.3s;"></div>
   </div>
   <div id="task-msg" class="muted">Waiting for task data...</div>
   <div id="task-summary" style="margin-top:10px;"></div>`,
  `function render(data) {
     if (!data) return;
     const badge = document.getElementById("task-badge");
     const bar = document.getElementById("task-bar");
     const msg = document.getElementById("task-msg");
     const sum = document.getElementById("task-summary");
     const status = data.status || "working";
     const pct = typeof data.progressPct === "number" ? data.progressPct : (status === "completed" ? 100 : 15);
     badge.textContent = (data.taskId || "Task") + " · " + status.toUpperCase() + " (" + pct + "%)";
     bar.style.width = Math.min(100, Math.max(0, pct)) + "%";
     msg.textContent = data.statusMessage || data.currentStep || "";
     if (data.summary && typeof data.summary === "object") {
       const orders = data.totalOrders != null ? data.totalOrders : (data.summary.totalOrders || 0);
       const rev = data.totalRevenueUsd != null ? data.totalRevenueUsd : (data.summary.totalRevenueUsd || 0);
       sum.innerHTML = "<strong>Orders:</strong> " + escapeHtml(orders) + " · <strong>Revenue:</strong> $" + Number(rev).toFixed(2);
     }
   }
   window.addEventListener("message", (event) => {
     const msg = event.data;
     if (msg && msg.method === "ui/notifications/tool-result") {
       const sc = msg.params && msg.params.structuredContent;
       if (sc) render(sc);
     }
   });`
);

export const KPI_CARDS_URI = "ui://stockroom/kpi-cards.html";

export const KPI_CARDS_HTML = wrapWidgetHtml(
  "Sales KPIs",
  `<h3 id="kpi-title">Company KPIs</h3>
   <div id="kpi-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin-top:8px;"></div>
   <div id="kpi-note" class="muted" style="margin-top:8px;"></div>`,
  `function render(data) {
     if (!data) return;
     document.getElementById("kpi-title").textContent = data.title || "Company KPIs";
     const grid = document.getElementById("kpi-grid");
     const cards = Array.isArray(data.cards) ? data.cards : [];
     grid.innerHTML = cards.map((c) =>
       '<div style="border:1px solid var(--border);border-radius:8px;padding:10px;background:var(--card);">' +
         '<div class="muted" style="font-size:12px;">' + escapeHtml(c.label) + '</div>' +
         '<div style="font-size:18px;font-weight:700;margin-top:4px;">' + escapeHtml(c.value) + '</div>' +
         (c.sub ? '<div class="muted" style="font-size:11px;margin-top:2px;">' + escapeHtml(c.sub) + '</div>' : '') +
       '</div>'
     ).join("");
     document.getElementById("kpi-note").textContent = data.note || "";
   }
   window.addEventListener("message", (event) => {
     const msg = event.data;
     if (msg && msg.method === "ui/notifications/tool-result") {
       const sc = msg.params && msg.params.structuredContent;
       if (sc) render(sc);
     }
   });`
);

export const SALES_FORECAST_URI = "ui://stockroom/sales-forecast.html";

export const SALES_FORECAST_HTML = wrapWidgetHtml(
  "Sales Forecast",
  `<h3 id="fc-title">Sales Forecast</h3>
   <div id="fc-summary" class="muted"></div>
   <div id="fc-bars" style="margin-top:10px;"></div>`,
  `function render(data) {
     if (!data) return;
     document.getElementById("fc-title").textContent = data.title || "Sales Forecast";
     document.getElementById("fc-summary").textContent = data.summaryText || "";
     const bars = document.getElementById("fc-bars");
     const points = Array.isArray(data.points) ? data.points : [];
     const maxVal = Math.max(1, ...points.map((p) => Number(p.revenueUsd) || 0));
     bars.innerHTML = points.map((p) => {
       const rev = Number(p.revenueUsd) || 0;
       const pct = Math.round((rev / maxVal) * 100);
       const color = p.kind === "forecast" ? "#10b981" : "var(--accent)";
       const tag = p.kind === "forecast" ? " (proj)" : "";
       return '<div style="margin-bottom:8px;">' +
         '<div style="display:flex;justify-content:space-between;font-size:12px;">' +
           '<span>' + escapeHtml(p.label + tag) + '</span>' +
           '<span>$' + rev.toFixed(2) + '</span>' +
         '</div>' +
         '<div style="background:var(--border);border-radius:4px;height:8px;overflow:hidden;margin-top:3px;">' +
           '<div style="background:' + color + ';height:100%;width:' + pct + '%;"></div>' +
         '</div>' +
       '</div>';
     }).join("");
   }
   window.addEventListener("message", (event) => {
     const msg = event.data;
     if (msg && msg.method === "ui/notifications/tool-result") {
       const sc = msg.params && msg.params.structuredContent;
       if (sc) render(sc);
     }
   });`
);

export const SALES_DASHBOARD_URI = "ui://stockroom/sales-dashboard.html";

export const SALES_DASHBOARD_HTML = wrapWidgetHtml(
  "Sales Dashboard",
  `<h3 id="dash-title">Sales Dashboard</h3>
   <div id="dash-intent" class="muted" style="margin-bottom:10px;"></div>
   <div id="dash-kpis" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px;margin-bottom:12px;"></div>
   <div id="dash-sections"></div>`,
  `function render(data) {
     if (!data) return;
     document.getElementById("dash-title").textContent = data.title || "Sales Dashboard";
     document.getElementById("dash-intent").textContent = data.intentSummary || "";
     const kpiEl = document.getElementById("dash-kpis");
     const kpis = Array.isArray(data.kpis) ? data.kpis : [];
     kpiEl.innerHTML = kpis.map((k) =>
       '<div style="border:1px solid var(--border);border-radius:8px;padding:8px;background:var(--card);">' +
         '<div class="muted" style="font-size:11px;">' + escapeHtml(k.label) + '</div>' +
         '<div style="font-size:16px;font-weight:700;margin-top:2px;">' + escapeHtml(k.value) + '</div>' +
       '</div>'
     ).join("");
     const secEl = document.getElementById("dash-sections");
     const sections = Array.isArray(data.sections) ? data.sections : [];
     secEl.innerHTML = sections.map((s) =>
       '<div style="border-top:1px solid var(--border);padding-top:8px;margin-top:8px;">' +
         '<div style="font-weight:600;margin-bottom:4px;">' + escapeHtml(s.heading) + '</div>' +
         '<ul style="margin:0;padding-left:18px;font-size:13px;">' +
           (Array.isArray(s.items) ? s.items.map((it) => '<li>' + escapeHtml(it) + '</li>').join("") : "") +
         '</ul>' +
       '</div>'
     ).join("");
   }
   window.addEventListener("message", (event) => {
     const msg = event.data;
     if (msg && msg.method === "ui/notifications/tool-result") {
       const sc = msg.params && msg.params.structuredContent;
       if (sc) render(sc);
     }
   });`
);
