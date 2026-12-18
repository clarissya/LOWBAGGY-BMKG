const state = {
  token: localStorage.getItem("bmkg_token") || null,
  user: null,
  filters: { stations: [], parameters: [] },
  dashboardData: null,
  chartMode: "station",
  trendWindow: 24,
  barChart: null,
  pieChart: null,
  trendChart: null,
  contextChart: null,
  currentCaseId: null,
};

const ROLE_LABELS = {
  staf_qc: "Datin / Staf QC",
  teknisi: "Observer / Teknisi AWS",
  forecaster: "Forecaster / Prakiraan",
  manajemen: "Manajemen / Kepala UPT",
};

const PAGE_TITLES = {
  dashboard: [
    "Beranda & Grafik Tendensi Kualitas Data",
    "Alur Data AWS Maritim: Observer → Datin (QC & Arsip) → Forecaster",
  ],
  etl: [
    "Import Data & Mesin QC Otomatis (Modul ETL)",
    "Standardisasi data 10-menit/1-jam, konversi angin ke knots & validasi WMO-No. 8",
  ],
  anomalies: [
    "Monitoring Anomali & Tindak Lanjut",
    "Pelacakan suspect, investigasi penyebab, bulk action, penugasan RACI & pengembalian Forecaster",
  ],
  qcdata: [
    "Data Hasil QC & Export Dataset",
    "Perbandingan lapisan Raw Data vs Processed Data hasil cleaning & export CSV/Excel",
  ],
  governance: [
    "Modul Tata Kelola & Jejak Audit",
    "Blueprint RACI (Observer–Datin–Forecaster), Usulan SOP, Data Dictionary & Audit Trail",
  ],
};

