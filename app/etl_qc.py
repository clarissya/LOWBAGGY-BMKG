import csv
import io
import math
import uuid
from datetime import datetime, timedelta, timezone
from typing import Dict, List, Optional, Tuple

import pandas as pd
from sqlalchemy.orm import Session

from app.models import (
    AnomalyCase,
    AuditTrail,
    DataDictionary,
    EtlBatch,
    ObservationRecord,
    RaciRegistry,
    SopGuide,
    Station,
    User,
)

MISSING_TOKENS = {"", "na", "n/a", "nan", "null", "none", "-999", "-999.0", "-9999", "9999", "999.9", "err", "error", "-"}
TIMESTAMP_ALIASES = {"timestamp", "waktu_obs", "datetime_utc", "datetime", "tanggal_jam", "waktu", "obs_time", "date_time", "tgl_jam", "date", "tanggal", "time", "datetime_wib", "waktu_wib"}
STATION_ALIASES = {"station_code", "kode_aws", "kode_stasiun", "station_id", "stasiun", "station_name", "nama_stasiun", "station", "id_stasiun", "nama_aws", "lokasi", "wmo_id"}


def utcnow():
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _norm_col(name: str) -> str:
    return str(name).strip().lower().replace(" ", "_").replace("-", "_").replace("(", "").replace(")", "")


def _read_dataframe(file_bytes: bytes, filename: str) -> pd.DataFrame:
    lower_name = filename.lower()
    if lower_name.endswith(".xlsx"):
        import openpyxl

        wb = openpyxl.load_workbook(io.BytesIO(file_bytes), read_only=True, data_only=True)
        ws = wb.active
        rows_iter = ws.iter_rows(values_only=True)
        header = next(rows_iter, None)
        if not header:
            wb.close()
            return pd.DataFrame()
        cols = [str(h) if h is not None else f"col_{i}" for i, h in enumerate(header)]
        ncols = len(cols)
        data = []
        for r in rows_iter:
            row_vals = [("" if v is None else v) for v in r[:ncols]]
            if len(row_vals) < ncols:
                row_vals.extend([""] * (ncols - len(row_vals)))
            data.append(row_vals)
        wb.close()
        return pd.DataFrame(data, columns=cols)
    if lower_name.endswith(".xls"):
        return pd.read_excel(io.BytesIO(file_bytes), dtype=str)

    text = file_bytes.decode("utf-8-sig", errors="replace")
    sample = text[:4096]
    delimiter = ","
    try:
        dialect = csv.Sniffer().sniff(sample, delimiters=",;\t|")
        delimiter = dialect.delimiter
    except Exception:
        if sample.count(";") > sample.count(","):
            delimiter = ";"
    return pd.read_csv(io.StringIO(text), sep=delimiter, dtype=str, keep_default_na=False)


def _parse_timestamp(raw_ts: str) -> Optional[datetime]:
    val = str(raw_ts).strip()
    if not val or val.lower() in MISSING_TOKENS:
        return None
    val = val.replace("T", " ").replace("Z", "")
    formats = [
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%d %H:%M",
        "%d/%m/%Y %H:%M:%S",
        "%d/%m/%Y %H:%M",
        "%d-%m-%Y %H:%M:%S",
        "%d-%m-%Y %H:%M",
        "%Y/%m/%d %H:%M:%S",
        "%Y/%m/%d %H:%M",
    ]
    for fmt in formats:
        try:
            return datetime.strptime(val, fmt)
        except ValueError:
            continue
    parsed = pd.to_datetime(val, errors="coerce", dayfirst=True)
    if pd.isna(parsed):
        return None
    return parsed.to_pydatetime().replace(tzinfo=None)


