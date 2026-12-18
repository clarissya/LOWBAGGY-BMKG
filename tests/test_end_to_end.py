import io
from pathlib import Path
import pandas as pd
import pytest
from fastapi.testclient import TestClient

from app.main import app


SAMPLE_DIR = Path(__file__).resolve().parent.parent / "sample_data"


@pytest.fixture(scope="module")
def client():
    with TestClient(app) as c:
        yield c


def _auth_header(client: TestClient, username: str, password: str = "bmkg123") -> dict:
    resp = client.post("/api/auth/login", json={"username": username, "password": password})
    assert resp.status_code == 200, resp.text
    token = resp.json()["token"]
    return {"Authorization": f"Bearer {token}"}


def test_end_to_end_bmkg_interview_workflow(client: TestClient):
    datin_headers = _auth_header(client, "datin.qc")
    obs_headers = _auth_header(client, "observer.tprk")
    fc_headers = _auth_header(client, "forecaster")
    mgr_headers = _auth_header(client, "manajemen")

    r_reset = client.post("/api/etl/reset-demo", headers=datin_headers)
    assert r_reset.status_code == 200

    # Verify favicon & service-worker return 200 (no browser 404 noise)
    assert client.get("/favicon.ico").status_code == 200
    assert client.get("/service-worker.js").status_code == 200

    # Baseline 24h maritime dataset: 24h * 3 stations * 5 params = 360 observations
    dash_before = client.get("/api/dashboard", headers=datin_headers).json()
    assert dash_before["kpis"]["total_observations"] == 360

    # Verify humidity timeseries also populated on baseline
    ts_hum = client.get("/api/dashboard/timeseries?station_code=AWS-LMG&parameter_code=humidity&window_hours=24", headers=fc_headers)
    assert ts_hum.status_code == 200
    assert len(ts_hum.json()["points"]) == 24

    # Check 24h and 72h tendency endpoint for Forecaster
    ts_24 = client.get("/api/dashboard/timeseries?station_code=AWS-TPRK&parameter_code=temperature&window_hours=24", headers=fc_headers)
    assert ts_24.status_code == 200
    assert ts_24.json()["unit"] == "°C"
    assert len(ts_24.json()["points"]) == 24

    # RBAC checks: Observer, Forecaster & Manajemen cannot upload ETL
    sample_a = (SAMPLE_DIR / "aws_tanjung_perak_10menit.csv").read_bytes()
    for forbidden_hdr in (obs_headers, fc_headers, mgr_headers):
        r_forb = client.post(
            "/api/etl/upload",
            headers=forbidden_hdr,
            files={"files": ("aws_tanjung_perak_10menit.csv", sample_a, "text/csv")},
        )
        assert r_forb.status_code == 403

    # Step 1 & 2: Datin uploads 3 heterogeneous station CSV files (10-minute + 1-hour, m/s -> knots)
    sample_files = [
        ("files", ("aws_tanjung_perak_10menit.csv", (SAMPLE_DIR / "aws_tanjung_perak_10menit.csv").read_bytes(), "text/csv")),
        ("files", ("aws_tuban_format_b.csv", (SAMPLE_DIR / "aws_tuban_format_b.csv").read_bytes(), "text/csv")),
        ("files", ("aws_lamongan_format_c.csv", (SAMPLE_DIR / "aws_lamongan_format_c.csv").read_bytes(), "text/csv")),
    ]
    r_upload = client.post("/api/etl/upload", headers=datin_headers, files=sample_files)
    assert r_upload.status_code == 200, r_upload.text
    batches = r_upload.json()["batches"]
    assert len(batches) == 3

    # Verify 10-minute vs 1-hour interval detection
    intervals = {b["filename"]: b["interval_type"] for b in batches}
    assert intervals["aws_tanjung_perak_10menit.csv"] == "10m"
    assert intervals["aws_tuban_format_b.csv"] == "1h"

    # Verify wind speed m/s -> knots conversion in AWS-TBN (5.2 m/s -> ~10.11 knots)
    ts_wind = client.get(
        "/api/dashboard/timeseries?station_code=AWS-TBN&parameter_code=wind_speed&window_hours=720",
        headers=fc_headers,
    ).json()
    assert ts_wind["unit"] == "knots"
    converted_pts = [p for p in ts_wind["points"] if p["raw_value"] == "5,2"]
    assert converted_pts and 10.0 <= converted_pts[0]["numeric_value"] <= 10.2

    # Excel upload verification (including native datetime & None cells)
    xlsx_buf = io.BytesIO()
    df_xlsx = pd.DataFrame(
        [
            {"waktu_obs": pd.Timestamp("2026-11-25 12:00:00"), "stasiun": "AWS-TPRK", "temp_c": 30.2, "wind_ms": 5.0},
            {"waktu_obs": pd.Timestamp("2026-11-25 13:00:00"), "stasiun": "AWS-TPRK", "temp_c": None, "wind_ms": 5.5},
        ]
    )
    df_xlsx.to_excel(xlsx_buf, index=False, engine="openpyxl")
    r_xlsx = client.post(
        "/api/etl/upload",
        headers=datin_headers,
        files={"files": ("test_tprk.xlsx", xlsx_buf.getvalue(), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
    )
    assert r_xlsx.status_code == 200, r_xlsx.text
    assert r_xlsx.json()["batches"][0]["total_rows"] == 4
    assert r_xlsx.json()["batches"][0]["critical_count"] == 1

    # Step 3: Dashboard updates dynamically & supports interval filter
    dash_after = client.get("/api/dashboard", headers=mgr_headers).json()
    assert dash_after["kpis"]["total_observations"] > dash_before["kpis"]["total_observations"]
    assert dash_after["kpis"]["total_anomalies"] > dash_before["kpis"]["total_anomalies"]
    assert len(dash_after["by_station"]) == 3

    dash_10m = client.get("/api/dashboard?interval_type=10m", headers=mgr_headers).json()
    assert dash_10m["kpis"]["total_observations"] == 35  # 7 rows * 5 params in aws_tanjung_perak_10menit.csv

    # Step 4: Inspect anomaly detail (RACI, Blueprint SOP, nearby tendency context)
    anoms = client.get("/api/anomalies?severity=Critical/Missing&status=Open", headers=datin_headers).json()
    assert len(anoms) > 0
    target_case = next((a for a in anoms if a["station_code"] == "AWS-TPRK"), anoms[0])
    detail = client.get(f"/api/anomalies/{target_case['id']}", headers=fc_headers).json()
    assert "Observer" in detail["raci"]["responsible"]
    assert "Data Owner" in detail["raci"]["accountable"]
    assert len(detail["sop"]["steps"]) >= 3
    assert len(detail["nearby_timeseries"]) >= 2

    # RBAC: Manajemen & Forecaster cannot directly set Resolved status
    for ro_hdr in (mgr_headers, fc_headers):
        r_ro = client.patch(
            f"/api/anomalies/{target_case['id']}/status",
            headers=ro_hdr,
            json={"status": "Resolved", "resolution_notes": "Mencoba ubah langsung"},
        )
        assert r_ro.status_code == 403

    # Step 5A: Observer resolves the case
    r_resolve = client.patch(
        f"/api/anomalies/{target_case['id']}/status",
        headers=obs_headers,
        json={"status": "Resolved", "resolution_notes": "Backfill log 10-menit AWS Tanjung Perak selesai dilakukan."},
    )
    assert r_resolve.status_code == 200
    assert r_resolve.json()["status"] == "Resolved"

    # Step 5B: Forecaster finds discrepancy & returns case to Datin
    r_ret = client.post(
        f"/api/anomalies/{target_case['id']}/return-to-datin",
        headers=fc_headers,
        json={"notes": "Nilai suhu masih belum sinkron dengan radar maritim, mohon cek ulang Datin."},
    )
    assert r_ret.status_code == 200
    assert r_ret.json()["status"] == "Open"

    # Step 5C: Observer fixes again & Datin verifies
    client.patch(
        f"/api/anomalies/{target_case['id']}/status",
        headers=obs_headers,
        json={"status": "Resolved", "resolution_notes": "Sensor dikalibrasi ulang di lapangan."},
    )
    r_verify = client.patch(
        f"/api/anomalies/{target_case['id']}/status",
        headers=datin_headers,
        json={"status": "Verified", "resolution_notes": "Data terverifikasi valid untuk layanan Forecaster."},
    )
    assert r_verify.status_code == 200
    assert r_verify.json()["status"] == "Verified"

    # Escalation simulation on another Open case
    open_cases = client.get("/api/anomalies?status=Open", headers=datin_headers).json()
    assert len(open_cases) > 0
    r_esc = client.post(
        f"/api/anomalies/{open_cases[0]['id']}/escalate",
        headers=datin_headers,
        json={"reason": "Melewati batas SLA 4 jam."},
    )
    assert r_esc.status_code == 200
    assert r_esc.json()["is_escalated"] is True

    # Step 6: Immutable Audit Trail captures full lifecycle
    audit_logs = client.get(f"/api/governance/audit-trail?case_code={target_case['case_code']}", headers=mgr_headers).json()
    actions = {log["action_type"] for log in audit_logs}
    assert {"DETECTED", "STATUS_CHANGE", "RETURNED_TO_DATIN", "VERIFIED"}.issubset(actions)
    assert client.delete("/api/governance/audit-trail", headers=datin_headers).status_code == 405

    # Step 7: Large-file throughput check (2,000 rows x 5 params = 10,000 observations)
    rows_csv = ["waktu_obs,stasiun,temp_c,rh_pct,rain_mm,wind_kt,press_hpa"]
    base_ts = pd.Timestamp("2026-11-01 00:00:00")
    for i in range(2000):
        ts_str = (base_ts + pd.Timedelta(minutes=10 * i)).strftime("%Y-%m-%d %H:%M:%S")
        temp = 28.0 + (i % 6) * 0.2
        rh = 75.0 + (i % 5) * 0.5
        rows_csv.append(f"{ts_str},AWS-TPRK,{temp:.1f},{rh:.1f},0.0,10.5,1010.2")
    big_csv_bytes = "\n".join(rows_csv).encode("utf-8")
    r_big = client.post(
        "/api/etl/upload",
        headers=datin_headers,
        files={"files": ("large_10k_obs.csv", big_csv_bytes, "text/csv")},
    )
    assert r_big.status_code == 200, r_big.text
    assert r_big.json()["batches"][0]["total_rows"] == 10000

    dash_big = client.get("/api/dashboard", headers=mgr_headers)
    assert dash_big.status_code == 200
    assert dash_big.json()["kpis"]["total_observations"] >= 10360

    # Step 8: ETL file without station column requires inspect + manual station confirmation
    no_st_csv = "waktu_obs,temp_c,wind_ms\n2026-11-26 01:00:00,29.1,4.0\n2026-11-26 02:00:00,45.0,4.2\n".encode("utf-8")
    r_insp = client.post(
        "/api/etl/inspect",
        headers=datin_headers,
        files={"files": ("no_station_tanjung_perak.csv", no_st_csv, "text/csv")},
    )
    assert r_insp.status_code == 200, r_insp.text
    insp_file = r_insp.json()["files"][0]
    assert insp_file["needs_station_selection"] is True
    assert insp_file["total_rows"] == 2

    r_no_override = client.post(
        "/api/etl/upload",
        headers=datin_headers,
        files={"files": ("no_station_tanjung_perak.csv", no_st_csv, "text/csv")},
    )
    assert r_no_override.status_code == 400

    r_with_override = client.post(
        "/api/etl/upload",
        headers=datin_headers,
        files={"files": ("no_station_tanjung_perak.csv", no_st_csv, "text/csv")},
        data={"station_overrides": '{"no_station_tanjung_perak.csv": "AWS-TPRK"}'},
    )
    assert r_with_override.status_code == 200, r_with_override.text
    assert r_with_override.json()["batches"][0]["stations_detected"] == ["AWS-TPRK"]

    # Step 9: Anomaly investigation & analyst decision (cause classification + reason -> Audit Trail)
    open_after = client.get("/api/anomalies?status=Open", headers=datin_headers).json()
    assert len(open_after) > 0
    inv_case = open_after[0]
    r_inv = client.post(
        f"/api/anomalies/{inv_case['id']}/investigate",
        headers=datin_headers,
        json={
            "cause_category": "Faktor Teknis",
            "meteorological_context": False,
            "technical_or_external": True,
            "needs_observer_confirmation": False,
            "analyst_decision": "Koreksi",
            "corrected_value": 29.5,
            "decision_reason": "Kapal besar bersandar dekat sensor menyebabkan lonjakan sesaat.",
        },
    )
    assert r_inv.status_code == 200, r_inv.text
    inv_res = r_inv.json()
    assert inv_res["cause_category"] == "Faktor Teknis"
    assert inv_res["analyst_decision"] == "Koreksi"
    assert inv_res["corrected_value"] == 29.5
    assert inv_res["status"] == "Verified"

    inv_logs = client.get(f"/api/governance/audit-trail?case_code={inv_case['case_code']}", headers=mgr_headers).json()
    assert any(l["action_type"] == "ANALYST_DECISION" for l in inv_logs)

    # Step 10: Two-layer Raw vs Processed data + Data Hasil QC & Export (CSV/XLSX) + Bulk Action
    qc_rows = client.get(f"/api/qc-data?station_code={inv_case['station_code']}", headers=datin_headers).json()
    assert len(qc_rows) > 0
    corrected_row = next((r for r in qc_rows if r["action_taken"] == "Koreksi"), None)
    assert corrected_row is not None
    assert corrected_row["processed_value"] == 29.5
    assert corrected_row["effective_qc_status"] == "Valid"
    # Raw Data layer remains untouched
    assert corrected_row["raw_value"] == inv_case["raw_value"]

    r_csv = client.get("/api/qc-data/export?format=csv", headers=datin_headers)
    assert r_csv.status_code == 200
    assert "Raw Value (Asli)" in r_csv.text

    r_xlsx_exp = client.get("/api/qc-data/export?format=xlsx&export_scope=processed", headers=datin_headers)
    assert r_xlsx_exp.status_code == 200
    assert len(r_xlsx_exp.content) > 100

    # Bulk Action must reject mass Interpolasi (must be individual)
    rem_open = client.get("/api/anomalies?status=Open", headers=datin_headers).json()
    if len(rem_open) >= 2:
        bulk_ids = [rem_open[0]["id"], rem_open[1]["id"]]
        r_bulk_bad = client.post(
            "/api/anomalies/bulk-investigate",
            headers=datin_headers,
            json={
                "case_ids": bulk_ids,
                "cause_category": "Faktor Alam",
                "analyst_decision": "Interpolasi",
                "decision_reason": "Coba interpolasi massal.",
            },
        )
        assert r_bulk_bad.status_code == 400

        r_bulk = client.post(
            "/api/anomalies/bulk-investigate",
            headers=datin_headers,
            json={
                "case_ids": bulk_ids,
                "cause_category": "Faktor Teknis",
                "analyst_decision": "Tugaskan PIC",
                "decision_reason": "Tugaskan ke Observer untuk pengecekan sensor lapangan.",
            },
        )
        assert r_bulk.status_code == 200, r_bulk.text
        assert r_bulk.json()["updated_count"] == 2

    # Reset back to clean 24h baseline
    client.post("/api/etl/reset-demo", headers=datin_headers)