async function apiFetch(url, options = {}) {
  const headers = options.headers ? { ...options.headers } : {};
  if (state.token) {
    headers["Authorization"] = `Bearer ${state.token}`;
  }
  if (!(options.body instanceof FormData) && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }

  const res = await fetch(url, { ...options, headers });
  if (res.status === 401) {
    logout();
    throw new Error("Sesi berakhir, silakan login ulang.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.detail || "Terjadi kesalahan pada server.");
  }
  return data;
}

function showToast(msg, type = "success") {
  const box = document.getElementById("toast-container");
  const el = document.createElement("div");
  el.className = `toast toast-${type}`;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

function fmtDateTime(isoStr) {
  if (!isoStr) return "-";
  const d = new Date(isoStr.endsWith("Z") ? isoStr : isoStr + "Z");
  if (isNaN(d.getTime())) return isoStr;
  return d.toLocaleString("id-ID", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function fmtShortTime(isoStr) {
  if (!isoStr) return "-";
  const d = new Date(isoStr.endsWith("Z") ? isoStr : isoStr + "Z");
  if (isNaN(d.getTime())) return isoStr;
  return d.toLocaleString("id-ID", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ==================== AUTH ====================

async function login(username, password) {
  const errBox = document.getElementById("login-error");
  errBox.classList.add("hidden");
  try {
    const data = await apiFetch("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password }),
    });
    state.token = data.token;
    state.user = data.user;
    localStorage.setItem("bmkg_token", data.token);
    await enterApp();
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.remove("hidden");
  }
}

function logout() {
  state.token = null;
  state.user = null;
  localStorage.removeItem("bmkg_token");
  document.getElementById("app-view").classList.add("hidden");
  document.getElementById("login-view").classList.remove("hidden");
}

async function enterApp() {
  try {
    const me = await apiFetch("/api/auth/me");
    state.user = me.user;
    updateUserHeader(me.notifications);
    await loadFilterOptions();

    document.getElementById("login-view").classList.add("hidden");
    document.getElementById("app-view").classList.remove("hidden");

    applyRolePermissions();
    switchPage("dashboard");
  } catch (err) {
    logout();
  }
}

function updateUserHeader(notifs) {
  const u = state.user;
  document.getElementById("sidebar-role-pill").textContent = ROLE_LABELS[u.role] || u.role;
  document.getElementById("sidebar-user-name").textContent = u.full_name;
  document.getElementById("sidebar-user-unit").textContent = u.unit_name;

  const openBadge = document.getElementById("nav-open-badge");
  if (notifs && notifs.total_open_cases > 0) {
    openBadge.textContent = notifs.total_open_cases;
    openBadge.classList.remove("hidden");
  } else {
    openBadge.classList.add("hidden");
  }

  const notifPill = document.getElementById("role-notif-pill");
  const notifText = document.getElementById("role-notif-text");
  if (u.role === "teknisi") {
    notifPill.classList.remove("hidden");
    notifText.textContent = `${notifs.assigned_open_cases} kasus ditugaskan ke Anda`;
  } else if (u.role === "staf_qc" || u.role === "forecaster") {
    notifPill.classList.remove("hidden");
    notifText.textContent = `${notifs.total_open_cases} kasus anomali / suspect aktif`;
  } else {
    notifPill.classList.add("hidden");
  }
}

function applyRolePermissions() {
  const role = state.user.role;
  const uploadPanel = document.getElementById("etl-upload-panel");
  const readonlyBanner = document.getElementById("etl-readonly-banner");

  if (role === "staf_qc") {
    uploadPanel.classList.remove("hidden");
    readonlyBanner.classList.add("hidden");
  } else {
    uploadPanel.classList.add("hidden");
    readonlyBanner.classList.remove("hidden");
    document.getElementById("etl-role-label").textContent = ROLE_LABELS[role] || role;
  }
}

async function refreshNotifications() {
  try {
    const me = await apiFetch("/api/auth/me");
    updateUserHeader(me.notifications);
  } catch (_) {}
}

async function loadFilterOptions() {
  const meta = await apiFetch("/api/meta/filters");
  state.filters = meta;

  const populateSelect = (id, items, valKey, labelKey, defaultLabel) => {
    const sel = document.getElementById(id);
    sel.innerHTML = defaultLabel ? `<option value="ALL">${defaultLabel}</option>` : "";
    for (const item of items) {
      const opt = document.createElement("option");
      opt.value = item[valKey];
      opt.textContent = `${item[valKey]} — ${item[labelKey]}`;
      sel.appendChild(opt);
    }
  };

  populateSelect("dash-station", meta.stations, "station_code", "station_name", "Semua Stasiun");
  populateSelect("anom-station", meta.stations, "station_code", "station_name", "Semua Stasiun");
  populateSelect("qcdata-station", meta.stations, "station_code", "station_name", "Semua Stasiun");
  populateSelect("dash-param", meta.parameters, "parameter_code", "display_name", "Semua Parameter");
  populateSelect("anom-param", meta.parameters, "parameter_code", "display_name", "Semua Parameter");
  populateSelect("qcdata-param", meta.parameters, "parameter_code", "display_name", "Semua Parameter");

  populateSelect("trend-station", meta.stations, "station_code", "station_name", null);
  populateSelect("trend-param", meta.parameters, "parameter_code", "display_name", null);

  const trendSt = document.getElementById("trend-station");
  const trendPm = document.getElementById("trend-param");
  if (Array.from(trendSt.options).some((o) => o.value === "AWS-TPRK")) trendSt.value = "AWS-TPRK";
  if (Array.from(trendPm.options).some((o) => o.value === "temperature")) trendPm.value = "temperature";
}

function switchPage(pageName) {
  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.page === pageName);
  });
  document.querySelectorAll(".page-section").forEach((sec) => {
    sec.classList.toggle("hidden", sec.id !== `page-${pageName}`);
  });

  const [title, sub] = PAGE_TITLES[pageName] || ["", ""];
  document.getElementById("page-title").textContent = title;
  document.getElementById("page-subtitle").textContent = sub;

  if (pageName === "dashboard") {
    loadDashboard();
    loadTendencyChart();
  }
  if (pageName === "etl") loadEtlPage();
  if (pageName === "anomalies") loadAnomalies();
  if (pageName === "qcdata") loadQcDataPage();
  if (pageName === "governance") loadGovernancePage();
}

// ==================== PAGE 1: DASHBOARD & TENDENCY ====================

async function loadDashboard() {
  const params = new URLSearchParams();
  const sDate = document.getElementById("dash-start").value;
  const eDate = document.getElementById("dash-end").value;
  const st = document.getElementById("dash-station").value;
  const pm = document.getElementById("dash-param").value;
  const iv = document.getElementById("dash-interval").value;
  if (sDate) params.set("start_date", sDate);
  if (eDate) params.set("end_date", eDate);
  if (st && st !== "ALL") params.set("station_code", st);
  if (pm && pm !== "ALL") params.set("parameter_code", pm);
  if (iv && iv !== "ALL") params.set("interval_type", iv);

  const data = await apiFetch(`/api/dashboard?${params.toString()}`);
  state.dashboardData = data;
  renderDashboardKPIs(data.kpis);
  renderDashboardCharts(data);
  renderStationSummaryTable(data.by_station);
}

async function loadTendencyChart() {
  if (typeof Chart === "undefined") return;
  const st = document.getElementById("trend-station").value || "AWS-TPRK";
  const pm = document.getElementById("trend-param").value || "temperature";
  const data = await apiFetch(
    `/api/dashboard/timeseries?station_code=${encodeURIComponent(st)}&parameter_code=${encodeURIComponent(pm)}&window_hours=${state.trendWindow}`
  );

  const pts = data.points || [];
  const labels = pts.map((p) => fmtShortTime(p.observed_at));
  const values = pts.map((p) => p.numeric_value);
  const pointColors = pts.map((p) => {
    if (p.qc_status === "Critical/Missing") return "#e11d48";
    if (p.qc_status === "Warning/Suspect") return "#f59e0b";
    return "#2563eb";
  });
  const pointRadii = pts.map((p) => (p.qc_status === "Valid" ? 3.5 : 7));

  if (state.trendChart) state.trendChart.destroy();
  const ctx = document.getElementById("chart-tendency").getContext("2d");
  state.trendChart = new Chart(ctx, {
    type: "line",
    data: {
      labels,
      datasets: [
        {
          label: `${data.parameter_name || pm} (${data.unit || ""})`,
          data: values,
          borderColor: "#2563eb",
          backgroundColor: "rgba(37, 99, 235, 0.1)",
          fill: true,
          tension: 0.25,
          spanGaps: false,
          pointBackgroundColor: pointColors,
          pointBorderColor: "#ffffff",
          pointBorderWidth: 1.5,
          pointRadius: pointRadii,
          pointHoverRadius: 8,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      scales: {
        x: { grid: { display: false } },
        y: { grid: { color: "#eef2f6" } },
      },
      plugins: {
        legend: { position: "bottom" },
        tooltip: {
          callbacks: {
            afterLabel: (context) => {
              const p = pts[context.dataIndex];
              if (!p) return "";
              return p.qc_status === "Valid" ? "Status QC: Valid" : `SUSPECT (${p.qc_rule_triggered}): ${p.qc_detail}`;
            },
          },
        },
      },
    },
  });
}

function renderDashboardKPIs(kpis) {
  document.getElementById("kpi-completeness").textContent = `${kpis.completeness_pct}%`;
  document.getElementById("bar-completeness").style.width = `${kpis.completeness_pct}%`;
  document.getElementById("kpi-total-obs").textContent = `${kpis.total_observations} total observasi`;

  document.getElementById("kpi-validity").textContent = `${kpis.validity_pct}%`;
  document.getElementById("bar-validity").style.width = `${kpis.validity_pct}%`;
  document.getElementById("kpi-valid-qc").textContent = `${kpis.valid_qc_pct}% lulus seluruh aturan WMO-No. 8`;

  document.getElementById("kpi-anomalies").textContent = kpis.total_anomalies;
  document.getElementById("kpi-unhandled").textContent = kpis.unhandled_cases;
  document.getElementById("kpi-escalated-sub").textContent = `${kpis.escalated_cases} eskalasi / lewat SLA`;

  document.getElementById("kpi-compliance").textContent = `${kpis.sop_compliance_pct}%`;
  document.getElementById("kpi-resolved-sub").textContent = `${kpis.resolved_cases} kasus selesai / terverifikasi`;
}

function renderDashboardCharts(data) {
  if (typeof Chart === "undefined") return;

  const isStation = state.chartMode === "station";
  const rows = isStation ? data.by_station : data.by_parameter;
  const labels = rows.map((r) => (isStation ? r.station_code : r.parameter_name));

  if (state.barChart) state.barChart.destroy();
  const barCtx = document.getElementById("chart-quality-bar").getContext("2d");
  state.barChart = new Chart(barCtx, {
    type: "bar",
    data: {
      labels,
      datasets: [
        { label: "Valid", data: rows.map((r) => r.valid), backgroundColor: "#2563eb", borderRadius: 5 },
        { label: "Warning/Suspect", data: rows.map((r) => r.warning), backgroundColor: "#f59e0b", borderRadius: 5 },
        { label: "Critical/Missing", data: rows.map((r) => r.critical), backgroundColor: "#e11d48", borderRadius: 5 },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      scales: {
        x: { stacked: true, grid: { display: false } },
        y: { stacked: true, beginAtZero: true, grid: { color: "#eef2f6" } },
      },
      plugins: { legend: { position: "bottom", labels: { usePointStyle: true, padding: 16 } } },
    },
  });

  if (state.pieChart) state.pieChart.destroy();
  const pieCtx = document.getElementById("chart-violation-pie").getContext("2d");
  const vRows = data.by_violation;
  state.pieChart = new Chart(pieCtx, {
    type: "doughnut",
    data: {
      labels: vRows.length ? vRows.map((v) => v.violation_type) : ["Tidak ada anomali"],
      datasets: [
        {
          data: vRows.length ? vRows.map((v) => v.count) : [1],
          backgroundColor: vRows.length ? ["#2563eb", "#0ea5e9", "#f59e0b", "#e11d48"] : ["#cbd5e1"],
          borderWidth: 2,
          borderColor: "#ffffff",
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: "66%",
      plugins: { legend: { position: "bottom", labels: { usePointStyle: true, padding: 14 } } },
    },
  });
}

function renderStationSummaryTable(rows) {
  const tbody = document.getElementById("dash-station-tbody");
  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="10" class="muted">Belum ada data observasi untuk filter ini.</td></tr>`;
    return;
  }
  tbody.innerHTML = rows
    .map(
      (r) => `
    <tr>
      <td><strong>${escapeHtml(r.station_code)}</strong></td>
      <td>${escapeHtml(r.station_name)}</td>
      <td>${r.total}</td>
      <td><span class="badge badge-blue">${r.completeness_pct}%</span></td>
      <td><span class="badge badge-success">${r.valid}</span></td>
      <td><span class="badge badge-warning">${r.warning}</span></td>
      <td><span class="badge badge-danger">${r.critical}</span></td>
      <td><strong>${r.open_cases}</strong></td>
      <td>${r.resolved_cases}</td>
      <td>${r.escalated_cases > 0 ? `<span class="badge badge-danger">${r.escalated_cases}</span>` : "0"}</td>
    </tr>`
    )
    .join("");
}

// ==================== PAGE 2: ETL ====================

async function loadEtlPage() {
  const [batches, samples] = await Promise.all([
    apiFetch("/api/etl/batches"),
    apiFetch("/api/samples/list"),
  ]);

  const sampleUl = document.getElementById("sample-files-list");
  sampleUl.innerHTML = samples
    .map(
      (s) => `
    <li>
      <span><strong>${escapeHtml(s.filename)}</strong> <span class="muted">(${s.size_bytes} B)</span></span>
      <a class="btn btn-outline btn-sm" href="/api/samples/download/${encodeURIComponent(s.filename)}" download>Unduh</a>
    </li>`
    )
    .join("");

  const tbody = document.getElementById("etl-batches-tbody");
  tbody.innerHTML = batches
    .map(
      (b) => `
    <tr>
      <td><code>${escapeHtml(b.batch_code)}</code></td>
      <td>${escapeHtml(b.filename)}</td>
      <td><span class="badge badge-slate">${escapeHtml(b.interval_type || "1h")}</span></td>
      <td>${escapeHtml(b.uploaded_by)}</td>
      <td>${fmtDateTime(b.uploaded_at)}</td>
      <td>${escapeHtml(b.stations_detected)}</td>
      <td><strong>${b.total_rows}</strong></td>
      <td><span class="badge badge-success">${b.valid_count}</span></td>
      <td><span class="badge badge-warning">${b.warning_count}</span></td>
      <td><span class="badge badge-danger">${b.critical_count}</span></td>
    </tr>`
    )
    .join("");
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function setEtlBusy(isBusy, labelText = "", pct = 0) {
  const box = document.getElementById("etl-progress-box");
  const label = document.getElementById("etl-progress-label");
  const pctEl = document.getElementById("etl-progress-pct");
  const bar = document.getElementById("etl-progress-bar");
  const submitBtn = document.getElementById("etl-submit-btn");
  const demoBtn = document.getElementById("etl-demo-sample-btn");
  const resetBtn = document.getElementById("etl-reset-demo-btn");

  submitBtn.disabled = isBusy;
  demoBtn.disabled = isBusy;
  resetBtn.disabled = isBusy;
  submitBtn.textContent = isBusy ? "Sedang Memproses..." : "Jalankan ETL & Mesin QC";

  if (isBusy) {
    box.classList.remove("hidden");
    label.textContent = labelText || "Mengunggah file...";
    pctEl.textContent = `${pct}%`;
    bar.style.width = `${pct}%`;
  } else {
    box.classList.add("hidden");
  }
}

function uploadFilesWithProgress(formData, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/etl/upload");
    if (state.token) {
      xhr.setRequestHeader("Authorization", `Bearer ${state.token}`);
    }
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && onProgress) {
        const pct = Math.round((ev.loaded / ev.total) * 100);
        onProgress(pct, ev.loaded, ev.total);
      }
    };
    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText || "{}");
      } catch (_) {}
      if (xhr.status === 401) {
        logout();
        reject(new Error("Sesi berakhir, silakan login ulang."));
        return;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
      } else {
        reject(new Error(data.detail || `Upload gagal (HTTP ${xhr.status}).`));
      }
    };
    xhr.onerror = () => reject(new Error("Koneksi ke server terputus saat mengunggah file."));
    xhr.send(formData);
  });
}

function renderEtlResult(resp) {
  const card = document.getElementById("etl-result-card");
  const body = document.getElementById("etl-result-body");
  card.classList.remove("hidden");

  const rowsHtml = resp.batches
    .map(
      (b) => `
    <tr>
      <td><code>${escapeHtml(b.batch_code)}</code></td>
      <td>${escapeHtml(b.filename)}</td>
      <td><span class="badge badge-slate">${escapeHtml(b.interval_type || "1h")}</span></td>
      <td>${escapeHtml((b.stations_detected || []).join(", "))}</td>
      <td>${b.total_rows}</td>
      <td><span class="badge badge-success">${b.valid_count}</span></td>
      <td><span class="badge badge-warning">${b.warning_count}</span></td>
      <td><span class="badge badge-danger">${b.critical_count}</span></td>
      <td><strong>${b.new_anomaly_cases} kasus baru</strong></td>
    </tr>`
    )
    .join("");

  body.innerHTML = `
    <div class="alert alert-info" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
      <span>${escapeHtml(resp.message)}</span>
      <span class="btn-row">
        <button type="button" class="btn btn-primary btn-sm" onclick="switchPage('dashboard')">Lihat Dashboard</button>
        <button type="button" class="btn btn-outline btn-sm" onclick="switchPage('anomalies')">Lihat Anomali</button>
      </span>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Batch</th><th>File</th><th>Interval</th><th>Stasiun</th><th>Observasi</th>
            <th>Valid</th><th>Warning</th><th>Critical/Missing</th><th>Kasus Dibuat</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>`;
}

// ==================== PAGE 3: ANOMALIES & MODAL ====================

function statusBadge(status) {
  if (status === "Open") return `<span class="badge badge-danger">Open</span>`;
  if (status === "In Progress") return `<span class="badge badge-warning">In Progress</span>`;
  if (status === "Resolved") return `<span class="badge badge-blue">Resolved</span>`;
  return `<span class="badge badge-success">Verified</span>`;
}

function updateBulkBar() {
  const checked = document.querySelectorAll(".anom-row-check:checked");
  const bar = document.getElementById("bulk-action-bar");
  const cnt = document.getElementById("bulk-selected-count");
  const canBulk = state.user && (state.user.role === "staf_qc" || state.user.role === "teknisi");
  if (cnt) cnt.textContent = String(checked.length);
  if (bar) bar.classList.toggle("hidden", !canBulk || checked.length === 0);
}

async function loadAnomalies() {
  const params = new URLSearchParams();
  const st = document.getElementById("anom-station").value;
  const pm = document.getElementById("anom-param").value;
  const sev = document.getElementById("anom-severity").value;
  const statusVal = document.getElementById("anom-status").value;
  const search = document.getElementById("anom-search").value.trim();
  const mineOnly = document.getElementById("anom-mine-only").checked;

  if (st !== "ALL") params.set("station_code", st);
  if (pm !== "ALL") params.set("parameter_code", pm);
  if (sev !== "ALL") params.set("severity", sev);
  if (statusVal !== "ALL") params.set("status", statusVal);
  if (search) params.set("search", search);
  if (mineOnly) params.set("assigned_to_me", "true");

  const cases = await apiFetch(`/api/anomalies?${params.toString()}`);
  const tbody = document.getElementById("anomalies-tbody");
  const selAll = document.getElementById("anom-select-all");
  if (selAll) selAll.checked = false;

  if (!cases.length) {
    tbody.innerHTML = `<tr><td colspan="11" class="muted">Tidak ada kasus anomali yang cocok dengan filter.</td></tr>`;
    updateBulkBar();
    return;
  }

  tbody.innerHTML = cases
    .map((c) => {
      const rowCls = c.severity === "Critical/Missing" ? "row-critical" : "row-warning";
      const sevBadge =
        c.severity === "Critical/Missing"
          ? `<span class="badge badge-danger">Critical/Missing</span>`
          : `<span class="badge badge-warning">Warning/Suspect</span>`;
      const slaTag = c.is_escalated
        ? `<span class="badge badge-danger">ESKALASI</span>`
        : c.is_overdue
        ? `<span class="badge badge-danger">LEWAT SLA</span>`
        : "";
      return `
      <tr class="clickable-row ${rowCls}" data-case-id="${c.id}">
        <td class="anom-check-cell"><input type="checkbox" class="anom-row-check" value="${c.id}" /></td>
        <td><strong>${escapeHtml(c.case_code)}</strong></td>
        <td>${fmtDateTime(c.observed_at)}</td>
        <td>${escapeHtml(c.station_code)}<br><span class="muted small">${escapeHtml(c.station_name)}</span></td>
        <td>${escapeHtml(c.parameter_name)}</td>
        <td><code>${escapeHtml(c.raw_value)}</code></td>
        <td>${sevBadge}</td>
        <td><strong>${escapeHtml(c.violation_type)}</strong></td>
        <td>${escapeHtml(c.assigned_pic_name)}<br><span class="muted small">${escapeHtml(c.sop_code)}</span></td>
        <td>${statusBadge(c.status)} ${slaTag}</td>
        <td><button type="button" class="btn btn-outline btn-sm">Detail</button></td>
      </tr>`;
    })
    .join("");

  tbody.querySelectorAll(".anom-row-check").forEach((cb) => {
    cb.addEventListener("click", (e) => e.stopPropagation());
    cb.addEventListener("change", updateBulkBar);
  });

  tbody.querySelectorAll("tr.clickable-row").forEach((tr) => {
    tr.addEventListener("click", (e) => {
      if (e.target.closest(".anom-check-cell")) return;
      openCaseModal(Number(tr.dataset.caseId));
    });
  });
  updateBulkBar();
}

async function openCaseModal(caseId) {
  state.currentCaseId = caseId;
  const detail = await apiFetch(`/api/anomalies/${caseId}`);

  document.getElementById("modal-case-code").textContent = `${detail.case_code} · ${detail.severity} · Interval ${detail.interval_type || "1h"}`;
  document.getElementById("modal-case-title").textContent = `${detail.station_name} — ${detail.parameter_name}`;

  document.getElementById("modal-error-details").innerHTML = `
    <div class="kv-item"><span class="muted">Waktu Observasi</span><strong>${fmtDateTime(detail.observed_at)}</strong></div>
    <div class="kv-item"><span class="muted">Nilai Tercatat</span><code>${escapeHtml(detail.raw_value)} ${escapeHtml(detail.unit)}</code></div>
    <div class="kv-item"><span class="muted">Pelanggaran QC</span><strong>${escapeHtml(detail.violation_type)}</strong></div>
    <div class="kv-item"><span class="muted">Diagnosa Sistem</span><span>${escapeHtml(detail.diagnostic_message)}</span></div>
  `;

  document.getElementById("modal-raci-details").innerHTML = `
    <div class="raci-row"><span class="raci-letter">R</span><div><strong>Responsible (Observer / Teknisi):</strong><br>${escapeHtml(detail.raci.assigned_pic_name)} — ${escapeHtml(detail.raci.responsible)}</div></div>
    <div class="raci-row"><span class="raci-letter">A</span><div><strong>Accountable (Data Owner):</strong><br>${escapeHtml(detail.raci.accountable)}</div></div>
    <div class="raci-row"><span class="raci-letter">C</span><div><strong>Consulted (Datin &amp; Forecaster):</strong><br>${escapeHtml(detail.raci.consulted)}</div></div>
    <div class="raci-row"><span class="raci-letter">I</span><div><strong>Informed:</strong><br>${escapeHtml(detail.raci.informed)}</div></div>
  `;

  // Nearby tendency chart + strip
  const nearPts = detail.nearby_timeseries || [];
  const ctxCanvas = document.getElementById("modal-context-chart");
  if (ctxCanvas) {
    if (state.contextChart) {
      state.contextChart.destroy();
      state.contextChart = null;
    }
    const labels = nearPts.map((n) => fmtShortTime(n.observed_at));
    const vals = nearPts.map((n) => (n.numeric_value !== null && n.numeric_value !== undefined ? n.numeric_value : null));
    const ptColors = nearPts.map((n) => (n.is_current ? "#dc2626" : n.qc_status !== "Valid" ? "#d97706" : "#2563eb"));
    const ptRadii = nearPts.map((n) => (n.is_current ? 6 : 3.5));

    state.contextChart = new Chart(ctxCanvas, {
      type: "line",
      data: {
        labels,
        datasets: [
          {
            label: `${detail.parameter_name} (${detail.unit || ""})`,
            data: vals,
            borderColor: "#2563eb",
            backgroundColor: "rgba(37, 99, 235, 0.08)",
            borderWidth: 2,
            tension: 0.2,
            spanGaps: false,
            pointBackgroundColor: ptColors,
            pointBorderColor: ptColors,
            pointRadius: ptRadii,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
        },
        scales: {
          x: { ticks: { maxRotation: 0, autoSkip: true, font: { size: 11 } } },
          y: { ticks: { font: { size: 11 } } },
        },
      },
    });
  }

  const nearbyStrip = document.getElementById("modal-nearby-strip");
  nearbyStrip.innerHTML = nearPts.length
    ? nearPts
        .map((n) => {
          const cls = n.is_current ? "is-current" : n.qc_status !== "Valid" ? "is-warn" : "";
          return `<div class="nearby-chip ${cls}"><div>${fmtShortTime(n.observed_at)}</div><strong>${escapeHtml(n.raw_value)} ${escapeHtml(detail.unit)}</strong></div>`;
        })
        .join("")
    : `<span class="muted small">Tidak ada histori waktu berdekatan.</span>`;

  // Populate "Mengapa data ini ditandai?"
  const whyBody = document.getElementById("modal-why-flagged-body");
  if (whyBody) {
    const curIdx = nearPts.findIndex((n) => n.is_current);
    const prevPt = curIdx > 0 ? nearPts[curIdx - 1] : null;
    const nextPt = curIdx >= 0 && curIdx < nearPts.length - 1 ? nearPts[curIdx + 1] : null;
    whyBody.innerHTML = `
      <div style="background:#f8fafc;border:1px solid var(--border);border-radius:8px;padding:10px 12px;margin-bottom:8px;">
        <strong>Alasan sistem memberikan flag (${escapeHtml(detail.violation_type)}):</strong>
        <div class="small" style="margin-top:4px;">${escapeHtml(detail.diagnostic_message)}</div>
      </div>
      <div class="small">
        <strong>Konteks pemeriksaan:</strong>
        <ul style="margin:4px 0 0 18px;padding:0;line-height:1.5;">
          <li>Nilai pengamatan sebelumnya: <strong>${prevPt ? `${escapeHtml(prevPt.raw_value)} ${escapeHtml(detail.unit)} (${fmtShortTime(prevPt.observed_at)})` : "Tidak tersedia"}</strong></li>
          <li>Nilai pengamatan berikutnya: <strong>${nextPt ? `${escapeHtml(nextPt.raw_value)} ${escapeHtml(detail.unit)} (${fmtShortTime(nextPt.observed_at)})` : "Tidak tersedia"}</strong></li>
          <li>Tren parameter &amp; informasi cuaca pendukung (lihat grafik konteks di bawah).</li>
          <li>Kemungkinan gangguan sensor atau faktor eksternal (mis. kapal besar di sekitar sensor).</li>
        </ul>
      </div>`;
  }

  // Populate Investigation & Decision panel
  const role = state.user.role;
  const canUpdateStatus = role === "staf_qc" || role === "teknisi";
  const canReturnToDatin = role === "forecaster" || role === "staf_qc";
  const isReadonlyAll = role === "manajemen";

  const chk = detail.investigation_checklist || {};
  document.getElementById("inv-chk-meteo").checked = Boolean(chk.meteorological_context);
  document.getElementById("inv-chk-tech").checked = Boolean(chk.technical_or_external);
  document.getElementById("inv-chk-obs").checked = Boolean(chk.needs_observer_confirmation);

  document.querySelectorAll('input[name="cause_category"]').forEach((el) => {
    el.checked = detail.cause_category ? el.value === detail.cause_category : false;
    el.disabled = !canUpdateStatus;
  });
  document.querySelectorAll('input[name="analyst_decision"]').forEach((el) => {
    el.checked = detail.analyst_decision ? el.value === detail.analyst_decision : false;
    el.disabled = !canUpdateStatus;
  });
  document.getElementById("inv-chk-meteo").disabled = !canUpdateStatus;
  document.getElementById("inv-chk-tech").disabled = !canUpdateStatus;
  document.getElementById("inv-chk-obs").disabled = !canUpdateStatus;

  state.currentSuggestedInterp = detail.suggested_interpolation;
  const corrWrap = document.getElementById("modal-corrected-value-wrap");
  const corrInput = document.getElementById("modal-corrected-value");
  document.getElementById("modal-corrected-unit").textContent = detail.unit || "-";
  corrInput.value = detail.corrected_value !== null && detail.corrected_value !== undefined ? detail.corrected_value : "";
  corrInput.disabled = !canUpdateStatus;
  corrWrap.classList.toggle("hidden", !["Koreksi", "Interpolasi"].includes(detail.analyst_decision));

  const reasonInput = document.getElementById("modal-decision-reason");
  reasonInput.value = detail.decision_reason || "";
  reasonInput.disabled = !canUpdateStatus;
  document.getElementById("modal-investigate-save-btn").classList.toggle("hidden", !canUpdateStatus);

  const decBadge = document.getElementById("modal-decision-badge");
  const decSummary = document.getElementById("modal-decision-summary");
  if (detail.analyst_decision) {
    decBadge.textContent = `${detail.cause_category || "-"} · ${detail.analyst_decision}`;
    decBadge.classList.remove("hidden");
    decSummary.innerHTML = `<strong>Keputusan Terakhir:</strong> ${escapeHtml(detail.analyst_decision)} (${escapeHtml(detail.cause_category || "-")}) oleh <em>${escapeHtml(detail.decided_by || "-")}</em> pada ${fmtDateTime(detail.decided_at)}.<br><strong>Alasan:</strong> ${escapeHtml(detail.decision_reason || "-")}`;
    decSummary.classList.remove("hidden");
  } else {
    decBadge.classList.add("hidden");
    decSummary.classList.add("hidden");
  }

  document.getElementById("modal-sop-title").textContent = `4. Rancangan SOP (${detail.sop.sop_code}): ${detail.sop.title}`;
  document.getElementById("modal-sop-steps").innerHTML = detail.sop.steps
    .map((s) => `<li>${escapeHtml(s.replace(/^\d+\.\s*/, ""))}</li>`)
    .join("");

  const statusSelect = document.getElementById("modal-status-select");
  statusSelect.value = detail.status;
  const verifyOpt = statusSelect.querySelector('option[value="Verified"]');
  if (verifyOpt) verifyOpt.disabled = state.user.role === "teknisi";

  document.getElementById("modal-notes-input").value = detail.resolution_notes || "";

  const slaInfo = document.getElementById("modal-sla-info");
  if (detail.is_escalated) {
    slaInfo.innerHTML = `<span class="badge badge-danger">ESKALASI AKTIF</span> Sejak ${fmtDateTime(detail.escalated_at)}`;
  } else if (detail.is_overdue) {
    slaInfo.innerHTML = `<span class="badge badge-danger">MELEWATI SLA</span> Batas: ${fmtDateTime(detail.sla_due_at)}`;
  } else {
    slaInfo.innerHTML = `<span class="badge badge-success">Dalam SLA</span> Batas: ${fmtDateTime(detail.sla_due_at)}`;
  }

  document.getElementById("modal-save-btn").classList.toggle("hidden", !canUpdateStatus);
  document.getElementById("modal-escalate-btn").classList.toggle("hidden", !canUpdateStatus);
  document.getElementById("modal-escalate-btn").disabled = !canUpdateStatus || detail.status === "Resolved" || detail.status === "Verified";
  document.getElementById("modal-return-datin-btn").classList.toggle("hidden", !canReturnToDatin);

  document.getElementById("modal-readonly-note").classList.toggle("hidden", !isReadonlyAll);
  statusSelect.disabled = !canUpdateStatus;
  document.getElementById("modal-notes-input").disabled = isReadonlyAll;

  const histBox = document.getElementById("modal-history-list");
  histBox.innerHTML = detail.history
    .map(
      (h) => `
    <div class="history-item">
      <div><strong>${escapeHtml(h.action_type)}</strong> · ${fmtDateTime(h.event_time)} · oleh <em>${escapeHtml(h.actor_name)}</em> (${escapeHtml(h.actor_role)})</div>
      <div class="muted">${h.previous_status ? `${escapeHtml(h.previous_status)} → ` : ""}${escapeHtml(h.new_status || "")}</div>
      <div>${escapeHtml(h.notes)}</div>
    </div>`
    )
    .join("");

  document.getElementById("case-modal").classList.remove("hidden");
}

// ==================== PAGE 4: GOVERNANCE & AUDIT ====================

async function loadGovernancePage() {
  await Promise.all([loadAuditTrail(), loadDataDictionary(), loadRaciAndSops()]);
}

async function loadAuditTrail() {
  const params = new URLSearchParams();
  const cFilter = document.getElementById("audit-case-filter").value.trim();
  const aFilter = document.getElementById("audit-action-filter").value;
  if (cFilter) params.set("case_code", cFilter);
  if (aFilter !== "ALL") params.set("action_type", aFilter);

  const logs = await apiFetch(`/api/governance/audit-trail?${params.toString()}`);
  const tbody = document.getElementById("audit-tbody");
  tbody.innerHTML = logs
    .map(
      (l) => `
    <tr>
      <td><code>${escapeHtml(l.audit_code)}</code></td>
      <td>${fmtDateTime(l.event_time)}</td>
      <td><strong>${escapeHtml(l.case_code)}</strong></td>
      <td><span class="badge badge-slate">${escapeHtml(l.action_type)}</span></td>
      <td>${escapeHtml(l.actor_name)}<br><span class="muted small">${escapeHtml(l.actor_role)}</span></td>
      <td>${escapeHtml(l.previous_status)} → <strong>${escapeHtml(l.new_status)}</strong></td>
      <td>${escapeHtml(l.assigned_pic)}</td>
      <td>${escapeHtml(l.notes)}</td>
    </tr>`
    )
    .join("");
}

async function loadDataDictionary() {
  const items = await apiFetch("/api/governance/data-dictionary");
  document.getElementById("dd-tbody").innerHTML = items
    .map(
      (d) => `
    <tr>
      <td><code>${escapeHtml(d.parameter_code)}</code></td>
      <td><strong>${escapeHtml(d.display_name)}</strong></td>
      <td><strong>${escapeHtml(d.standard_unit)}</strong></td>
      <td><span class="small muted">${escapeHtml(d.accepted_aliases)}</span></td>
      <td>${d.valid_min} .. ${d.valid_max}</td>
      <td>${d.physical_min} .. ${d.physical_max}</td>
      <td>${d.max_step_per_hour} ${escapeHtml(d.standard_unit)}/jam</td>
      <td>${d.persistence_limit}x konstan</td>
      <td><span class="badge badge-blue">${escapeHtml(d.wmo_reference)}</span></td>
    </tr>`
    )
    .join("");
}

async function loadRaciAndSops() {
  const [raci, sops] = await Promise.all([
    apiFetch("/api/governance/raci"),
    apiFetch("/api/governance/sops"),
  ]);

  document.getElementById("raci-tbody").innerHTML = raci
    .map(
      (r) => `
    <tr>
      <td><strong>${escapeHtml(r.station_code)}</strong></td>
      <td>${escapeHtml(r.station_name)}</td>
      <td>${escapeHtml(r.responsible_role)}</td>
      <td>${escapeHtml(r.accountable_role)}</td>
      <td>${escapeHtml(r.consulted_role)}</td>
      <td>${escapeHtml(r.informed_role)}</td>
      <td><strong>${escapeHtml(r.assigned_pic_name)}</strong></td>
      <td>${r.sla_hours_critical}j / ${r.sla_hours_warning}j</td>
    </tr>`
    )
    .join("");

  document.getElementById("sop-cards-grid").innerHTML = sops
    .map(
      (s) => `
    <div class="sop-card">
      <div><span class="badge badge-blue">${escapeHtml(s.sop_code)}</span> <span class="badge badge-slate">${escapeHtml(s.violation_type)}</span></div>
      <h4>${escapeHtml(s.title)}</h4>
      <ol class="sop-steps">${s.steps.map((st) => `<li>${escapeHtml(st.replace(/^\d+\.\s*/, ""))}</li>`).join("")}</ol>
      <div class="muted small mt-12">Target SLA: <strong>${s.sla_target_hours} jam</strong> · Eskalasi: ${escapeHtml(s.escalation_target)}</div>
    </div>`
    )
    .join("");
}

// ==================== EVENT WIRING ====================

document.addEventListener("DOMContentLoaded", () => {
  document.getElementById("login-form").addEventListener("submit", (e) => {
    e.preventDefault();
    login(
      document.getElementById("login-username").value.trim(),
      document.getElementById("login-password").value
    );
  });

  document.querySelectorAll(".demo-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.getElementById("login-username").value = btn.dataset.user;
      document.getElementById("login-password").value = btn.dataset.pass;
      login(btn.dataset.user, btn.dataset.pass);
    });
  });

  document.getElementById("logout-btn").addEventListener("click", logout);

  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.addEventListener("click", () => switchPage(btn.dataset.page));
  });

  document.getElementById("role-notif-pill").addEventListener("click", () => {
    if (state.user && state.user.role === "teknisi") {
      document.getElementById("anom-mine-only").checked = true;
    }
    switchPage("anomalies");
  });

  document.getElementById("dash-apply-btn").addEventListener("click", loadDashboard);
  document.getElementById("dash-reset-btn").addEventListener("click", () => {
    document.getElementById("dash-start").value = "";
    document.getElementById("dash-end").value = "";
    document.getElementById("dash-station").value = "ALL";
    document.getElementById("dash-param").value = "ALL";
    document.getElementById("dash-interval").value = "ALL";
    loadDashboard();
  });

  document.getElementById("trend-station").addEventListener("change", loadTendencyChart);
  document.getElementById("trend-param").addEventListener("change", loadTendencyChart);
  document.getElementById("trend-win-24").addEventListener("click", () => {
    state.trendWindow = 24;
    document.getElementById("trend-win-24").classList.add("active");
    document.getElementById("trend-win-72").classList.remove("active");
    loadTendencyChart();
  });
  document.getElementById("trend-win-72").addEventListener("click", () => {
    state.trendWindow = 72;
    document.getElementById("trend-win-72").classList.add("active");
    document.getElementById("trend-win-24").classList.remove("active");
    loadTendencyChart();
  });

  document.getElementById("chart-mode-station").addEventListener("click", () => {
    state.chartMode = "station";
    document.getElementById("chart-mode-station").classList.add("active");
    document.getElementById("chart-mode-param").classList.remove("active");
    if (state.dashboardData) renderDashboardCharts(state.dashboardData);
  });

  document.getElementById("chart-mode-param").addEventListener("click", () => {
    state.chartMode = "parameter";
    document.getElementById("chart-mode-param").classList.add("active");
    document.getElementById("chart-mode-station").classList.remove("active");
    if (state.dashboardData) renderDashboardCharts(state.dashboardData);
  });

  const fileInput = document.getElementById("etl-file-input");
  const dropzone = document.getElementById("etl-dropzone");
  const updateSelectedLabel = () => {
    const files = Array.from(fileInput.files || []);
    const infoEl = document.getElementById("etl-selected-files");
    if (files.length) {
      const desc = files.map((f) => `${f.name} (${formatBytes(f.size)})`).join(", ");
      infoEl.innerHTML = `<span class="badge badge-blue">File Siap Diproses</span> <strong>${files.length} file:</strong> ${escapeHtml(desc)}`;
      dropzone.classList.add("has-files");
    } else {
      infoEl.textContent = "Belum ada file dipilih";
      dropzone.classList.remove("has-files");
    }
  };
  fileInput.addEventListener("change", updateSelectedLabel);
  dropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropzone.classList.add("is-dragover");
  });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("is-dragover"));
  dropzone.addEventListener("drop", () => {
    dropzone.classList.remove("is-dragover");
    setTimeout(updateSelectedLabel, 50);
  });

  async function executeEtlUpload(filesList, stationOverrides = null) {
    const errBox = document.getElementById("etl-error-box");
    const confirmBox = document.getElementById("etl-station-confirm-box");
    errBox.classList.add("hidden");
    const formData = new FormData();
    Array.from(filesList).forEach((f) => formData.append("files", f));
    if (stationOverrides && Object.keys(stationOverrides).length > 0) {
      formData.append("station_overrides", JSON.stringify(stationOverrides));
    }
    try {
      setEtlBusy(true, "Mengunggah file ke server...", 0);
      const resp = await uploadFilesWithProgress(formData, (pct, loaded, total) => {
        if (pct < 100) {
          setEtlBusy(true, `Mengunggah file (${formatBytes(loaded)} / ${formatBytes(total)})...`, pct);
        } else {
          setEtlBusy(true, "File diterima server! Menjalankan standardisasi & QC WMO-No. 8...", 100);
        }
      });
      confirmBox.classList.add("hidden");
      renderEtlResult(resp);
      showToast(resp.message, "success");
      fileInput.value = "";
      updateSelectedLabel();
      await Promise.all([loadEtlPage(), refreshNotifications()]);
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove("hidden");
      showToast(err.message, "error");
    } finally {
      setEtlBusy(false);
    }
  }

  document.getElementById("etl-upload-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errBox = document.getElementById("etl-error-box");
    const confirmBox = document.getElementById("etl-station-confirm-box");
    errBox.classList.add("hidden");
    confirmBox.classList.add("hidden");
    if (!fileInput.files.length) {
      showToast("Pilih minimal satu file CSV atau Excel terlebih dahulu.", "error");
      return;
    }

    const inspectData = new FormData();
    Array.from(fileInput.files).forEach((f) => inspectData.append("files", f));
    try {
      setEtlBusy(true, "Memeriksa struktur & kolom identitas stasiun...", 25);
      const inspectResp = await apiFetch("/api/etl/inspect", {
        method: "POST",
        body: inspectData,
      });
      setEtlBusy(false);

      const needConfirm = (inspectResp.files || []).filter((f) => f.needs_station_selection);
      if (needConfirm.length > 0) {
        const listEl = document.getElementById("etl-station-confirm-list");
        listEl.innerHTML = needConfirm
          .map((f) => {
            const opts = (f.available_stations || [])
              .map(
                (st) =>
                  `<option value="${escapeHtml(st.station_code)}">${escapeHtml(st.station_code)} — ${escapeHtml(st.station_name)}</option>`
              )
              .join("");
            return `
            <div class="etl-confirm-row">
              <div>
                <strong>${escapeHtml(f.filename)}</strong>
                <div class="muted small">${f.total_rows} baris · Interval terdeteksi: ${escapeHtml(f.interval_type)}</div>
              </div>
              <select class="etl-manual-station-select" data-filename="${escapeHtml(f.filename)}">
                <option value="">-- Pilih Stasiun Manual --</option>
                ${opts}
              </select>
            </div>`;
          })
          .join("");
        confirmBox.classList.remove("hidden");
        return;
      }

      await executeEtlUpload(fileInput.files);
    } catch (err) {
      setEtlBusy(false);
      errBox.textContent = err.message;
      errBox.classList.remove("hidden");
      showToast(err.message, "error");
    }
  });

  document.getElementById("etl-confirm-upload-btn").addEventListener("click", async () => {
    const selects = document.querySelectorAll(".etl-manual-station-select");
    const overrides = {};
    for (const sel of selects) {
      if (!sel.value) {
        showToast(`Pilih stasiun untuk file ${sel.dataset.filename} terlebih dahulu.`, "error");
        return;
      }
      overrides[sel.dataset.filename] = sel.value;
    }
    await executeEtlUpload(fileInput.files, overrides);
  });

  document.getElementById("etl-cancel-confirm-btn").addEventListener("click", () => {
    document.getElementById("etl-station-confirm-box").classList.add("hidden");
  });

  document.getElementById("etl-demo-sample-btn").addEventListener("click", async () => {
    const errBox = document.getElementById("etl-error-box");
    errBox.classList.add("hidden");
    try {
      setEtlBusy(true, "Memproses 3 file sampel AWS Maritim di server...", 100);
      const resp = await apiFetch("/api/etl/import-samples", { method: "POST" });
      renderEtlResult(resp);
      showToast(resp.message, "success");
      await Promise.all([loadEtlPage(), refreshNotifications()]);
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove("hidden");
      showToast(err.message, "error");
    } finally {
      setEtlBusy(false);
    }
  });

  document.getElementById("etl-reset-demo-btn").addEventListener("click", async () => {
    const errBox = document.getElementById("etl-error-box");
    errBox.classList.add("hidden");
    try {
      setEtlBusy(true, "Mereset database ke baseline 24 jam...", 100);
      const resp = await apiFetch("/api/etl/reset-demo", { method: "POST" });
      document.getElementById("etl-result-card").classList.add("hidden");
      showToast(resp.message, "success");
      await Promise.all([loadEtlPage(), refreshNotifications()]);
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove("hidden");
      showToast(err.message, "error");
    } finally {
      setEtlBusy(false);
    }
  });

  document.getElementById("anom-filter-btn").addEventListener("click", loadAnomalies);
  document.getElementById("anom-mine-only").addEventListener("change", loadAnomalies);

  document.getElementById("anom-select-all").addEventListener("change", (e) => {
    document.querySelectorAll(".anom-row-check").forEach((cb) => {
      cb.checked = e.target.checked;
    });
    if (!e.target.checked) {
      const selAllFiltered = document.getElementById("bulk-select-all-filtered");
      if (selAllFiltered) selAllFiltered.checked = false;
    }
    updateBulkBar();
  });

  document.getElementById("bulk-apply-btn").addEventListener("click", async () => {
    const selectAllFiltered = document.getElementById("bulk-select-all-filtered").checked;
    const ids = Array.from(document.querySelectorAll(".anom-row-check:checked")).map((cb) => Number(cb.value));
    if (!selectAllFiltered && !ids.length) {
      showToast("Pilih minimal satu kasus anomali terlebih dahulu.", "error");
      return;
    }
    const reason = document.getElementById("bulk-reason-input").value.trim();
    if (reason.length < 3) {
      showToast("Masukkan alasan bulk action (minimal 3 karakter) untuk Audit Trail.", "error");
      return;
    }
    try {
      const bodyPayload = {
        case_ids: selectAllFiltered ? null : ids,
        select_all_filtered: selectAllFiltered,
        filter_station: document.getElementById("anom-station").value,
        filter_parameter: document.getElementById("anom-param").value,
        filter_severity: document.getElementById("anom-severity").value,
        filter_status: document.getElementById("anom-status").value,
        filter_search: document.getElementById("anom-search").value.trim(),
        cause_category: document.getElementById("bulk-cause-select").value,
        analyst_decision: document.getElementById("bulk-decision-select").value,
        decision_reason: reason,
      };
      const resp = await apiFetch("/api/anomalies/bulk-investigate", {
        method: "POST",
        body: JSON.stringify(bodyPayload),
      });
      document.getElementById("bulk-reason-input").value = "";
      document.getElementById("bulk-select-all-filtered").checked = false;
      const skipMsg = resp.skipped_count ? ` (${resp.skipped_count} kasus Verified dilewati)` : "";
      showToast(`${resp.updated_count} kasus diproses${skipMsg} & dicatat ke Audit Trail.`, "success");
      await Promise.all([loadAnomalies(), loadDashboard(), refreshNotifications()]);
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  document.getElementById("qcdata-filter-btn").addEventListener("click", loadQcDataPage);
  document.getElementById("qcdata-export-csv-btn").addEventListener("click", () => exportQcData("csv"));
  document.getElementById("qcdata-export-xlsx-btn").addEventListener("click", () => exportQcData("xlsx"));

  document.getElementById("modal-close-btn").addEventListener("click", () => {
    document.getElementById("case-modal").classList.add("hidden");
  });
  document.getElementById("case-modal").addEventListener("click", (e) => {
    if (e.target.id === "case-modal") {
      document.getElementById("case-modal").classList.add("hidden");
    }
  });

  document.querySelectorAll('input[name="analyst_decision"]').forEach((radio) => {
    radio.addEventListener("change", () => {
      const showCorr = (radio.value === "Koreksi" || radio.value === "Interpolasi") && radio.checked;
      document.getElementById("modal-corrected-value-wrap").classList.toggle("hidden", !showCorr);
      if (radio.value === "Interpolasi" && radio.checked && state.currentSuggestedInterp !== null && state.currentSuggestedInterp !== undefined) {
        const corrEl = document.getElementById("modal-corrected-value");
        if (!corrEl.value) corrEl.value = state.currentSuggestedInterp;
      }
    });
  });

  document.getElementById("modal-investigate-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!state.currentCaseId) return;
    const causeEl = document.querySelector('input[name="cause_category"]:checked');
    const decEl = document.querySelector('input[name="analyst_decision"]:checked');
    if (!causeEl || !decEl) {
      showToast("Pilih kemungkinan penyebab dan keputusan analis.", "error");
      return;
    }
    const decVal = decEl.value;
    const corrRaw = document.getElementById("modal-corrected-value").value.trim();
    if (decVal === "Koreksi" && corrRaw === "") {
      showToast("Masukkan nilai koreksi baru terlebih dahulu.", "error");
      return;
    }
    const payload = {
      cause_category: causeEl.value,
      meteorological_context: document.getElementById("inv-chk-meteo").checked,
      technical_or_external: document.getElementById("inv-chk-tech").checked,
      needs_observer_confirmation: document.getElementById("inv-chk-obs").checked,
      analyst_decision: decVal,
      corrected_value: (decVal === "Koreksi" || decVal === "Interpolasi") && corrRaw !== "" ? Number(corrRaw) : null,
      decision_reason: document.getElementById("modal-decision-reason").value.trim(),
    };
    try {
      await apiFetch(`/api/anomalies/${state.currentCaseId}/investigate`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      showToast("Keputusan investigasi & alasan berhasil disimpan ke Audit Trail.", "success");
      await Promise.all([openCaseModal(state.currentCaseId), loadAnomalies(), loadDashboard(), refreshNotifications()]);
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  document.getElementById("modal-update-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!state.currentCaseId) return;
    try {
      await apiFetch(`/api/anomalies/${state.currentCaseId}/status`, {
        method: "PATCH",
        body: JSON.stringify({
          status: document.getElementById("modal-status-select").value,
          resolution_notes: document.getElementById("modal-notes-input").value,
        }),
      });
      showToast("Status kasus & jejak audit berhasil diperbarui.", "success");
      await Promise.all([openCaseModal(state.currentCaseId), loadAnomalies(), refreshNotifications()]);
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  document.getElementById("modal-return-datin-btn").addEventListener("click", async () => {
    if (!state.currentCaseId) return;
    const notes = document.getElementById("modal-notes-input").value.trim() || "Temuan Forecaster: nilai tidak sesuai dengan kondisi cuaca aktual/radar, mohon verifikasi Datin.";
    try {
      await apiFetch(`/api/anomalies/${state.currentCaseId}/return-to-datin`, {
        method: "POST",
        body: JSON.stringify({ notes }),
      });
      showToast("Kasus berhasil dikembalikan ke Bidang Datin & tercatat di Audit Trail.", "success");
      await Promise.all([openCaseModal(state.currentCaseId), loadAnomalies(), refreshNotifications()]);
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  document.getElementById("modal-escalate-btn").addEventListener("click", async () => {
    if (!state.currentCaseId) return;
    try {
      await apiFetch(`/api/anomalies/${state.currentCaseId}/escalate`, {
        method: "POST",
        body: JSON.stringify({
          reason: "Simulasi Eskalasi: Penanganan melewati target waktu SLA pada rancangan SOP.",
        }),
      });
      showToast("Eskalasi berhasil dicatat ke Data Owner & Audit Trail.", "success");
      await Promise.all([openCaseModal(state.currentCaseId), loadAnomalies(), refreshNotifications()]);
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  document.querySelectorAll(".subtab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".subtab-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const target = btn.dataset.subtab;
      document.querySelectorAll(".subtab-panel").forEach((p) => {
        p.classList.toggle("hidden", p.id !== `subtab-${target}`);
      });
    });
  });

  document.getElementById("audit-filter-btn").addEventListener("click", loadAuditTrail);

  if (state.token) {
    enterApp();
  }
});


// ==================== PAGE 3B: DATA HASIL QC & EXPORT ====================

function qcStatusBadge(st) {
  if (st === "Valid") return `<span class="badge badge-success">Valid</span>`;
  if (st === "Warning/Suspect") return `<span class="badge badge-warning">Warning/Suspect</span>`;
  return `<span class="badge badge-danger">Critical/Missing</span>`;
}

function buildQcDataParams() {
  const params = new URLSearchParams();
  const st = document.getElementById("qcdata-station").value;
  const pm = document.getElementById("qcdata-param").value;
  const qs = document.getElementById("qcdata-status").value;
  const sDate = document.getElementById("qcdata-start").value;
  const eDate = document.getElementById("qcdata-end").value;
  if (st && st !== "ALL") params.set("station_code", st);
  if (pm && pm !== "ALL") params.set("parameter_code", pm);
  if (qs && qs !== "ALL") params.set("qc_status", qs);
  if (sDate) params.set("start_date", sDate);
  if (eDate) params.set("end_date", eDate);
  return params;
}

async function loadQcDataPage() {
  const params = buildQcDataParams();
  params.set("limit", "200");
  const rows = await apiFetch(`/api/qc-data?${params.toString()}`);
  const tbody = document.getElementById("qcdata-tbody");
  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="9" class="muted">Tidak ada data hasil QC yang cocok dengan filter.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows
    .map((r) => {
      const procDisplay =
        r.action_taken === "Biarkan Kosong"
          ? `<span class="muted">(kosong)</span>`
          : r.processed_value !== null && r.processed_value !== undefined
          ? `<code>${escapeHtml(r.processed_value)} ${escapeHtml(r.unit)}</code>`
          : `<span class="muted">-</span>`;
      const actionDisplay = r.action_taken
        ? `<strong>${escapeHtml(r.action_taken)}</strong><div class="muted small">${escapeHtml(r.action_reason || "")}</div>`
        : `<span class="muted small">Belum ada perubahan</span>`;
      const analystDisplay = r.processed_by
        ? `${escapeHtml(r.processed_by)}<div class="muted small">${fmtDateTime(r.processed_at)}</div>`
        : `<span class="muted">-</span>`;
      return `
      <tr>
        <td>${fmtDateTime(r.observed_at)}<div class="muted small">${escapeHtml(r.interval_type)}</div></td>
        <td>${escapeHtml(r.station_code)}<div class="muted small">${escapeHtml(r.station_name)}</div></td>
        <td>${escapeHtml(r.parameter_name)}</td>
        <td><code>${escapeHtml(r.raw_value)} ${escapeHtml(r.unit)}</code></td>
        <td>${qcStatusBadge(r.initial_qc_status)}</td>
        <td>${procDisplay}</td>
        <td>${qcStatusBadge(r.effective_qc_status)}</td>
        <td>${actionDisplay}</td>
        <td>${analystDisplay}</td>
      </tr>`;
    })
    .join("");
}

async function exportQcData(format) {
  const params = buildQcDataParams();
  params.set("format", format);
  const scopeEl = document.getElementById("qcdata-export-scope");
  if (scopeEl) params.set("export_scope", scopeEl.value);
  try {
    const res = await fetch(`/api/qc-data/export?${params.toString()}`, {
      headers: state.token ? { Authorization: `Bearer ${state.token}` } : {},
    });
    if (!res.ok) {
      throw new Error("Gagal mengunduh dataset hasil QC.");
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = format === "xlsx" ? "hasil_qc_bmkg.xlsx" : "hasil_qc_bmkg.csv";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast(`Dataset hasil QC (${format.toUpperCase()}) berhasil diunduh.`, "success");
  } catch (err) {
    showToast(err.message, "error");
  }
}