def _resolve_station(raw_station: str, stations_by_code: Dict[str, Station], stations_by_name: Dict[str, Station]) -> Tuple[str, str]:
    token = str(raw_station).strip()
    upper = token.upper()
    if upper in stations_by_code:
        st = stations_by_code[upper]
        return st.station_code, st.station_name

    low = token.lower()
    for name_low, st in stations_by_name.items():
        if low == name_low or low in name_low or name_low in low:
            return st.station_code, st.station_name

    if "perak" in low or "surabaya" in low or "tprk" in low:
        st = stations_by_code.get("AWS-TPRK")
        if st:
            return st.station_code, st.station_name
    if "tuban" in low or "tbn" in low:
        st = stations_by_code.get("AWS-TBN")
        if st:
            return st.station_code, st.station_name
    if "lamongan" in low or "brondong" in low or "lmg" in low:
        st = stations_by_code.get("AWS-LMG")
        if st:
            return st.station_code, st.station_name

    code = upper[:32] if token else "AWS-UNK"
    return code, token or "Stasiun Tidak Dikenal"


def _parse_numeric(raw_val: str, raw_col_name: str, param_code: str) -> Tuple[Optional[float], str, bool]:
    """Parse numeric value and normalize maritime wind speed (m/s -> knots per BMKG Forecaster standard)."""
    if raw_val is None:
        return None, "NULL", True
    s = str(raw_val).strip()
    if s.lower() in MISSING_TOKENS:
        return None, s if s else "NULL", True

    cleaned = s.replace(",", ".")
    try:
        val = float(cleaned)
        if math.isnan(val) or math.isinf(val):
            return None, s, True
    except ValueError:
        return None, s, True

    # Convert m/s to knots when column name indicates m/s (or ws10m / kec_angin without 'kt')
    if param_code == "wind_speed":
        is_explicit_knots = "kt" in raw_col_name or "knot" in raw_col_name
        is_ms = "ms" in raw_col_name or "m_s" in raw_col_name or raw_col_name == "ws10m" or raw_col_name == "kec_angin"
        if is_ms and not is_explicit_knots:
            val = round(val * 1.94384, 2)

    return round(val, 2), s, False


def _detect_interval_type(timestamps: List[datetime]) -> str:
    """Detect whether data cadence is 10-minute (UPT archive) or 1-hour (Pusat feed)."""
    if len(timestamps) < 2:
        return "1h"
    sorted_ts = sorted(set(timestamps))
    diffs = [
        (sorted_ts[i] - sorted_ts[i - 1]).total_seconds() / 60.0
        for i in range(1, len(sorted_ts))
        if (sorted_ts[i] - sorted_ts[i - 1]).total_seconds() > 0
    ]
    if not diffs:
        return "1h"
    median_mins = sorted(diffs)[len(diffs) // 2]
    return "10m" if median_mins <= 20 else "1h"


def _find_raci(station_code: str, param_code: str, raci_rows: List[RaciRegistry]) -> RaciRegistry:
    for r in raci_rows:
        if r.station_code == station_code and r.parameter_scope == param_code:
            return r
    for r in raci_rows:
        if r.station_code == station_code and r.parameter_scope == "ALL":
            return r
    return raci_rows[0]


def _find_sop(violation_type: str, param_code: str, sop_rows: List[SopGuide]) -> SopGuide:
    for s in sop_rows:
        if s.violation_type == violation_type and s.parameter_scope == param_code:
            return s
    for s in sop_rows:
        if s.violation_type == violation_type and s.parameter_scope == "ALL":
            return s
    return sop_rows[0]


def inspect_etl_file(
    db: Session,
    file_bytes: bytes,
    filename: str,
) -> dict:
    df = _read_dataframe(file_bytes, filename)
    if df.empty:
        raise ValueError(f"File '{filename}' kosong atau tidak memiliki baris data.")

    dd_list = db.query(DataDictionary).all()
    stations = db.query(Station).order_by(Station.station_code.asc()).all()
    stations_by_code = {s.station_code.upper(): s for s in stations}
    stations_by_name = {s.station_name.lower(): s for s in stations}

    alias_to_dd: Dict[str, DataDictionary] = {}
    for dd in dd_list:
        alias_to_dd[dd.parameter_code.lower()] = dd
        for alias in dd.accepted_aliases.split(","):
            norm_a = _norm_col(alias)
            if norm_a:
                alias_to_dd[norm_a] = dd

    col_map = {_norm_col(c): c for c in df.columns}
    ts_col = next((col_map[c] for c in col_map if c in TIMESTAMP_ALIASES), None)
    st_col = next((col_map[c] for c in col_map if c in STATION_ALIASES), None)

    if not ts_col:
        raise ValueError(
            f"Kolom timestamp tidak ditemukan di '{filename}'. Gunakan salah satu alias: {', '.join(sorted(TIMESTAMP_ALIASES))}"
        )

    param_cols: List[Tuple[str, str, DataDictionary]] = []
    for norm_c, orig_c in col_map.items():
        if norm_c in alias_to_dd:
            param_cols.append((norm_c, orig_c, alias_to_dd[norm_c]))

    is_long_format = False
    if not param_cols and "parameter" in col_map and ("value" in col_map or "nilai" in col_map):
        is_long_format = True

    if not param_cols and not is_long_format:
        raise ValueError(
            f"Tidak ada kolom parameter cuaca yang dikenali di Data Dictionary pada file '{filename}'."
        )

    sample_ts = []
    for raw_ts in df[ts_col].tolist()[:200]:
        parsed = _parse_timestamp(str(raw_ts).strip())
        if parsed:
            sample_ts.append(parsed)
    interval_type = _detect_interval_type(sample_ts)

    detected_stations: List[dict] = []
    has_station_column = bool(st_col)
    if st_col:
        seen_codes = set()
        for raw_st in df[st_col].dropna().astype(str).tolist():
            token = raw_st.strip()
            if not token or token.lower() in MISSING_TOKENS:
                continue
            code, name = _resolve_station(token, stations_by_code, stations_by_name)
            if code not in seen_codes:
                seen_codes.add(code)
                detected_stations.append({"station_code": code, "station_name": name})
            if len(seen_codes) >= 20:
                break
        if not detected_stations:
            has_station_column = False

    detected_params = (
        [{"parameter_code": dd.parameter_code, "display_name": dd.display_name} for _, _, dd in param_cols]
        if not is_long_format
        else [{"parameter_code": "long_format", "display_name": "Format Panjang (parameter + value)"}]
    )

    return {
        "filename": filename,
        "total_rows": int(len(df)),
        "has_station_column": has_station_column,
        "needs_station_selection": not has_station_column,
        "ts_column": ts_col,
        "station_column": st_col,
        "interval_type": interval_type,
        "detected_parameters": detected_params,
        "detected_stations": detected_stations,
        "available_stations": [
            {"station_code": s.station_code, "station_name": s.station_name, "region": s.region}
            for s in stations
        ],
    }


def process_etl_upload(
    db: Session,
    file_bytes: bytes,
    filename: str,
    actor: User,
    manual_station_code: Optional[str] = None,
) -> dict:
    df = _read_dataframe(file_bytes, filename)
    if df.empty:
        raise ValueError(f"File '{filename}' kosong atau tidak memiliki baris data.")

    dd_list = db.query(DataDictionary).all()
    stations = db.query(Station).all()
    raci_list = db.query(RaciRegistry).all()
    sop_list = db.query(SopGuide).all()

    stations_by_code = {s.station_code.upper(): s for s in stations}
    stations_by_name = {s.station_name.lower(): s for s in stations}

    alias_to_dd: Dict[str, DataDictionary] = {}
    for dd in dd_list:
        alias_to_dd[dd.parameter_code.lower()] = dd
        for alias in dd.accepted_aliases.split(","):
            norm_a = _norm_col(alias)
            if norm_a:
                alias_to_dd[norm_a] = dd

    col_map = {_norm_col(c): c for c in df.columns}
    ts_col = next((col_map[c] for c in col_map if c in TIMESTAMP_ALIASES), None)
    st_col = next((col_map[c] for c in col_map if c in STATION_ALIASES), None)

    if not ts_col:
        raise ValueError(
            f"Kolom timestamp tidak ditemukan di '{filename}'. Gunakan salah satu alias: {', '.join(sorted(TIMESTAMP_ALIASES))}"
        )

    param_cols: List[Tuple[str, str, DataDictionary]] = []
    for norm_c, orig_c in col_map.items():
        if norm_c in alias_to_dd:
            param_cols.append((norm_c, orig_c, alias_to_dd[norm_c]))

    is_long_format = False
    if not param_cols and "parameter" in col_map and ("value" in col_map or "nilai" in col_map):
        is_long_format = True

    if not param_cols and not is_long_format:
        raise ValueError(
            f"Tidak ada kolom parameter cuaca yang dikenali di Data Dictionary pada file '{filename}'."
        )

    candidates = []
    parsed_timestamps = []
    ts_cache: Dict[str, Optional[datetime]] = {}
    station_cache: Dict[str, Tuple[str, str]] = {}

    resolved_manual_code: Optional[str] = None
    if manual_station_code:
        candidate_code = manual_station_code.strip().upper()
        if candidate_code not in stations_by_code:
            raise ValueError(f"Kode stasiun '{manual_station_code}' tidak terdaftar di master stasiun.")
        resolved_manual_code = candidate_code

    ts_values = df[ts_col].tolist()
    if st_col:
        raw_st_list = df[st_col].tolist()
        has_any_station = any(str(v).strip() and str(v).strip().lower() not in MISSING_TOKENS for v in raw_st_list)
        if not has_any_station:
            if not resolved_manual_code:
                raise ValueError(
                    f"Kolom stasiun '{st_col}' di '{filename}' kosong seluruhnya. Pilih stasiun secara manual terlebih dahulu."
                )
            st_values = [resolved_manual_code] * len(ts_values)
        else:
            st_values = [
                (str(v).strip() if (str(v).strip() and str(v).strip().lower() not in MISSING_TOKENS) else (resolved_manual_code or ""))
                for v in raw_st_list
            ]
    else:
        if not resolved_manual_code:
            raise ValueError(
                f"Kolom identitas stasiun tidak ditemukan di '{filename}'. Pilih stasiun secara manual dan konfirmasi sebelum mengunggah."
            )
        st_values = [resolved_manual_code] * len(ts_values)

    if is_long_format:
        p_values = df[col_map["parameter"]].tolist()
        val_col = col_map.get("value") or col_map.get("nilai")
        v_values = df[val_col].tolist()

        for raw_ts, raw_st, raw_p, raw_v in zip(ts_values, st_values, p_values, v_values):
            ts_key = str(raw_ts).strip()
            if ts_key not in ts_cache:
                ts_cache[ts_key] = _parse_timestamp(ts_key)
            obs_time = ts_cache[ts_key]
            if obs_time is None:
                obs_time = utcnow().replace(microsecond=0)
                ts_corrupt = True
            else:
                ts_corrupt = False
                parsed_timestamps.append(obs_time)

            st_key = str(raw_st).strip()
            if st_key not in station_cache:
                station_cache[st_key] = _resolve_station(st_key, stations_by_code, stations_by_name)
            station_code, station_name = station_cache[st_key]

            p_raw = _norm_col(raw_p)
            dd = alias_to_dd.get(p_raw)
            if dd:
                num_val, disp_raw, is_miss = _parse_numeric(raw_v, p_raw, dd.parameter_code)
                candidates.append(
                    {
                        "observed_at": obs_time,
                        "ts_corrupt": ts_corrupt,
                        "station_code": station_code,
                        "station_name": station_name,
                        "dd": dd,
                        "raw_value": disp_raw,
                        "numeric_value": num_val,
                        "is_missing": is_miss,
                    }
                )
    else:
        col_lists = [(norm_c, dd, df[orig_c].tolist()) for norm_c, orig_c, dd in param_cols]
        for row_idx, (raw_ts, raw_st) in enumerate(zip(ts_values, st_values)):
            ts_key = str(raw_ts).strip()
            if ts_key not in ts_cache:
                ts_cache[ts_key] = _parse_timestamp(ts_key)
            obs_time = ts_cache[ts_key]
            if obs_time is None:
                obs_time = utcnow().replace(microsecond=0)
                ts_corrupt = True
            else:
                ts_corrupt = False
                parsed_timestamps.append(obs_time)

            st_key = str(raw_st).strip()
            if st_key not in station_cache:
                station_cache[st_key] = _resolve_station(st_key, stations_by_code, stations_by_name)
            station_code, station_name = station_cache[st_key]

            for norm_c, dd, col_data in col_lists:
                num_val, disp_raw, is_miss = _parse_numeric(col_data[row_idx], norm_c, dd.parameter_code)
                candidates.append(
                    {
                        "observed_at": obs_time,
                        "ts_corrupt": ts_corrupt,
                        "station_code": station_code,
                        "station_name": station_name,
                        "dd": dd,
                        "raw_value": disp_raw,
                        "numeric_value": num_val,
                        "is_missing": is_miss,
                    }
                )

    if not candidates:
        raise ValueError(f"Tidak ada baris observasi yang dapat diproses dari '{filename}'.")

    interval_type = _detect_interval_type(parsed_timestamps)
    candidates.sort(key=lambda x: (x["station_code"], x["dd"].parameter_code, x["observed_at"]))

    last_seen: Dict[Tuple[str, str], Tuple[datetime, float, int]] = {}
    recent_records = (
        db.query(ObservationRecord)
        .filter(ObservationRecord.numeric_value.isnot(None))
        .order_by(ObservationRecord.observed_at.desc())
        .limit(500)
        .all()
    )
    for rec in reversed(recent_records):
        key = (rec.station_code, rec.parameter_code)
        prev = last_seen.get(key)
        if prev and prev[1] == rec.numeric_value:
            last_seen[key] = (rec.observed_at, rec.numeric_value, prev[2] + 1)
        else:
            last_seen[key] = (rec.observed_at, rec.numeric_value, 1)

    now = utcnow()
    batch_code = f"ETL-{now.strftime('%Y%m%d%H%M%S')}-{uuid.uuid4().hex[:4].upper()}"
    batch = EtlBatch(
        batch_code=batch_code,
        filename=filename,
        uploaded_by=actor.username,
        uploaded_at=now,
        interval_type=interval_type,
    )
    db.add(batch)
    db.flush()

    valid_count = 0
    warning_count = 0
    critical_count = 0
    new_cases = 0
    stations_seen = set()

    obs_objects: List[ObservationRecord] = []
    flagged_items: List[Tuple[ObservationRecord, DataDictionary, str, str, str, str, str, str, datetime]] = []

    for item in candidates:
        dd: DataDictionary = item["dd"]
        scode = item["station_code"]
        sname = item["station_name"]
        stations_seen.add(scode)
        val = item["numeric_value"]
        raw_v = item["raw_value"]
        obs_at = item["observed_at"]
        key = (scode, dd.parameter_code)

        qc_status = "Valid"
        qc_rule = None
        qc_detail = "Lolos seluruh validasi skema dan kualitas WMO-No. 8."
        schema_valid = True

        if item["ts_corrupt"]:
            qc_status = "Critical/Missing"
            qc_rule = "Missing Data"
            qc_detail = f"Format timestamp observasi tidak valid/korup pada {sname} ({dd.display_name})."
            schema_valid = False
        elif item["is_missing"] or val is None:
            qc_status = "Critical/Missing"
            qc_rule = "Missing Data"
            qc_detail = f"Data {dd.display_name} hilang/kosong atau bernilai sentinel ('{raw_v}')."
            schema_valid = False
        else:
            if val < dd.physical_min or val > dd.physical_max:
                qc_status = "Critical/Missing"
                qc_rule = "Range Check"
                qc_detail = (
                    f"Nilai {val} {dd.standard_unit} melampaui batas fisik WMO "
                    f"[{dd.physical_min}, {dd.physical_max}] {dd.standard_unit}."
                )
                schema_valid = False
            elif val < dd.valid_min or val > dd.valid_max:
                qc_status = "Warning/Suspect"
                qc_rule = "Range Check"
                qc_detail = (
                    f"Nilai {val} {dd.standard_unit} di luar batas wajar klimatologis "
                    f"[{dd.valid_min}, {dd.valid_max}] {dd.standard_unit}."
                )
            else:
                prev = last_seen.get(key)
                if prev is not None:
                    prev_time, prev_val, streak = prev
                    hours_diff = (obs_at - prev_time).total_seconds() / 3600.0
                    if 0 < hours_diff <= 3.0:
                        step_rate = abs(val - prev_val) / max(hours_diff, 1.0)
                        if step_rate > dd.max_step_per_hour * 1.6:
                            qc_status = "Critical/Missing"
                            qc_rule = "Step Check"
                            qc_detail = (
                                f"Lonjakan ekstrem {abs(val - prev_val):.2f} {dd.standard_unit} "
                                f"(dari {prev_val} ke {val} dalam {hours_diff:.2f} jam; batas {dd.max_step_per_hour}/jam)."
                            )
                        elif step_rate > dd.max_step_per_hour:
                            qc_status = "Warning/Suspect"
                            qc_rule = "Step Check"
                            qc_detail = (
                                f"Lonjakan drastis {abs(val - prev_val):.2f} {dd.standard_unit} "
                                f"(dari {prev_val} ke {val} dalam {hours_diff:.2f} jam; batas {dd.max_step_per_hour}/jam)."
                            )

                    # Exclude rainfall <= 0.2 mm (dry 0.0 and single tipping-bucket drizzle ticks)
                    if val == prev_val and not (dd.parameter_code == "rainfall" and val <= 0.2):
                        new_streak = streak + 1
                    else:
                        new_streak = 1

                    # Scale persistence limit for 10-minute cadence (3x hourly threshold = 2-3 hours)
                    p_limit = dd.persistence_limit * 3 if interval_type == "10m" else dd.persistence_limit
                    if qc_status == "Valid":
                        if new_streak >= p_limit + (6 if interval_type == "10m" else 2):
                            qc_status = "Critical/Missing"
                            qc_rule = "Persistence Check"
                            qc_detail = (
                                f"Sensor macet: nilai konstan {val} {dd.standard_unit} berulang "
                                f"{new_streak} kali berturut-turut (batas kritis {p_limit + (6 if interval_type == '10m' else 2)})."
                            )
                        elif new_streak >= p_limit:
                            qc_status = "Warning/Suspect"
                            qc_rule = "Persistence Check"
                            qc_detail = (
                                f"Indikasi sensor macet: nilai konstan {val} {dd.standard_unit} berulang "
                                f"{new_streak} kali berturut-turut (batas {p_limit})."
                            )
                    last_seen[key] = (obs_at, val, new_streak)
                else:
                    last_seen[key] = (obs_at, val, 1)

        if qc_status == "Valid":
            valid_count += 1
        elif qc_status == "Warning/Suspect":
            warning_count += 1
        else:
            critical_count += 1

        obs_rec = ObservationRecord(
            batch_id=batch.id,
            observed_at=obs_at,
            interval_type=interval_type,
            station_code=scode,
            station_name=sname,
            parameter_code=dd.parameter_code,
            parameter_name=dd.display_name,
            raw_value=raw_v,
            numeric_value=val,
            unit=dd.standard_unit,
            qc_status=qc_status,
            qc_rule_triggered=qc_rule,
            qc_detail=qc_detail,
            schema_valid=schema_valid,
            created_at=now,
        )
        obs_objects.append(obs_rec)

        if qc_status != "Valid":
            flagged_items.append((obs_rec, dd, scode, sname, raw_v, qc_status, qc_rule or "Missing Data", qc_detail, obs_at))

    # Batched multi-row insert for all observations (dramatically faster than per-row flush)
    db.add_all(obs_objects)
    db.flush()

    case_objects: List[AnomalyCase] = []
    case_meta_for_audit: List[Tuple[AnomalyCase, RaciRegistry, str, str, str, str]] = []
    for obs_rec, dd, scode, sname, raw_v, qc_status, qrule, qc_detail, obs_at in flagged_items:
        raci = _find_raci(scode, dd.parameter_code, raci_list)
        sop = _find_sop(qrule, dd.parameter_code, sop_list)
        sla_hours = raci.sla_hours_critical if qc_status == "Critical/Missing" else raci.sla_hours_warning
        case_code = f"ANM-{now.strftime('%y%m%d')}-{obs_rec.id:06d}"

        case = AnomalyCase(
            case_code=case_code,
            observation_id=obs_rec.id,
            station_code=scode,
            station_name=sname,
            parameter_code=dd.parameter_code,
            parameter_name=dd.display_name,
            observed_at=obs_at,
            raw_value=raw_v,
            severity=qc_status,
            violation_type=qrule,
            diagnostic_message=qc_detail,
            data_owner=raci.accountable_role,
            data_steward=raci.consulted_role,
            responsible_unit=raci.responsible_role,
            assigned_pic_username=raci.assigned_pic_username,
            assigned_pic_name=raci.assigned_pic_name,
            sop_code=sop.sop_code,
            status="Open",
            sla_due_at=now + timedelta(hours=sla_hours),
            is_escalated=False,
            detected_at=now,
            updated_at=now,
        )
        case_objects.append(case)
        case_meta_for_audit.append((case, raci, qrule, sname, dd.display_name, raw_v))
        new_cases += 1

    if case_objects:
        db.add_all(case_objects)
        db.flush()

    audit_objects: List[AuditTrail] = []
    for case, raci, qrule, sname, pname, raw_v in case_meta_for_audit:
        audit_objects.append(
            AuditTrail(
                audit_code=f"AUD-{batch.id:05d}-{case.id:07d}",
                case_id=case.id,
                case_code=case.case_code,
                event_time=now,
                actor_username=actor.username,
                actor_name=actor.full_name,
                actor_role=actor.role,
                action_type="DETECTED",
                previous_status=None,
                new_status="Open",
                assigned_pic=raci.assigned_pic_name,
                notes=(
                    f"[{qrule}] Terdeteksi pada {sname} ({pname}={raw_v}, interval {interval_type}). "
                    f"Otomatis ditugaskan ke {raci.assigned_pic_name} ({raci.responsible_role})."
                ),
            )
        )

    batch.total_rows = len(candidates)
    batch.valid_count = valid_count
    batch.warning_count = warning_count
    batch.critical_count = critical_count
    batch.stations_detected = ", ".join(sorted(stations_seen))

    audit_objects.append(
        AuditTrail(
            audit_code=f"AUD-ETL-{batch.id:05d}-{uuid.uuid4().hex[:6].upper()}",
            case_id=None,
            case_code=None,
            event_time=now,
            actor_username=actor.username,
            actor_name=actor.full_name,
            actor_role=actor.role,
            action_type="ETL_IMPORT",
            previous_status=None,
            new_status="COMPLETED",
            assigned_pic="-",
            notes=(
                f"Unggah ETL '{filename}' ({batch_code}, interval {interval_type}): {len(candidates)} observasi distandarkan "
                f"(Valid: {valid_count}, Warning: {warning_count}, Critical/Missing: {critical_count})."
            ),
        )
    )
    db.add_all(audit_objects)

    db.commit()

    return {
        "batch_code": batch.batch_code,
        "filename": batch.filename,
        "uploaded_at": batch.uploaded_at.isoformat(),
        "interval_type": batch.interval_type,
        "total_rows": batch.total_rows,
        "valid_count": batch.valid_count,
        "warning_count": batch.warning_count,
        "critical_count": batch.critical_count,
        "new_anomaly_cases": new_cases,
        "stations_detected": sorted(stations_seen),
    }
