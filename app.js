// ============================================================
// 設定エリア（将来データセットや語彙を入れ替える場合はここを変更）
// ============================================================
const DATA_SQL_PATH = "./data.sql";
const SQL_WASM_CDN  = "https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.10.3/";

// システム定数：距離遷移の探索上限（km）と最大表示件数
const ACTIVITY_RADIUS_KM = 2.0;
const MAX_ACTIVITY_RADIUS_KM = ACTIVITY_RADIUS_KM; // 後方互換エイリアス
const STAY_TOP_K = 5; // パターン①・③：移動先から近い順に抽出する宿泊施設の上位件数
// パターン③（活動起点）の表示モード切替
//   true  = 案C：同率1位の活動スポット各行に「最寄り拠点・距離」を併記＋クリック切替
//   false = 案A：活動スポット名・体験・類似度のみ＋クリック切替
const P3_SHOW_HUB_IN_ACT_LIST = true;
// パターン①・②・④（移動起点・滞在起点）の要約行表示切替
//   true  = 案C：同率1位の各候補ボタンに後続遷移の要約（件数・最寄り拠点・移動距離）を併記＋クリック切替
//   false = 案A：基本情報のみ＋クリック切替
const SHOW_SUMMARY_IN_ORIGIN_LIST = true;

const DEFAULT_STATE = {
  originHub: "東京駅",
  pattern: "p1",
  moveWords: ["寒い", "安い"],
  stayFilter: { maxCost: 10000 },
  stayWords: ["ゆったりした", "機能的"],
  activityWords: ["ご当地の", "おいしい", "ワクワクする"]
};

// 活動空間17軸（data.sql の activity_matrix と同一順）
const ACT_FP_COLS = [
  "fp1_海が近い",
  "fp2_軽食が食べられる",
  "fp3_おいしい",
  "fp4_ご当地の",
  "fp5_和風な",
  "fp6_体験型の",
  "fp7_歴史的な建物",
  "fp8_華やかな",
  "fp9_癒される",
  "fp10_ワクワクする",
  "fp11_落ち着く",
  "fp12_お酒が楽しめる",
  "fp13_下町の・レトロな",
  "fp14_学べる",
  "fp15_自然・緑が多い",
  "fp16_高級感のある",
  "fp17_眺望・景色が良い"
];

let db = null;
let leafletMap = null;
let mapLayerGroup = null;
let p1State = { items: [], selectedIndex: 0 };
let p2State = { items: [], selectedIndex: 0 };
let p3State = { items: [], selectedIndex: 0 };
let p4State = { items: [], selectedIndex: 0 };

// ============================================================
// 共通SQL部品（移動6軸・滞在9軸・活動17軸）
// ============================================================
const MOVE_X_TEMP    = "CASE WHEN (dest.temp - o.temp) >= 5.0 THEN 1 WHEN (dest.temp - o.temp) <= -5.0 THEN -1 ELSE 0 END";
const MOVE_X_HUM     = "CASE WHEN (dest.hum - o.hum) >= 15 THEN 1 WHEN (dest.hum - o.hum) <= -15 THEN -1 ELSE 0 END";
const MOVE_X_WEATHER = "CASE WHEN (dest.weather - o.weather) > 0 THEN 1 WHEN (dest.weather - o.weather) < 0 THEN -1 ELSE 0 END";
const MOVE_X_RAIN    = "CASE WHEN (dest.rain - o.rain) >= 10.0 THEN 1 WHEN (dest.rain - o.rain) <= -10.0 THEN -1 ELSE 0 END";
const MOVE_X_SNOW    = "CASE WHEN (dest.snow - o.snow) >= 5 THEN 1 WHEN (dest.snow - o.snow) <= -5 THEN -1 ELSE 0 END";
const MOVE_X_PRICE   = "CASE WHEN (dest.price - o.price) >= 3.0 THEN 1 WHEN (dest.price - o.price) <= -3.0 THEN -1 ELSE 0 END";

const MOVE_Q_CTE = `
  SELECT
    SIGN(COALESCE(SUM(d.v_temp), 0))    AS q_temp,
    SIGN(COALESCE(SUM(d.v_hum), 0))     AS q_hum,
    SIGN(COALESCE(SUM(d.v_weather), 0)) AS q_weather,
    SIGN(COALESCE(SUM(d.v_rain), 0))    AS q_rain,
    SIGN(COALESCE(SUM(d.v_snow), 0))    AS q_snow,
    SIGN(COALESCE(SUM(d.v_price), 0))   AS q_price
  FROM input_move_words w
  JOIN move_impression_dict d ON w.word = d.word`;

const MOVE_X_CTE = `
  SELECT
    o.hub AS origin_hub, o.m_lat AS o_lat, o.m_lng AS o_lng,
    dest.hub AS dest_hub, dest.m_lat, dest.m_lng,
    ${MOVE_X_TEMP}    AS x_temp,
    ${MOVE_X_HUM}     AS x_hum,
    ${MOVE_X_WEATHER} AS x_weather,
    ${MOVE_X_RAIN}    AS x_rain,
    ${MOVE_X_SNOW}    AS x_snow,
    ${MOVE_X_PRICE}   AS x_price
  FROM input_common_origin io
  JOIN move_matrix o    ON io.origin_hub = o.hub
  JOIN move_matrix dest ON dest.hub <> o.hub`;

const MOVE_DOT_EXPR = `(x.x_temp*q.q_temp + x.x_hum*q.q_hum + x.x_weather*q.q_weather + x.x_rain*q.q_rain + x.x_snow*q.q_snow + x.x_price*q.q_price)`;
const MOVE_NORM_X_EXPR = `SQRT(POW(x.x_temp,2) + POW(x.x_hum,2) + POW(x.x_weather,2) + POW(x.x_rain,2) + POW(x.x_snow,2) + POW(x.x_price,2))`;
const MOVE_NORM_Q_EXPR = `SQRT(POW(q.q_temp,2) + POW(q.q_hum,2) + POW(q.q_weather,2) + POW(q.q_rain,2) + POW(q.q_snow,2) + POW(q.q_price,2))`;
const MOVE_SIM_EXPR = `COALESCE(1.0 * ${MOVE_DOT_EXPR} / NULLIF(${MOVE_NORM_X_EXPR} * ${MOVE_NORM_Q_EXPR}, 0), 0)`;

const STAY_Q_CTE = `
  SELECT
    SIGN(COALESCE(SUM(d.v_f1), 0)) AS q1,
    SIGN(COALESCE(SUM(d.v_f2), 0)) AS q2,
    SIGN(COALESCE(SUM(d.v_f3), 0)) AS q3,
    SIGN(COALESCE(SUM(d.v_f4), 0)) AS q4,
    SIGN(COALESCE(SUM(d.v_f5), 0)) AS q5,
    SIGN(COALESCE(SUM(d.v_f6), 0)) AS q6,
    SIGN(COALESCE(SUM(d.v_f7), 0)) AS q7,
    SIGN(COALESCE(SUM(d.v_f8), 0)) AS q8,
    SIGN(COALESCE(SUM(d.v_f9), 0)) AS q9
  FROM input_stay_words w
  JOIN stay_impression_dict d ON w.word = d.word`;

const STAY_DOT_EXPR = `(s."f1_高級感"*q.q1 + s."f2_ゆったりした"*q.q2 + s."f3_機能的"*q.q3 + s."f4_開放的"*q.q4 + s."f5_癒される"*q.q5 + s."f6_リゾート感"*q.q6 + s."f7_新しい"*q.q7 + s."f8_和風な"*q.q8 + s."f9_歴史的な"*q.q9)`;
const STAY_NORM_X_EXPR = `SQRT(POW(s."f1_高級感",2) + POW(s."f2_ゆったりした",2) + POW(s."f3_機能的",2) + POW(s."f4_開放的",2) + POW(s."f5_癒される",2) + POW(s."f6_リゾート感",2) + POW(s."f7_新しい",2) + POW(s."f8_和風な",2) + POW(s."f9_歴史的な",2))`;
const STAY_NORM_Q_EXPR = `SQRT(POW(q.q1,2) + POW(q.q2,2) + POW(q.q3,2) + POW(q.q4,2) + POW(q.q5,2) + POW(q.q6,2) + POW(q.q7,2) + POW(q.q8,2) + POW(q.q9,2))`;
const STAY_SIM_EXPR = `COALESCE(1.0 * ${STAY_DOT_EXPR} / NULLIF(${STAY_NORM_X_EXPR} * ${STAY_NORM_Q_EXPR}, 0), 0)`;

const ACT_Q_CTE = `
  SELECT
    ${ACT_FP_COLS.map((_, i) => `SIGN(COALESCE(SUM(d.v_fp${i + 1}), 0)) AS q${i + 1}`).join(",\n    ")}
  FROM input_activity_words w
  JOIN activity_impression_dict d ON w.word = d.word`;

const ACT_DOT_EXPR = `(${ACT_FP_COLS.map((col, i) => `a."${col}"*q.q${i + 1}`).join(" + ")})`;
const ACT_NORM_X_EXPR = `SQRT(${ACT_FP_COLS.map((col) => `POW(a."${col}",2)`).join(" + ")})`;
const ACT_NORM_Q_EXPR = `SQRT(${ACT_FP_COLS.map((_, i) => `POW(q.q${i + 1},2)`).join(" + ")})`;
const ACT_SIM_EXPR = `COALESCE(1.0 * ${ACT_DOT_EXPR} / NULLIF(${ACT_NORM_X_EXPR} * ${ACT_NORM_Q_EXPR}, 0), 0)`;

// ============================================================
// 初期化（sql.js ロード ＋ data.sql 読み込み ＋ SQL関数登録）
// ============================================================
async function initApp() {
  const statusEl = document.getElementById("status-bar");
  try {
    const SQL = await initSqlJs({
      locateFile: (file) => `${SQL_WASM_CDN}${file}`
    });

    const response = await fetch(DATA_SQL_PATH);
    if (!response.ok) {
      throw new Error(`data.sql の読み込みに失敗しました (HTTP ${response.status})`);
    }
    const sqlText = await response.text();

    db = new SQL.Database();
    registerCustomFunctions(db);
    db.run(sqlText);

    buildInputControlsFromDB();
    renderBaseTablesPreview();
    bindEvents();

    document.getElementById("run-btn").disabled = false;
    document.getElementById("reset-btn").disabled = false;
    statusEl.textContent = "準備完了：data.sql（3独立空間マトリクス）をブラウザ内SQLiteに読み込みました。";

    runRecommendation();
  } catch (err) {
    statusEl.textContent = `エラー: ${err.message}（※ローカル直開きではなく GitHub Pages またはローカルサーバ経由で開いてください）`;
    statusEl.classList.add("error");
    console.error(err);
  }
}

// SQLiteへ大円距離・数学関数を登録
function registerCustomFunctions(database) {
  database.create_function("calc_distance_km", (lat1, lng1, lat2, lng2) => {
    if (lat1 == null || lng1 == null || lat2 == null || lng2 == null) return null;
    const toRad = (deg) => (deg * Math.PI) / 180.0;
    const v =
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lng2) - toRad(lng1)) +
      Math.sin(toRad(lat1)) * Math.sin(toRad(lat2));
    const clamped = Math.min(1.0, Math.max(-1.0, v));
    return 6371.0 * Math.acos(clamped);
  });

  database.create_function("SIGN", (x) => {
    if (x == null) return 0;
    return x > 0 ? 1 : x < 0 ? -1 : 0;
  });

  database.create_function("POW", (a, b) => {
    if (a == null || b == null) return 0;
    return Math.pow(a, b);
  });

  database.create_function("SQRT", (x) => {
    if (x == null || x <= 0) return 0;
    return Math.sqrt(x);
  });
}

// ============================================================
// DBの内容からUI選択肢を動的生成（data.sql変更時に自動追従）
// ============================================================
function buildInputControlsFromDB() {
  const hubs = queryRows("SELECT hub FROM move_matrix ORDER BY rowid;");
  const originSelect = document.getElementById("origin-select");
  originSelect.innerHTML = hubs
    .map((r) => `<option value="${escapeHtml(r.hub)}">${escapeHtml(r.hub)}</option>`)
    .join("");

  renderWordChips("move-words-box", "move-word", queryRows("SELECT word FROM move_impression_dict ORDER BY rowid;"));
  renderWordChips("stay-words-box", "stay-word", queryRows("SELECT word FROM stay_impression_dict ORDER BY rowid;"));
  renderWordChips("activity-words-box", "activity-word", queryRows("SELECT word FROM activity_impression_dict ORDER BY rowid;"));

  applyDefaultInputs();
}

function renderWordChips(containerId, inputName, rows) {
  const container = document.getElementById(containerId);
  container.innerHTML = rows
    .map(
      (r) => `
      <label class="chip-label">
        <input type="checkbox" name="${inputName}" value="${escapeHtml(r.word)}" />
        <span>${escapeHtml(r.word)}</span>
      </label>`
    )
    .join("");
}

function applyDefaultInputs() {
  document.getElementById("origin-select").value = DEFAULT_STATE.originHub;
  document.querySelector(`input[name="pattern"][value="${DEFAULT_STATE.pattern}"]`).checked = true;
  document.getElementById("max-cost").value = DEFAULT_STATE.stayFilter.maxCost;

  setCheckedValues("move-word", DEFAULT_STATE.moveWords);
  setCheckedValues("stay-word", DEFAULT_STATE.stayWords);
  setCheckedValues("activity-word", DEFAULT_STATE.activityWords);

  toggleInputAreas();
}

function setCheckedValues(name, values) {
  document.querySelectorAll(`input[name="${name}"]`).forEach((el) => {
    el.checked = values.includes(el.value);
  });
}

function getCheckedValues(name) {
  return Array.from(document.querySelectorAll(`input[name="${name}"]:checked`)).map((el) => el.value);
}

// ============================================================
// イベント設定
// ============================================================
function bindEvents() {
  document.querySelectorAll('input[name="pattern"]').forEach((radio) => {
    radio.addEventListener("change", () => {
      toggleInputAreas();
      runRecommendation();
    });
  });

  document.getElementById("run-btn").addEventListener("click", runRecommendation);

  document.getElementById("reset-btn").addEventListener("click", () => {
    applyDefaultInputs();
    runRecommendation();
  });

  document.getElementById("toggle-trace-btn").addEventListener("click", () => {
    document.getElementById("trace-area").classList.toggle("hidden");
  });
}

function toggleInputAreas() {
  const pattern = document.querySelector('input[name="pattern"]:checked').value;
  document.getElementById("input-area-move").classList.toggle("hidden", !(pattern === "p1" || pattern === "p4"));
  document.getElementById("input-area-stay").classList.toggle("hidden", pattern !== "p2");
  document.getElementById("input-area-activity").classList.toggle("hidden", pattern !== "p3");
}

// ============================================================
// UI入力値をSQLiteの入力テーブルへ反映
// ============================================================
function syncInputsToDB() {
  const originHub = document.getElementById("origin-select").value;
  const moveWords = getCheckedValues("move-word");
  const stayWords = getCheckedValues("stay-word");
  const activityWords = getCheckedValues("activity-word");
  const maxCost = Number(document.getElementById("max-cost").value) || 0;

  db.run("DELETE FROM input_common_origin;");
  db.run("INSERT INTO input_common_origin (origin_hub) VALUES (?);", [originHub]);

  db.run("DELETE FROM input_move_words;");
  moveWords.forEach((w) => db.run("INSERT INTO input_move_words (word) VALUES (?);", [w]));

  db.run("DELETE FROM input_stay_filter;");
  db.run("INSERT INTO input_stay_filter (max_cost) VALUES (?);", [maxCost]);

  db.run("DELETE FROM input_stay_words;");
  stayWords.forEach((w) => db.run("INSERT INTO input_stay_words (word) VALUES (?);", [w]));

  db.run("DELETE FROM input_activity_words;");
  activityWords.forEach((w) => db.run("INSERT INTO input_activity_words (word) VALUES (?);", [w]));

  return { originHub, moveWords, stayWords, activityWords, maxCost };
}

// ============================================================
// 各パターンのSQL定義
// ============================================================
const PATTERN_PIPELINES = {
  // パターン①：移動（最大類似度の同率1位を全件） → 滞在（近い順・上位5件） → 活動（各ホテルから2km以内・重複除去）
  p1: {
    label: "① 移動 → 滞在 → 活動",
    originSpace: "move",
    steps: [
      {
        title: "Step 1a: 移動クエリベクトル q_m",
        highlightCount: 0,
        sql: `
          WITH q AS (${MOVE_Q_CTE})
          SELECT q.*, ROUND(${MOVE_NORM_Q_EXPR}, 3) AS norm_q
          FROM q;`
      },
      {
        title: "Step 1b: 出発地と他拠点の環境差分および閾値符号ベクトル x_m",
        highlightCount: 0,
        sql: `
          SELECT
            o.hub AS origin_hub,
            dest.hub AS dest_hub,
            ROUND(dest.temp - o.temp, 1)   AS diff_temp,    ${MOVE_X_TEMP}    AS x_temp,
            dest.hum - o.hum               AS diff_hum,     ${MOVE_X_HUM}     AS x_hum,
            dest.weather - o.weather       AS diff_weather, ${MOVE_X_WEATHER} AS x_weather,
            ROUND(dest.rain - o.rain, 1)   AS diff_rain,    ${MOVE_X_RAIN}    AS x_rain,
            dest.snow - o.snow             AS diff_snow,    ${MOVE_X_SNOW}    AS x_snow,
            ROUND(dest.price - o.price, 1) AS diff_price,   ${MOVE_X_PRICE}   AS x_price
          FROM input_common_origin io
          JOIN move_matrix o    ON io.origin_hub = o.hub
          JOIN move_matrix dest ON dest.hub <> o.hub;`
      }
    ],
    topMovesSql: `
      WITH q AS (${MOVE_Q_CTE}),
      x AS (${MOVE_X_CTE}),
      scored AS (
        SELECT
          x.origin_hub, x.o_lat, x.o_lng,
          x.dest_hub, x.m_lat AS dest_lat, x.m_lng AS dest_lng,
          ${MOVE_SIM_EXPR} AS raw_sim,
          ROUND(${MOVE_SIM_EXPR}, 3) AS sim_score,
          calc_distance_km(x.o_lat, x.o_lng, x.m_lat, x.m_lng) AS raw_move_dist_km,
          ROUND(calc_distance_km(x.o_lat, x.o_lng, x.m_lat, x.m_lng), 1) AS move_dist_km
        FROM x CROSS JOIN q
      ),
      max_info AS (
        SELECT MAX(raw_sim) AS max_sim FROM scored
      ),
      p1_top_moves AS (
        SELECT s.*
        FROM scored s CROSS JOIN max_info mi
        WHERE ABS(s.raw_sim - mi.max_sim) < 1e-9
      ),
      stays_ranked AS (
        SELECT
          m.dest_hub, s.hotel, s.h_lat, s.h_lng,
          ROW_NUMBER() OVER (
            PARTITION BY m.dest_hub
            ORDER BY calc_distance_km(m.dest_lat, m.dest_lng, s.h_lat, s.h_lng) ASC, s.hotel ASC
          ) AS stay_rn
        FROM p1_top_moves m
        CROSS JOIN stay_matrix s
      ),
      top_stays AS (
        SELECT dest_hub, hotel, h_lat, h_lng
        FROM stays_ranked
        WHERE stay_rn <= ${STAY_TOP_K}
      ),
      dedup_acts AS (
        SELECT
          ts.dest_hub, a.shop,
          ROW_NUMBER() OVER (
            PARTITION BY ts.dest_hub, a.shop
            ORDER BY calc_distance_km(ts.h_lat, ts.h_lng, a.s_lat, a.s_lng) ASC, ts.hotel ASC
          ) AS act_rn
        FROM top_stays ts
        JOIN activity_matrix a
          ON calc_distance_km(ts.h_lat, ts.h_lng, a.s_lat, a.s_lng) <= ${ACTIVITY_RADIUS_KM}
      ),
      act_counts AS (
        SELECT dest_hub, COUNT(*) AS act_count
        FROM dedup_acts
        WHERE act_rn = 1
        GROUP BY dest_hub
      )
      SELECT
        m.origin_hub, m.dest_hub, m.dest_lat, m.dest_lng,
        m.raw_sim, m.sim_score, m.move_dist_km,
        COALESCE(ac.act_count, 0) AS act_count
      FROM p1_top_moves m
      LEFT JOIN act_counts ac ON ac.dest_hub = m.dest_hub
      ORDER BY m.raw_move_dist_km ASC, m.dest_hub ASC;`,
    step1cSql: `
      WITH q AS (${MOVE_Q_CTE}),
      x AS (${MOVE_X_CTE}),
      calc AS (
        SELECT
          x.origin_hub, x.dest_hub,
          ${MOVE_DOT_EXPR}    AS dot_product,
          ${MOVE_NORM_X_EXPR} AS norm_x,
          ${MOVE_NORM_Q_EXPR} AS norm_q,
          ${MOVE_SIM_EXPR}    AS raw_sim,
          calc_distance_km(x.o_lat, x.o_lng, x.m_lat, x.m_lng) AS raw_move_dist_km
        FROM x CROSS JOIN q
      ),
      max_info AS (
        SELECT MAX(raw_sim) AS max_sim FROM calc
      )
      SELECT
        c.origin_hub, c.dest_hub,
        c.dot_product AS 内積_分子,
        ROUND(c.norm_x, 3) AS norm_x,
        ROUND(c.norm_q, 3) AS norm_q,
        ROUND(c.norm_x * c.norm_q, 3) AS 分母,
        ROUND(c.raw_sim, 3) AS sim_move
      FROM calc c CROSS JOIN max_info mi
      ORDER BY CASE WHEN ABS(c.raw_sim - mi.max_sim) < 1e-9 THEN 0 ELSE 1 END ASC,
               CASE WHEN ABS(c.raw_sim - mi.max_sim) < 1e-9 THEN 0.0 ELSE -c.raw_sim END ASC,
               c.raw_move_dist_km ASC,
               c.dest_hub ASC;`,
    staysByHubSql: `
      SELECT
        s.hotel, s.cost, s.h_lat AS stay_lat, s.h_lng AS stay_lng,
        ROUND(calc_distance_km(m.m_lat, m.m_lng, s.h_lat, s.h_lng), 2) AS stay_dist_km
      FROM move_matrix m
      CROSS JOIN stay_matrix s
      WHERE m.hub = ?
      ORDER BY calc_distance_km(m.m_lat, m.m_lng, s.h_lat, s.h_lng) ASC, s.hotel ASC
      LIMIT ${STAY_TOP_K};`,
    actsByHubViaStaysSql: `
      WITH p1_stays AS (
        SELECT s.hotel, s.h_lat, s.h_lng
        FROM move_matrix m
        CROSS JOIN stay_matrix s
        WHERE m.hub = ?
        ORDER BY calc_distance_km(m.m_lat, m.m_lng, s.h_lat, s.h_lng) ASC, s.hotel ASC
        LIMIT ${STAY_TOP_K}
      ),
      raw_acts AS (
        SELECT
          a.shop, a.verb, a.s_lat AS act_lat, a.s_lng AS act_lng,
          s.hotel AS nearest_hotel,
          calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng) AS raw_dist_km,
          ROUND(calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng), 2) AS act_dist_km,
          ROW_NUMBER() OVER (
            PARTITION BY a.shop
            ORDER BY calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng) ASC, s.hotel ASC
          ) AS rn
        FROM p1_stays s
        JOIN activity_matrix a
          ON calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng) <= ${ACTIVITY_RADIUS_KM}
      )
      SELECT shop, verb, act_lat, act_lng, nearest_hotel, act_dist_km
      FROM raw_acts
      WHERE rn = 1
      ORDER BY raw_dist_km ASC, shop ASC;`,
    step2ForHubSql: `
      SELECT
        m.hub AS 基準移動先, s.hotel, s.cost,
        ROUND(calc_distance_km(m.m_lat, m.m_lng, s.h_lat, s.h_lng), 2) AS dist_km
      FROM move_matrix m
      CROSS JOIN stay_matrix s
      WHERE m.hub = ?
      ORDER BY calc_distance_km(m.m_lat, m.m_lng, s.h_lat, s.h_lng) ASC, s.hotel ASC
      LIMIT ${STAY_TOP_K};`,
    step3ForHubSql: `
      WITH p1_stays AS (
        SELECT s.hotel, s.h_lat, s.h_lng
        FROM move_matrix m
        CROSS JOIN stay_matrix s
        WHERE m.hub = ?
        ORDER BY calc_distance_km(m.m_lat, m.m_lng, s.h_lat, s.h_lng) ASC, s.hotel ASC
        LIMIT ${STAY_TOP_K}
      ),
      raw_acts AS (
        SELECT
          a.shop, a.verb, s.hotel AS nearest_hotel,
          calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng) AS raw_dist_km,
          ROUND(calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng), 2) AS dist_km,
          ROW_NUMBER() OVER (
            PARTITION BY a.shop
            ORDER BY calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng) ASC, s.hotel ASC
          ) AS rn
        FROM p1_stays s
        JOIN activity_matrix a
          ON calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng) <= ${ACTIVITY_RADIUS_KM}
      )
      SELECT shop, verb, nearest_hotel AS 最寄り滞在先, dist_km AS 最短距離_km
      FROM raw_acts
      WHERE rn = 1
      ORDER BY raw_dist_km ASC, shop ASC;`
  },

  // パターン②：滞在（料金フィルタ通過＆最大類似度の同率1位を全件） → 活動（半径2km以内・全件） → 移動
  p2: {
    label: "② 滞在 → 活動 → 移動",
    originSpace: "stay",
    steps: [
      {
        title: "Step 1a: 滞在クエリベクトル q_s",
        highlightCount: 0,
        sql: `
          WITH q AS (${STAY_Q_CTE})
          SELECT q.*, ROUND(${STAY_NORM_Q_EXPR}, 3) AS norm_q
          FROM q;`
      },
      {
        title: "Step 1b: 滞在空間 料金フィルタリング判定（全件）",
        highlightCount: 0,
        sql: `
          SELECT
            s.hotel, s.cost, f.max_cost,
            CASE WHEN s.cost <= f.max_cost THEN '通過' ELSE '除外' END AS filter_status
          FROM stay_matrix s CROSS JOIN input_stay_filter f
          ORDER BY CASE WHEN s.cost <= f.max_cost THEN 0 ELSE 1 END ASC, s.cost ASC;`
      }
    ],
    topStaysSql: `
      WITH origin_info AS (
        SELECT m.hub AS origin_hub, m.m_lat AS o_lat, m.m_lng AS o_lng
        FROM input_common_origin io JOIN move_matrix m ON io.origin_hub = m.hub
      ),
      q AS (${STAY_Q_CTE}),
      scored AS (
        SELECT
          s.hotel, s.cost, s.h_lat AS stay_lat, s.h_lng AS stay_lng,
          ${STAY_SIM_EXPR} AS raw_sim,
          ROUND(${STAY_SIM_EXPR}, 3) AS sim_score
        FROM stay_matrix s CROSS JOIN input_stay_filter f CROSS JOIN q
        WHERE s.cost <= f.max_cost
      ),
      max_info AS (
        SELECT MAX(raw_sim) AS max_sim FROM scored
      ),
      p2_top_stays AS (
        SELECT s.*
        FROM scored s CROSS JOIN max_info mi
        WHERE ABS(s.raw_sim - mi.max_sim) < 1e-9
      ),
      act_counts AS (
        SELECT s.hotel, s.cost, COUNT(a.shop) AS act_count
        FROM p2_top_stays s
        LEFT JOIN activity_matrix a
          ON calc_distance_km(s.stay_lat, s.stay_lng, a.s_lat, a.s_lng) <= ${ACTIVITY_RADIUS_KM}
        GROUP BY s.hotel, s.cost
      ),
      nearest_act_ranked AS (
        SELECT
          s.hotel, s.cost, a.shop, a.s_lat, a.s_lng,
          ROW_NUMBER() OVER (
            PARTITION BY s.hotel, s.cost
            ORDER BY calc_distance_km(s.stay_lat, s.stay_lng, a.s_lat, a.s_lng) ASC, a.shop ASC
          ) AS rn
        FROM p2_top_stays s
        JOIN activity_matrix a
          ON calc_distance_km(s.stay_lat, s.stay_lng, a.s_lat, a.s_lng) <= ${ACTIVITY_RADIUS_KM}
      ),
      nearest_act AS (
        SELECT hotel, cost, shop, s_lat, s_lng
        FROM nearest_act_ranked
        WHERE rn = 1
      ),
      ref_points AS (
        SELECT
          s.hotel, s.cost, s.stay_lat, s.stay_lng, s.raw_sim, s.sim_score,
          COALESCE(ac.act_count, 0) AS act_count,
          CASE WHEN na.shop IS NULL THEN 1 ELSE 0 END AS ref_is_stay,
          COALESCE(na.shop, s.hotel) AS ref_name,
          COALESCE(na.s_lat, s.stay_lat) AS ref_lat,
          COALESCE(na.s_lng, s.stay_lng) AS ref_lng
        FROM p2_top_stays s
        LEFT JOIN act_counts ac ON ac.hotel = s.hotel AND ac.cost = s.cost
        LEFT JOIN nearest_act na ON na.hotel = s.hotel AND na.cost = s.cost
      ),
      hub_ranked AS (
        SELECT
          r.hotel, r.cost, r.stay_lat, r.stay_lng, r.raw_sim, r.sim_score,
          r.act_count, r.ref_is_stay, r.ref_name,
          oi.origin_hub,
          m.hub AS dest_hub, m.m_lat AS dest_lat, m.m_lng AS dest_lng,
          ROUND(calc_distance_km(r.ref_lat, r.ref_lng, m.m_lat, m.m_lng), 2) AS step3_dist_km,
          ROUND(calc_distance_km(oi.o_lat, oi.o_lng, m.m_lat, m.m_lng), 1) AS move_dist_km,
          ROW_NUMBER() OVER (
            PARTITION BY r.hotel, r.cost
            ORDER BY calc_distance_km(r.ref_lat, r.ref_lng, m.m_lat, m.m_lng) ASC, m.hub ASC
          ) AS rn
        FROM ref_points r
        CROSS JOIN origin_info oi
        CROSS JOIN move_matrix m
      )
      SELECT
        hotel, cost, stay_lat, stay_lng, raw_sim, sim_score,
        act_count, ref_is_stay, ref_name,
        origin_hub, dest_hub, dest_lat, dest_lng,
        step3_dist_km, move_dist_km
      FROM hub_ranked
      WHERE rn = 1
      ORDER BY cost ASC, hotel ASC;`,
    step1cSql: `
      WITH q AS (${STAY_Q_CTE}),
      calc AS (
        SELECT
          s.hotel, s.cost,
          ${STAY_DOT_EXPR}    AS dot_product,
          ${STAY_NORM_X_EXPR} AS norm_x,
          ${STAY_NORM_Q_EXPR} AS norm_q,
          ${STAY_SIM_EXPR}    AS raw_sim
        FROM stay_matrix s CROSS JOIN input_stay_filter f CROSS JOIN q
        WHERE s.cost <= f.max_cost
      ),
      max_info AS (
        SELECT MAX(raw_sim) AS max_sim FROM calc
      )
      SELECT
        c.hotel, c.cost,
        c.dot_product AS 内積_分子,
        ROUND(c.norm_x, 3) AS norm_x,
        ROUND(c.norm_q, 3) AS norm_q,
        ROUND(c.norm_x * c.norm_q, 3) AS 分母,
        ROUND(c.raw_sim, 3) AS sim_stay
      FROM calc c CROSS JOIN max_info mi
      ORDER BY CASE WHEN ABS(c.raw_sim - mi.max_sim) < 1e-9 THEN 0 ELSE 1 END ASC,
               CASE WHEN ABS(c.raw_sim - mi.max_sim) < 1e-9 THEN 0.0 ELSE -c.raw_sim END ASC,
               c.cost ASC,
               c.hotel ASC;`,
    actsByStaySql: `
      WITH p2_stay AS (
        SELECT s.hotel, s.h_lat, s.h_lng
        FROM stay_matrix s
        WHERE s.hotel = ? AND s.cost = ?
        LIMIT 1
      )
      SELECT
        a.shop, a.verb, a.s_lat AS act_lat, a.s_lng AS act_lng,
        ROUND(calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng), 2) AS act_dist_km
      FROM p2_stay s
      JOIN activity_matrix a
        ON calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng) <= ${ACTIVITY_RADIUS_KM}
      ORDER BY calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng) ASC, a.shop ASC;`,
    step2ForStaySql: `
      WITH p2_stay AS (
        SELECT s.hotel, s.h_lat, s.h_lng
        FROM stay_matrix s
        WHERE s.hotel = ? AND s.cost = ?
        LIMIT 1
      )
      SELECT
        s.hotel AS 基準滞在先, a.shop, a.verb,
        ROUND(calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng), 2) AS dist_km
      FROM p2_stay s
      JOIN activity_matrix a
        ON calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng) <= ${ACTIVITY_RADIUS_KM}
      ORDER BY calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng) ASC, a.shop ASC;`,
    step3ForStaySql: `
      WITH p2_stay AS (
        SELECT s.hotel, s.h_lat, s.h_lng
        FROM stay_matrix s
        WHERE s.hotel = ? AND s.cost = ?
        LIMIT 1
      ),
      p2_act AS (
        SELECT a.shop, a.s_lat, a.s_lng
        FROM p2_stay s
        JOIN activity_matrix a
          ON calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng) <= ${ACTIVITY_RADIUS_KM}
        ORDER BY calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng) ASC, a.shop ASC
        LIMIT 1
      ),
      p2_ref AS (
        SELECT
          COALESCE((SELECT shop FROM p2_act), s.hotel) AS ref_name,
          COALESCE((SELECT s_lat FROM p2_act), s.h_lat) AS ref_lat,
          COALESCE((SELECT s_lng FROM p2_act), s.h_lng) AS ref_lng
        FROM p2_stay s
      )
      SELECT
        r.ref_name AS 基準地点, o.hub AS origin_hub, m.hub AS dest_hub,
        ROUND(calc_distance_km(r.ref_lat, r.ref_lng, m.m_lat, m.m_lng), 2) AS 基準_拠点間距離_km,
        ROUND(calc_distance_km(o.m_lat, o.m_lng, m.m_lat, m.m_lng), 1) AS 出発地_移動先距離_km
      FROM p2_ref r
      CROSS JOIN input_common_origin io
      JOIN move_matrix o ON io.origin_hub = o.hub
      CROSS JOIN move_matrix m
      ORDER BY calc_distance_km(r.ref_lat, r.ref_lng, m.m_lat, m.m_lng) ASC, m.hub ASC;`
  },

  // パターン③：活動（最大類似度の同率1位を全件） → 移動（選択中スポットの最寄り拠点） → 滞在（近い順・上位5件）
  p3: {
    label: "③ 活動 → 移動 → 滞在",
    originSpace: "activity",
    steps: [
      {
        title: "Step 1a: 活動クエリベクトル q_a",
        highlightCount: 0,
        sql: `
          WITH q AS (${ACT_Q_CTE})
          SELECT q.*, ROUND(${ACT_NORM_Q_EXPR}, 3) AS norm_q
          FROM q;`
      }
    ],
    topActsSql: `
      WITH origin_info AS (
        SELECT m.hub AS origin_hub, m.m_lat AS o_lat, m.m_lng AS o_lng
        FROM input_common_origin io JOIN move_matrix m ON io.origin_hub = m.hub
      ),
      q AS (${ACT_Q_CTE}),
      scored AS (
        SELECT
          a.shop, a.verb, a.s_lat, a.s_lng,
          ${ACT_SIM_EXPR} AS raw_sim,
          ROUND(${ACT_SIM_EXPR}, 3) AS sim_score
        FROM activity_matrix a CROSS JOIN q
      ),
      max_info AS (
        SELECT MAX(raw_sim) AS max_sim FROM scored
      ),
      p3_top_acts AS (
        SELECT s.*
        FROM scored s CROSS JOIN max_info mi
        WHERE ABS(s.raw_sim - mi.max_sim) < 1e-9
      ),
      act_hub_ranked AS (
        SELECT
          a.shop, a.verb, a.s_lat AS act_lat, a.s_lng AS act_lng,
          a.raw_sim, a.sim_score,
          oi.origin_hub,
          m.hub AS dest_hub, m.m_lat AS dest_lat, m.m_lng AS dest_lng,
          calc_distance_km(a.s_lat, a.s_lng, m.m_lat, m.m_lng) AS raw_step2_dist_km,
          ROUND(calc_distance_km(a.s_lat, a.s_lng, m.m_lat, m.m_lng), 2) AS step2_dist_km,
          calc_distance_km(oi.o_lat, oi.o_lng, m.m_lat, m.m_lng) AS raw_move_dist_km,
          ROUND(calc_distance_km(oi.o_lat, oi.o_lng, m.m_lat, m.m_lng), 1) AS move_dist_km,
          ROW_NUMBER() OVER (
            PARTITION BY a.shop, a.verb
            ORDER BY calc_distance_km(a.s_lat, a.s_lng, m.m_lat, m.m_lng) ASC, m.hub ASC
          ) AS rn
        FROM p3_top_acts a
        CROSS JOIN origin_info oi
        CROSS JOIN move_matrix m
      )
      SELECT
        shop, verb, act_lat, act_lng, raw_sim, sim_score,
        origin_hub, dest_hub, dest_lat, dest_lng,
        step2_dist_km, move_dist_km
      FROM act_hub_ranked
      WHERE rn = 1
      ORDER BY raw_move_dist_km ASC, raw_step2_dist_km ASC, shop ASC;`,
    staysByHubSql: `
      SELECT
        s.hotel, s.cost, s.h_lat AS stay_lat, s.h_lng AS stay_lng,
        ROUND(calc_distance_km(m.m_lat, m.m_lng, s.h_lat, s.h_lng), 2) AS step3_dist_km
      FROM move_matrix m
      CROSS JOIN stay_matrix s
      WHERE m.hub = ?
      ORDER BY calc_distance_km(m.m_lat, m.m_lng, s.h_lat, s.h_lng) ASC, s.hotel ASC
      LIMIT ${STAY_TOP_K};`,
    step1bSql: `
      WITH q AS (${ACT_Q_CTE}),
      calc AS (
        SELECT
          a.shop, a.verb,
          ${ACT_DOT_EXPR}    AS dot_product,
          ${ACT_NORM_X_EXPR} AS norm_x,
          ${ACT_NORM_Q_EXPR} AS norm_q,
          ${ACT_SIM_EXPR}    AS raw_sim
        FROM activity_matrix a CROSS JOIN q
      ),
      max_info AS (
        SELECT MAX(raw_sim) AS max_sim FROM calc
      )
      SELECT
        c.shop, c.verb,
        c.dot_product AS 内積_分子,
        ROUND(c.norm_x, 3) AS norm_x,
        ROUND(c.norm_q, 3) AS norm_q,
        ROUND(c.norm_x * c.norm_q, 3) AS 分母,
        ROUND(c.raw_sim, 3) AS sim_act
      FROM calc c CROSS JOIN max_info mi
      ORDER BY CASE WHEN ABS(c.raw_sim - mi.max_sim) < 1e-9 THEN 0 ELSE 1 END ASC,
               c.raw_sim DESC, c.shop ASC;`,
    step2ForActSql: `
      WITH p3_act AS (
        SELECT a.shop, a.s_lat, a.s_lng
        FROM activity_matrix a
        WHERE a.shop = ? AND a.verb = ?
        LIMIT 1
      )
      SELECT
        a.shop AS 基準活動場所, o.hub AS origin_hub, m.hub AS dest_hub,
        ROUND(calc_distance_km(a.s_lat, a.s_lng, m.m_lat, m.m_lng), 2) AS 活動_拠点間距離_km,
        ROUND(calc_distance_km(o.m_lat, o.m_lng, m.m_lat, m.m_lng), 1) AS 出発地_移動先距離_km
      FROM p3_act a
      CROSS JOIN input_common_origin io
      JOIN move_matrix o ON io.origin_hub = o.hub
      CROSS JOIN move_matrix m
      ORDER BY calc_distance_km(a.s_lat, a.s_lng, m.m_lat, m.m_lng) ASC, m.hub ASC;`,
    step3ForHubSql: `
      SELECT
        m.hub AS 基準移動先, s.hotel, s.cost,
        ROUND(calc_distance_km(m.m_lat, m.m_lng, s.h_lat, s.h_lng), 2) AS dist_km
      FROM move_matrix m
      CROSS JOIN stay_matrix s
      WHERE m.hub = ?
      ORDER BY calc_distance_km(m.m_lat, m.m_lng, s.h_lat, s.h_lng) ASC, s.hotel ASC
      LIMIT ${STAY_TOP_K};`
  },

  // パターン④（日帰り）：移動（最大類似度の同率1位を全件） → 活動（半径2km以内・全件）
  p4: {
    label: "④ 日帰り：移動 → 活動",
    originSpace: "move",
    isDaytrip: true,
    steps: [],
    topMovesSql: `
      WITH q AS (${MOVE_Q_CTE}),
      x AS (${MOVE_X_CTE}),
      scored AS (
        SELECT
          x.origin_hub, x.o_lat, x.o_lng,
          x.dest_hub, x.m_lat AS dest_lat, x.m_lng AS dest_lng,
          ${MOVE_SIM_EXPR} AS raw_sim,
          ROUND(${MOVE_SIM_EXPR}, 3) AS sim_score,
          calc_distance_km(x.o_lat, x.o_lng, x.m_lat, x.m_lng) AS raw_move_dist_km,
          ROUND(calc_distance_km(x.o_lat, x.o_lng, x.m_lat, x.m_lng), 1) AS move_dist_km
        FROM x CROSS JOIN q
      ),
      max_info AS (
        SELECT MAX(raw_sim) AS max_sim FROM scored
      ),
      p4_top_moves AS (
        SELECT s.*
        FROM scored s CROSS JOIN max_info mi
        WHERE ABS(s.raw_sim - mi.max_sim) < 1e-9
      )
      SELECT
        m.origin_hub, m.dest_hub, m.dest_lat, m.dest_lng,
        m.raw_sim, m.sim_score, m.move_dist_km,
        COUNT(a.shop) AS act_count
      FROM p4_top_moves m
      LEFT JOIN activity_matrix a
        ON calc_distance_km(m.dest_lat, m.dest_lng, a.s_lat, a.s_lng) <= ${ACTIVITY_RADIUS_KM}
      GROUP BY m.origin_hub, m.dest_hub, m.dest_lat, m.dest_lng,
               m.raw_sim, m.sim_score, m.raw_move_dist_km, m.move_dist_km
      ORDER BY m.raw_move_dist_km ASC, m.dest_hub ASC;`,
    actsByHubSql: `
      SELECT
        a.shop, a.verb, a.s_lat AS act_lat, a.s_lng AS act_lng,
        ROUND(calc_distance_km(m.m_lat, m.m_lng, a.s_lat, a.s_lng), 2) AS act_dist_km
      FROM move_matrix m
      JOIN activity_matrix a
        ON calc_distance_km(m.m_lat, m.m_lng, a.s_lat, a.s_lng) <= ${ACTIVITY_RADIUS_KM}
      WHERE m.hub = ?
      ORDER BY calc_distance_km(m.m_lat, m.m_lng, a.s_lat, a.s_lng) ASC, a.shop ASC;`,
    step2ForHubSql: `
      SELECT
        m.hub AS 基準移動先, a.shop, a.verb,
        ROUND(calc_distance_km(m.m_lat, m.m_lng, a.s_lat, a.s_lng), 2) AS dist_km
      FROM move_matrix m
      JOIN activity_matrix a
        ON calc_distance_km(m.m_lat, m.m_lng, a.s_lat, a.s_lng) <= ${ACTIVITY_RADIUS_KM}
      WHERE m.hub = ?
      ORDER BY calc_distance_km(m.m_lat, m.m_lng, a.s_lat, a.s_lng) ASC, a.shop ASC;`
  }
};

// ============================================================
// 推薦クエリ実行 ＆ 画面描画
// ============================================================
function runRecommendation() {
  if (!db) return;

  const patternKey = document.querySelector('input[name="pattern"]:checked').value;
  const inputs = syncInputsToDB();
  const validationEl = document.getElementById("validation-msg");
  validationEl.classList.add("hidden");

  if ((patternKey === "p1" || patternKey === "p4") && inputs.moveWords.length === 0) {
    showValidationError("移動空間の印象語を1つ以上選択してください。");
    return;
  }
  if (patternKey === "p2" && inputs.stayWords.length === 0) {
    showValidationError("滞在空間の印象語を1つ以上選択してください。");
    return;
  }
  if (patternKey === "p3" && inputs.activityWords.length === 0) {
    showValidationError("活動空間の印象語を1つ以上選択してください。");
    return;
  }

  try {
    if (patternKey === "p1") {
      const topMoves = queryRows(PATTERN_PIPELINES.p1.topMovesSql);
      p1State = { items: topMoves, selectedIndex: 0 };
      renderP1Selection(0);
      return;
    }
    if (patternKey === "p2") {
      const topStays = queryRows(PATTERN_PIPELINES.p2.topStaysSql);
      p2State = { items: topStays, selectedIndex: 0 };
      renderP2Selection(0);
      return;
    }
    if (patternKey === "p3") {
      const topActs = queryRows(PATTERN_PIPELINES.p3.topActsSql);
      p3State = { items: topActs, selectedIndex: 0 };
      renderP3Selection(0);
      return;
    }
    if (patternKey === "p4") {
      const topMoves = queryRows(PATTERN_PIPELINES.p4.topMovesSql);
      p4State = { items: topMoves, selectedIndex: 0 };
      renderP4Selection(0);
      return;
    }
  } catch (err) {
    showValidationError(`SQL実行エラー: ${err.message}`);
    console.error(err);
  }
}

function showValidationError(msg) {
  const el = document.getElementById("validation-msg");
  el.textContent = msg;
  el.classList.remove("hidden");
}

// パターン①専用：同率1位の移動先都市を全件表示し、クリックされた都市に応じて滞在5件・活動・地図・トレースを更新
function renderP1Selection(selectedIdx, preserveScroll = false) {
  const pipeline = PATTERN_PIPELINES.p1;
  const items = p1State.items || [];
  const area = document.getElementById("result-area");
  const prevListEl = preserveScroll ? area.querySelector(".space-card.is-origin-space .act-scroll-frame > ul") : null;
  const prevScrollTop = prevListEl ? prevListEl.scrollTop : 0;

  if (items.length === 0) {
    area.innerHTML = `<p class="validation-msg">条件に一致する移動先候補が見つかりませんでした。</p>`;
    document.getElementById("map-wrapper").classList.add("hidden");
    renderTraceTables([
      ...pipeline.steps,
      { title: "Step 1c: 移動空間 正規化内積ランキング（該当なし）", highlightCount: 0, sql: pipeline.step1cSql }
    ]);
    return;
  }

  const safeIdx = (selectedIdx >= 0 && selectedIdx < items.length) ? selectedIdx : 0;
  p1State.selectedIndex = safeIdx;
  const selected = items[safeIdx];
  const stays = queryRows(pipeline.staysByHubSql, [selected.dest_hub]);
  const acts = queryRows(pipeline.actsByHubViaStaysSql, [selected.dest_hub]);

  const mapRows = acts.length > 0
    ? acts.map((a) => ({
        sim_score: selected.sim_score,
        origin_hub: selected.origin_hub,
        dest_hub: selected.dest_hub,
        dest_lat: selected.dest_lat,
        dest_lng: selected.dest_lng,
        move_dist_km: selected.move_dist_km,
        hotel: stays[0] ? stays[0].hotel : null,
        cost: stays[0] ? stays[0].cost : null,
        stay_lat: stays[0] ? stays[0].stay_lat : null,
        stay_lng: stays[0] ? stays[0].stay_lng : null,
        verb: a.verb,
        shop: a.shop,
        act_lat: a.act_lat,
        act_lng: a.act_lng,
        act_dist_km: a.act_dist_km,
        nearest_hotel: a.nearest_hotel
      }))
    : [{
        sim_score: selected.sim_score,
        origin_hub: selected.origin_hub,
        dest_hub: selected.dest_hub,
        dest_lat: selected.dest_lat,
        dest_lng: selected.dest_lng,
        move_dist_km: selected.move_dist_km,
        hotel: stays[0] ? stays[0].hotel : null,
        cost: stays[0] ? stays[0].cost : null,
        stay_lat: stays[0] ? stays[0].stay_lat : null,
        stay_lng: stays[0] ? stays[0].stay_lng : null,
        verb: null,
        shop: null,
        act_lat: null,
        act_lng: null,
        act_dist_km: null,
        nearest_hotel: null
      }];

  const isTied = items.length > 1;
  let moveCard = "";
  if (isTied) {
    const moveListHtml = items.map((item, idx) => {
      const isSel = idx === safeIdx;
      const summaryLine = SHOW_SUMMARY_IN_ORIGIN_LIST
        ? `<div class="p3-hub-line">滞在上位${STAY_TOP_K}件から${ACTIVITY_RADIUS_KM}km以内の活動：${item.act_count}件</div>`
        : "";
      const pillHtml = isSel ? `<span class="p3-selected-pill">表示中</span>` : "";
      return `
        <li>
          <button type="button" class="p3-act-item${isSel ? " is-selected" : ""}" data-p1-idx="${idx}" aria-pressed="${isSel ? "true" : "false"}">
            <div class="p3-act-title">
              <strong>${idx + 1}. ${escapeHtml(item.origin_hub)} → ${escapeHtml(item.dest_hub)}</strong>${pillHtml}
            </div>
            <div class="space-meta" style="margin-top: 2px;">類似度：${item.sim_score} ／ 移動距離：${item.move_dist_km} km</div>
            ${summaryLine}
          </button>
        </li>`;
    }).join("");

    moveCard = `
      <div class="space-card is-origin-space is-act-fill">
        <div class="space-tag">移動空間（起点・正規化内積・同率1位：${items.length}件）</div>
        <p class="p3-guide">各都市をクリックすると滞在候補・活動スポット・地図・Step 2〜3が切り替わります（初期表示は出発地から近い順）。</p>
        <div class="act-scroll-frame">
          <ul class="p3-act-list">
            ${moveListHtml}
          </ul>
        </div>
      </div>`;
  } else {
    moveCard = `
      <div class="space-card is-origin-space">
        <div class="space-tag">移動空間（起点・正規化内積）</div>
        <div class="space-main">${escapeHtml(selected.origin_hub)} → ${escapeHtml(selected.dest_hub)}</div>
        <p class="space-meta">拠点間移動距離：${selected.move_dist_km} km</p>
      </div>`;
  }

  const stayCard = stays.length === 0
    ? `
      <div class="space-card">
        <div class="space-tag">滞在空間（大円距離遷移：0件）</div>
        <div class="space-main">該当宿泊施設なし</div>
        <p class="space-meta">登録宿泊施設がありません。</p>
      </div>`
    : `
      <div class="space-card">
        <div class="space-tag">滞在空間（大円距離遷移・上位${stays.length}件）</div>
        <ul style="list-style: none; margin: 8px 0 0 0; padding: 0;">
          ${stays.map((st, idx) => `
            <li style="margin-bottom: 8px; line-height: 1.45;">
              <strong>${idx + 1}. ${escapeHtml(st.hotel)}</strong>
              <div class="space-meta" style="margin-top: 2px;">料金：${Number(st.cost).toLocaleString()} 円 ／ 駅から ${st.stay_dist_km} km</div>
            </li>`).join("")}
        </ul>
      </div>`;

  let actCard = "";
  if (acts.length === 0) {
    actCard = `
      <div class="space-card">
        <div class="space-tag">活動空間（大円距離遷移・半径${ACTIVITY_RADIUS_KM}km以内：0件）</div>
        <div class="space-main">該当スポットなし</div>
        <p class="space-meta">基準地点から ${ACTIVITY_RADIUS_KM} km 以内に登録スポットがありません。</p>
      </div>`;
  } else {
    const spotListHtml = acts.map((item, idx) => `
      <li style="margin-bottom: 6px; line-height: 1.5;">
        <strong>${idx + 1}. ${escapeHtml(item.shop)}</strong>（${escapeHtml(item.verb)}）
        <span class="space-meta" style="display:inline; margin-left:6px;">— ${item.act_dist_km} km${item.nearest_hotel ? `（最寄り：${escapeHtml(item.nearest_hotel)}）` : ""}</span>
      </li>`).join("");

    actCard = `
      <div class="space-card is-act-fill">
        <div class="space-tag">活動空間（大円距離遷移・半径${ACTIVITY_RADIUS_KM}km以内：${acts.length}件）</div>
        <div class="act-scroll-frame">
          <ul>
            ${spotListHtml}
          </ul>
        </div>
      </div>`;
  }

  const simBadge = isTied
    ? `<span class="badge">最大類似度：${selected.sim_score}（同率1位：${items.length}件）</span>`
    : `<span class="badge">起点類似度：${selected.sim_score}</span>`;

  area.innerHTML = `
    <div class="plan-header">
      <div><strong>選択パターン：</strong>${escapeHtml(pipeline.label)}</div>
      <div>
        ${simBadge}
        <span class="badge">半径${ACTIVITY_RADIUS_KM}km以内：${acts.length}件</span>
      </div>
    </div>
    <div class="plan-flow plan-flow--no-arrows">${moveCard + stayCard + actCard}</div>`;

  if (preserveScroll && prevScrollTop > 0) {
    const newListEl = area.querySelector(".space-card.is-origin-space .act-scroll-frame > ul");
    if (newListEl) newListEl.scrollTop = prevScrollTop;
  }

  area.querySelectorAll(".p3-act-item[data-p1-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.getAttribute("data-p1-idx"));
      if (idx !== p1State.selectedIndex) {
        renderP1Selection(idx, true);
      }
    });
  });

  renderMap("p1", pipeline, mapRows, stays, []);

  const traceSteps = [
    ...pipeline.steps,
    {
      title: isTied
        ? `Step 1c: 移動空間 正規化内積ランキング（最大類似度の同率1位：${items.length}件を強調）`
        : "Step 1c: 移動空間 正規化内積ランキング（1位＝移動先）",
      highlightCount: items.length,
      sql: pipeline.step1cSql
    },
    {
      title: `Step 2: 移動先（${selected.dest_hub}）の座標 → 滞在空間 大円距離ランキング（近い順・上位${STAY_TOP_K}件）`,
      highlightCount: STAY_TOP_K,
      sql: pipeline.step2ForHubSql,
      params: [selected.dest_hub]
    },
    {
      title: `Step 3: 滞在先上位${STAY_TOP_K}件（${selected.dest_hub}周辺）の座標 → 活動空間 大円距離抽出（半径${ACTIVITY_RADIUS_KM}km以内・重複除去）`,
      highlightCount: 999,
      sql: pipeline.step3ForHubSql,
      params: [selected.dest_hub]
    }
  ];
  renderTraceTables(traceSteps);
}

// パターン②専用：料金フィルタ通過＆同率1位の宿を安い順で全件表示し、クリックに応じて活動・移動先・地図・トレースを更新
function renderP2Selection(selectedIdx, preserveScroll = false) {
  const pipeline = PATTERN_PIPELINES.p2;
  const items = p2State.items || [];
  const area = document.getElementById("result-area");
  const prevListEl = preserveScroll ? area.querySelector(".space-card.is-origin-space .act-scroll-frame > ul") : null;
  const prevScrollTop = prevListEl ? prevListEl.scrollTop : 0;

  if (items.length === 0) {
    area.innerHTML = `<p class="validation-msg">条件に一致する候補が見つかりませんでした（滞在空間の料金フィルタ条件を緩めて再実行してください）。</p>`;
    document.getElementById("map-wrapper").classList.add("hidden");
    renderTraceTables([
      ...pipeline.steps,
      { title: "Step 1c: 滞在空間 正規化内積ランキング（該当なし）", highlightCount: 0, sql: pipeline.step1cSql }
    ]);
    return;
  }

  const safeIdx = (selectedIdx >= 0 && selectedIdx < items.length) ? selectedIdx : 0;
  p2State.selectedIndex = safeIdx;
  const selected = items[safeIdx];
  const acts = queryRows(pipeline.actsByStaySql, [selected.hotel, selected.cost]);

  const mapRows = acts.length > 0
    ? acts.map((a) => ({
        sim_score: selected.sim_score,
        origin_hub: selected.origin_hub,
        dest_hub: selected.dest_hub,
        dest_lat: selected.dest_lat,
        dest_lng: selected.dest_lng,
        move_dist_km: selected.move_dist_km,
        hotel: selected.hotel,
        cost: selected.cost,
        stay_lat: selected.stay_lat,
        stay_lng: selected.stay_lng,
        step3_dist_km: selected.step3_dist_km,
        verb: a.verb,
        shop: a.shop,
        act_lat: a.act_lat,
        act_lng: a.act_lng,
        act_dist_km: a.act_dist_km
      }))
    : [{
        sim_score: selected.sim_score,
        origin_hub: selected.origin_hub,
        dest_hub: selected.dest_hub,
        dest_lat: selected.dest_lat,
        dest_lng: selected.dest_lng,
        move_dist_km: selected.move_dist_km,
        hotel: selected.hotel,
        cost: selected.cost,
        stay_lat: selected.stay_lat,
        stay_lng: selected.stay_lng,
        step3_dist_km: selected.step3_dist_km,
        verb: null,
        shop: null,
        act_lat: null,
        act_lng: null,
        act_dist_km: null
      }];

  const isTied = items.length > 1;
  let stayCard = "";
  if (isTied) {
    const stayListHtml = items.map((item, idx) => {
      const isSel = idx === safeIdx;
      const directNote = item.act_count === 0 ? "（宿から直接遷移）" : "";
      const summaryLine = SHOW_SUMMARY_IN_ORIGIN_LIST
        ? `<div class="p3-hub-line">周辺活動：${item.act_count}件 ／ → ${escapeHtml(item.dest_hub)}${directNote}（移動 ${item.move_dist_km} km）</div>`
        : "";
      const pillHtml = isSel ? `<span class="p3-selected-pill">表示中</span>` : "";
      return `
        <li>
          <button type="button" class="p3-act-item${isSel ? " is-selected" : ""}" data-p2-idx="${idx}" aria-pressed="${isSel ? "true" : "false"}">
            <div class="p3-act-title">
              <strong>${idx + 1}. ${escapeHtml(item.hotel)}</strong>${pillHtml}
            </div>
            <div class="space-meta" style="margin-top: 2px;">料金：${Number(item.cost).toLocaleString()} 円 ／ 類似度：${item.sim_score}</div>
            ${summaryLine}
          </button>
        </li>`;
    }).join("");

    stayCard = `
      <div class="space-card is-origin-space is-act-fill is-fixed-height">
        <div class="space-tag">滞在空間（起点・フィルタ＋正規化内積・同率1位：${items.length}件）</div>
        <p class="p3-guide">各宿泊施設をクリックすると周辺活動・移動先・地図・Step 2〜3が切り替わります（初期表示は料金が安い順）。</p>
        <div class="act-scroll-frame">
          <ul class="p3-act-list">
            ${stayListHtml}
          </ul>
        </div>
      </div>`;
  } else {
    stayCard = `
      <div class="space-card is-origin-space">
        <div class="space-tag">滞在空間（起点・フィルタ＋正規化内積）</div>
        <div class="space-main">${escapeHtml(selected.hotel)}</div>
        <p class="space-meta">料金：${Number(selected.cost).toLocaleString()} 円</p>
      </div>`;
  }

  let actCard = "";
  if (acts.length === 0) {
    actCard = `
      <div class="space-card">
        <div class="space-tag">活動空間（大円距離遷移・半径${ACTIVITY_RADIUS_KM}km以内：0件）</div>
        <div class="space-main">該当スポットなし</div>
        <p class="space-meta">基準地点から ${ACTIVITY_RADIUS_KM} km 以内に登録スポットがありません。</p>
      </div>`;
  } else {
    const spotListHtml = acts.map((item, idx) => `
      <li style="margin-bottom: 6px; line-height: 1.5;">
        <strong>${idx + 1}. ${escapeHtml(item.shop)}</strong>（${escapeHtml(item.verb)}）
        <span class="space-meta" style="display:inline; margin-left:6px;">— ${item.act_dist_km} km</span>
      </li>`).join("");

    if (isTied) {
      actCard = `
        <div class="space-card is-act-fill">
          <div class="space-tag">活動空間（大円距離遷移・半径${ACTIVITY_RADIUS_KM}km以内：${acts.length}件）</div>
          <div class="act-scroll-frame">
            <ul>
              ${spotListHtml}
            </ul>
          </div>
        </div>`;
    } else {
      actCard = `
        <div class="space-card">
          <div class="space-tag">活動空間（大円距離遷移・半径${ACTIVITY_RADIUS_KM}km以内：${acts.length}件）</div>
          <ul style="list-style: none; margin: 8px 0 0 0; padding: 0 6px 0 0; max-height: 260px; overflow-y: auto;">
            ${spotListHtml}
          </ul>
        </div>`;
    }
  }

  const refNote = selected.ref_is_stay === 1
    ? `<p class="space-meta" style="margin-top: 2px;">滞在先（${escapeHtml(selected.hotel)}）から直接遷移：${selected.step3_dist_km} km</p>`
    : `<p class="space-meta" style="margin-top: 2px;">活動場所（${escapeHtml(selected.ref_name)}）から：${selected.step3_dist_km} km</p>`;
  const sameHubNote = (selected.origin_hub === selected.dest_hub)
    ? `<p class="space-meta" style="margin-top: 4px;">※出発地が最寄り拠点（近場プラン）</p>`
    : "";

  const moveCard = `
    <div class="space-card">
      <div class="space-tag">移動空間（大円距離遷移${isTied ? "・表示中の宿に対応" : ""}）</div>
      <div class="space-main">${escapeHtml(selected.origin_hub)} → ${escapeHtml(selected.dest_hub)}</div>
      <p class="space-meta">拠点間移動距離：${selected.move_dist_km} km</p>
      ${refNote}
      ${sameHubNote}
    </div>`;

  const simBadge = isTied
    ? `<span class="badge">最大類似度：${selected.sim_score}（同率1位：${items.length}件）</span>`
    : `<span class="badge">起点類似度：${selected.sim_score}</span>`;

  area.innerHTML = `
    <div class="plan-header">
      <div><strong>選択パターン：</strong>${escapeHtml(pipeline.label)}</div>
      <div>
        ${simBadge}
        <span class="badge">最終遷移距離：${selected.step3_dist_km != null ? `${selected.step3_dist_km} km` : "-"}</span>
      </div>
    </div>
    <div class="plan-flow plan-flow--no-arrows">${stayCard + actCard + moveCard}</div>`;

  if (preserveScroll && prevScrollTop > 0) {
    const newListEl = area.querySelector(".space-card.is-origin-space .act-scroll-frame > ul");
    if (newListEl) newListEl.scrollTop = prevScrollTop;
  }

  area.querySelectorAll(".p3-act-item[data-p2-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.getAttribute("data-p2-idx"));
      if (idx !== p2State.selectedIndex) {
        renderP2Selection(idx, true);
      }
    });
  });

  renderMap("p2", pipeline, mapRows, [], []);

  const traceSteps = [
    ...pipeline.steps,
    {
      title: isTied
        ? `Step 1c: 滞在空間 正規化内積ランキング（最大類似度の同率1位：${items.length}件を強調）`
        : "Step 1c: 滞在空間 正規化内積ランキング（1位＝滞在先）",
      highlightCount: items.length,
      sql: pipeline.step1cSql
    },
    {
      title: `Step 2: 表示中の滞在先（${selected.hotel}）の座標 → 活動空間 大円距離抽出（半径${ACTIVITY_RADIUS_KM}km以内・全件）`,
      highlightCount: 999,
      sql: pipeline.step2ForStaySql,
      params: [selected.hotel, selected.cost]
    },
    {
      title: selected.ref_is_stay === 1
        ? `Step 3: 滞在先（${selected.hotel}）の座標 → 移動空間（拠点）大円距離ランキング（1位＝移動先）`
        : `Step 3: 活動場所1位（${selected.ref_name}）の座標 → 移動空間（拠点）大円距離ランキング（1位＝移動先）`,
      highlightCount: 1,
      sql: pipeline.step3ForStaySql,
      params: [selected.hotel, selected.cost]
    }
  ];
  renderTraceTables(traceSteps);
}

// パターン④専用（日帰り）：同率1位の移動先都市を全件表示し、クリックに応じて活動・地図・Step 2を更新
function renderP4Selection(selectedIdx, preserveScroll = false) {
  const pipeline = PATTERN_PIPELINES.p4;
  const p1Pipeline = PATTERN_PIPELINES.p1;
  const items = p4State.items || [];
  const area = document.getElementById("result-area");
  const prevListEl = preserveScroll ? area.querySelector(".space-card.is-origin-space .act-scroll-frame > ul") : null;
  const prevScrollTop = prevListEl ? prevListEl.scrollTop : 0;

  if (items.length === 0) {
    area.innerHTML = `<p class="validation-msg">条件に一致する移動先候補が見つかりませんでした。</p>`;
    document.getElementById("map-wrapper").classList.add("hidden");
    renderTraceTables([
      ...p1Pipeline.steps,
      { title: "Step 1c: 移動空間 正規化内積ランキング（該当なし）", highlightCount: 0, sql: p1Pipeline.step1cSql }
    ]);
    return;
  }

  const safeIdx = (selectedIdx >= 0 && selectedIdx < items.length) ? selectedIdx : 0;
  p4State.selectedIndex = safeIdx;
  const selected = items[safeIdx];
  const acts = queryRows(pipeline.actsByHubSql, [selected.dest_hub]);

  const mapRows = acts.length > 0
    ? acts.map((a) => ({
        sim_score: selected.sim_score,
        origin_hub: selected.origin_hub,
        dest_hub: selected.dest_hub,
        dest_lat: selected.dest_lat,
        dest_lng: selected.dest_lng,
        move_dist_km: selected.move_dist_km,
        hotel: null,
        cost: null,
        stay_lat: null,
        stay_lng: null,
        verb: a.verb,
        shop: a.shop,
        act_lat: a.act_lat,
        act_lng: a.act_lng,
        act_dist_km: a.act_dist_km
      }))
    : [{
        sim_score: selected.sim_score,
        origin_hub: selected.origin_hub,
        dest_hub: selected.dest_hub,
        dest_lat: selected.dest_lat,
        dest_lng: selected.dest_lng,
        move_dist_km: selected.move_dist_km,
        hotel: null,
        cost: null,
        stay_lat: null,
        stay_lng: null,
        verb: null,
        shop: null,
        act_lat: null,
        act_lng: null,
        act_dist_km: null
      }];

  const isTied = items.length > 1;
  let moveCard = "";
  if (isTied) {
    const moveListHtml = items.map((item, idx) => {
      const isSel = idx === safeIdx;
      const summaryLine = SHOW_SUMMARY_IN_ORIGIN_LIST
        ? `<div class="p3-hub-line">拠点から${ACTIVITY_RADIUS_KM}km以内の活動：${item.act_count}件</div>`
        : "";
      const pillHtml = isSel ? `<span class="p3-selected-pill">表示中</span>` : "";
      return `
        <li>
          <button type="button" class="p3-act-item${isSel ? " is-selected" : ""}" data-p4-idx="${idx}" aria-pressed="${isSel ? "true" : "false"}">
            <div class="p3-act-title">
              <strong>${idx + 1}. ${escapeHtml(item.origin_hub)} → ${escapeHtml(item.dest_hub)}</strong>${pillHtml}
            </div>
            <div class="space-meta" style="margin-top: 2px;">類似度：${item.sim_score} ／ 移動距離：${item.move_dist_km} km</div>
            ${summaryLine}
          </button>
        </li>`;
    }).join("");

    moveCard = `
      <div class="space-card is-origin-space is-act-fill is-fixed-height">
        <div class="space-tag">移動空間（起点・正規化内積・同率1位：${items.length}件）</div>
        <p class="p3-guide">各都市をクリックすると活動スポット・地図・Step 2が切り替わります（初期表示は出発地から近い順）。</p>
        <div class="act-scroll-frame">
          <ul class="p3-act-list">
            ${moveListHtml}
          </ul>
        </div>
      </div>`;
  } else {
    moveCard = `
      <div class="space-card is-origin-space">
        <div class="space-tag">移動空間（起点・正規化内積）</div>
        <div class="space-main">${escapeHtml(selected.origin_hub)} → ${escapeHtml(selected.dest_hub)}</div>
        <p class="space-meta">拠点間移動距離：${selected.move_dist_km} km</p>
      </div>`;
  }

  const stayCard = `
    <div class="space-card is-skipped">
      <div class="space-tag">滞在空間（スキップ）</div>
      <div class="space-main">日帰り（宿泊なし）</div>
      <p class="space-meta">移動先座標から活動空間へ直接遷移</p>
    </div>`;

  let actCard = "";
  if (acts.length === 0) {
    actCard = `
      <div class="space-card">
        <div class="space-tag">活動空間（大円距離遷移・半径${ACTIVITY_RADIUS_KM}km以内：0件）</div>
        <div class="space-main">該当スポットなし</div>
        <p class="space-meta">基準地点から ${ACTIVITY_RADIUS_KM} km 以内に登録スポットがありません。</p>
      </div>`;
  } else {
    const spotListHtml = acts.map((item, idx) => `
      <li style="margin-bottom: 6px; line-height: 1.5;">
        <strong>${idx + 1}. ${escapeHtml(item.shop)}</strong>（${escapeHtml(item.verb)}）
        <span class="space-meta" style="display:inline; margin-left:6px;">— ${item.act_dist_km} km</span>
      </li>`).join("");

    if (isTied) {
      actCard = `
        <div class="space-card is-act-fill">
          <div class="space-tag">活動空間（大円距離遷移・半径${ACTIVITY_RADIUS_KM}km以内：${acts.length}件）</div>
          <div class="act-scroll-frame">
            <ul>
              ${spotListHtml}
            </ul>
          </div>
        </div>`;
    } else {
      actCard = `
        <div class="space-card">
          <div class="space-tag">活動空間（大円距離遷移・半径${ACTIVITY_RADIUS_KM}km以内：${acts.length}件）</div>
          <ul style="list-style: none; margin: 8px 0 0 0; padding: 0 6px 0 0; max-height: 260px; overflow-y: auto;">
            ${spotListHtml}
          </ul>
        </div>`;
    }
  }

  const simBadge = isTied
    ? `<span class="badge">最大類似度：${selected.sim_score}（同率1位：${items.length}件）</span>`
    : `<span class="badge">起点類似度：${selected.sim_score}</span>`;

  area.innerHTML = `
    <div class="plan-header">
      <div><strong>選択パターン：</strong>${escapeHtml(pipeline.label)}</div>
      <div>
        ${simBadge}
        <span class="badge">半径${ACTIVITY_RADIUS_KM}km以内：${acts.length}件</span>
      </div>
    </div>
    <div class="plan-flow plan-flow--no-arrows">${moveCard + stayCard + actCard}</div>`;

  if (preserveScroll && prevScrollTop > 0) {
    const newListEl = area.querySelector(".space-card.is-origin-space .act-scroll-frame > ul");
    if (newListEl) newListEl.scrollTop = prevScrollTop;
  }

  area.querySelectorAll(".p3-act-item[data-p4-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.getAttribute("data-p4-idx"));
      if (idx !== p4State.selectedIndex) {
        renderP4Selection(idx, true);
      }
    });
  });

  renderMap("p4", pipeline, mapRows, [], []);

  const traceSteps = [
    ...p1Pipeline.steps,
    {
      title: isTied
        ? `Step 1c: 移動空間 正規化内積ランキング（最大類似度の同率1位：${items.length}件を強調）`
        : "Step 1c: 移動空間 正規化内積ランキング（1位＝移動先）",
      highlightCount: items.length,
      sql: p1Pipeline.step1cSql
    },
    {
      title: `Step 2（日帰り）: 移動先（${selected.dest_hub}）の座標 → 活動空間 大円距離抽出（半径${ACTIVITY_RADIUS_KM}km以内・全件）`,
      highlightCount: 999,
      sql: pipeline.step2ForHubSql,
      params: [selected.dest_hub]
    }
  ];
  renderTraceTables(traceSteps);
}

// パターン③専用：同率1位全件を一覧表示し、クリックされた活動スポットに応じて移動・滞在・地図・トレースを更新
function renderP3Selection(selectedIdx, preserveScroll = false) {
  const pipeline = PATTERN_PIPELINES.p3;
  const items = p3State.items || [];
  const area = document.getElementById("result-area");
  const prevListEl = preserveScroll ? area.querySelector(".act-scroll-frame > ul") : null;
  const prevScrollTop = prevListEl ? prevListEl.scrollTop : 0;

  if (items.length === 0) {
    area.innerHTML = `<p class="validation-msg">条件に一致する活動スポットが見つかりませんでした。</p>`;
    document.getElementById("map-wrapper").classList.add("hidden");
    renderTraceTables([
      ...pipeline.steps,
      { title: "Step 1b: 活動空間 正規化内積ランキング（該当なし）", highlightCount: 0, sql: pipeline.step1bSql }
    ]);
    return;
  }

  const safeIdx = (selectedIdx >= 0 && selectedIdx < items.length) ? selectedIdx : 0;
  p3State.selectedIndex = safeIdx;
  const selected = items[safeIdx];
  const stays = queryRows(pipeline.staysByHubSql, [selected.dest_hub]);

  // renderMap() と互換の行配列を構築
  const mapRows = stays.length > 0
    ? stays.map((st) => ({
        sim_score: selected.sim_score,
        origin_hub: selected.origin_hub,
        dest_hub: selected.dest_hub,
        dest_lat: selected.dest_lat,
        dest_lng: selected.dest_lng,
        move_dist_km: selected.move_dist_km,
        hotel: st.hotel,
        cost: st.cost,
        stay_lat: st.stay_lat,
        stay_lng: st.stay_lng,
        step2_dist_km: selected.step2_dist_km,
        step3_dist_km: st.step3_dist_km,
        verb: selected.verb,
        shop: selected.shop,
        act_lat: selected.act_lat,
        act_lng: selected.act_lng,
        act_dist_km: null
      }))
    : [{
        sim_score: selected.sim_score,
        origin_hub: selected.origin_hub,
        dest_hub: selected.dest_hub,
        dest_lat: selected.dest_lat,
        dest_lng: selected.dest_lng,
        move_dist_km: selected.move_dist_km,
        hotel: null,
        cost: null,
        stay_lat: null,
        stay_lng: null,
        step2_dist_km: selected.step2_dist_km,
        step3_dist_km: null,
        verb: selected.verb,
        shop: selected.shop,
        act_lat: selected.act_lat,
        act_lng: selected.act_lng,
        act_dist_km: null
      }];

  const isTied = items.length > 1;
  const actTag = isTied
    ? `活動空間（起点・正規化内積・同率1位：${items.length}件）`
    : `活動空間（起点・正規化内積・1位：1件）`;

  const actGuide = isTied
    ? `<p class="p3-guide">各項目をクリックすると移動先・宿泊候補・地図・Step 2〜3が切り替わります（初期表示は出発地から近い順）。</p>`
    : "";

  const actListHtml = items.map((item, idx) => {
    const isSel = idx === safeIdx;
    const hubLine = P3_SHOW_HUB_IN_ACT_LIST
      ? `<div class="p3-hub-line">→ ${escapeHtml(item.dest_hub)}（拠点まで ${item.step2_dist_km} km ／ 移動 ${item.move_dist_km} km）</div>`
      : "";
    const pillHtml = (isTied && isSel)
      ? `<span class="p3-selected-pill">表示中</span>`
      : "";
    return `
      <li>
        <button type="button" class="p3-act-item${isSel ? " is-selected" : ""}" data-p3-idx="${idx}" aria-pressed="${isSel ? "true" : "false"}">
          <div class="p3-act-title">
            <strong>${idx + 1}. ${escapeHtml(item.shop)}</strong>${pillHtml}
          </div>
          <div class="space-meta" style="margin-top: 2px;">${escapeHtml(item.verb)} ／ 類似度：${item.sim_score}</div>
          ${hubLine}
        </button>
      </li>`;
  }).join("");

  const actCard = isTied
    ? `
    <div class="space-card is-origin-space is-act-fill">
      <div class="space-tag">${actTag}</div>
      ${actGuide}
      <div class="act-scroll-frame">
        <ul class="p3-act-list">
          ${actListHtml}
        </ul>
      </div>
    </div>`
    : `
    <div class="space-card is-origin-space">
      <div class="space-tag">${actTag}</div>
      ${actGuide}
      <ul class="p3-act-list">
        ${actListHtml}
      </ul>
    </div>`;

  const sameHubNote = (selected.origin_hub === selected.dest_hub)
    ? `<p class="space-meta" style="margin-top: 4px;">※出発地が最寄り拠点（近場プラン）</p>`
    : "";

  const moveCard = `
    <div class="space-card">
      <div class="space-tag">移動空間（大円距離遷移${isTied ? "・表示中の活動に対応" : ""}）</div>
      <div class="space-main">${escapeHtml(selected.origin_hub)} → ${escapeHtml(selected.dest_hub)}</div>
      <p class="space-meta">拠点間移動距離：${selected.move_dist_km} km</p>
      <p class="space-meta" style="margin-top: 2px;">活動場所（${escapeHtml(selected.shop)}）から：${selected.step2_dist_km} km</p>
      ${sameHubNote}
    </div>`;

  const stayCard = stays.length === 0
    ? `
    <div class="space-card">
      <div class="space-tag">滞在空間（大円距離遷移：0件）</div>
      <div class="space-main">該当宿泊施設なし</div>
      <p class="space-meta">登録宿泊施設がありません。</p>
    </div>`
    : `
    <div class="space-card">
      <div class="space-tag">滞在空間（大円距離遷移・${escapeHtml(selected.dest_hub)}から近い順・上位${stays.length}件）</div>
      <ul style="list-style: none; margin: 8px 0 0 0; padding: 0;">
        ${stays.map((st, idx) => `
          <li style="margin-bottom: 8px; line-height: 1.45;">
            <strong>${idx + 1}. ${escapeHtml(st.hotel)}</strong>
            <div class="space-meta" style="margin-top: 2px;">料金：${Number(st.cost).toLocaleString()} 円 ／ 駅から ${st.step3_dist_km} km</div>
          </li>`).join("")}
      </ul>
    </div>`;

  const simBadge = isTied
    ? `<span class="badge">最大類似度：${selected.sim_score}（同率1位：${items.length}件）</span>`
    : `<span class="badge">起点類似度：${selected.sim_score}</span>`;

  area.innerHTML = `
    <div class="plan-header">
      <div><strong>選択パターン：</strong>${escapeHtml(pipeline.label)}</div>
      <div>
        ${simBadge}
        <span class="badge">宿泊候補：上位${stays.length}件</span>
      </div>
    </div>
    <div class="plan-flow plan-flow--no-arrows">${actCard + moveCard + stayCard}</div>`;

  if (preserveScroll && prevScrollTop > 0) {
    const newListEl = area.querySelector(".act-scroll-frame > ul");
    if (newListEl) newListEl.scrollTop = prevScrollTop;
  }

  area.querySelectorAll(".p3-act-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.getAttribute("data-p3-idx"));
      if (idx !== p3State.selectedIndex) {
        renderP3Selection(idx, true);
      }
    });
  });

  renderMap("p3", pipeline, mapRows, [], [selected]);

  const traceSteps = [
    ...pipeline.steps,
    {
      title: `Step 1b: 活動空間 正規化内積ランキング（最大類似度の同率1位：${items.length}件を強調）`,
      highlightCount: items.length,
      sql: pipeline.step1bSql
    },
    {
      title: `Step 2: 表示中の活動場所（${selected.shop}）の座標 → 移動空間（拠点）大円距離ランキング（1位＝移動先）`,
      highlightCount: 1,
      sql: pipeline.step2ForActSql,
      params: [selected.shop, selected.verb]
    },
    {
      title: `Step 3: 移動先（${selected.dest_hub}）の座標 → 滞在空間 大円距離ランキング（近い順・上位${STAY_TOP_K}件）`,
      highlightCount: STAY_TOP_K,
      sql: pipeline.step3ForHubSql,
      params: [selected.dest_hub]
    }
  ];
  renderTraceTables(traceSteps);
}

function renderFinalResult(patternKey, pipeline, rows, stayTopRows = [], actTopRows = []) {
  const area = document.getElementById("result-area");
  const row = rows[0] || null;
  if (!row) {
    area.innerHTML = `<p class="validation-msg">条件に一致する候補が見つかりませんでした（滞在空間の料金フィルタ条件を緩めて再実行してください）。</p>`;
    return;
  }

  const moveCard = `
    <div class="space-card ${pipeline.originSpace === "move" ? "is-origin-space" : ""}">
      <div class="space-tag">移動空間 ${pipeline.originSpace === "move" ? "（起点・正規化内積）" : "（大円距離遷移）"}</div>
      <div class="space-main">${escapeHtml(row.origin_hub)} → ${escapeHtml(row.dest_hub)}</div>
      <p class="space-meta">拠点間移動距離：${row.move_dist_km} km</p>
    </div>`;

  const p3Stays = patternKey === "p3" ? rows.filter((r) => r.hotel != null) : [];

  const stayCard = pipeline.isDaytrip
    ? `
    <div class="space-card is-skipped">
      <div class="space-tag">滞在空間（スキップ）</div>
      <div class="space-main">日帰り（宿泊なし）</div>
      <p class="space-meta">移動先座標から活動空間へ直接遷移</p>
    </div>`
    : (patternKey === "p1" && stayTopRows.length > 0)
      ? `
    <div class="space-card">
      <div class="space-tag">滞在空間（大円距離遷移・上位${stayTopRows.length}件）</div>
      <ul style="list-style: none; margin: 8px 0 0 0; padding: 0;">
        ${stayTopRows.map((st, idx) => `
          <li style="margin-bottom: 8px; line-height: 1.45;">
            <strong>${idx + 1}. ${escapeHtml(st.hotel)}</strong>
            <div class="space-meta" style="margin-top: 2px;">料金：${Number(st.cost).toLocaleString()} 円 ／ 駅から ${st.stay_dist_km} km</div>
          </li>`).join("")}
      </ul>
    </div>`
      : (patternKey === "p3")
        ? p3Stays.length === 0
          ? `
    <div class="space-card">
      <div class="space-tag">滞在空間（大円距離遷移：0件）</div>
      <div class="space-main">該当宿泊施設なし</div>
      <p class="space-meta">登録宿泊施設がありません。</p>
    </div>`
          : `
    <div class="space-card">
      <div class="space-tag">滞在空間（大円距離遷移・近い順・上位${p3Stays.length}件）</div>
      <ul style="list-style: none; margin: 8px 0 0 0; padding: 0;">
        ${p3Stays.map((st, idx) => `
          <li style="margin-bottom: 8px; line-height: 1.45;">
            <strong>${idx + 1}. ${escapeHtml(st.hotel)}</strong>
            <div class="space-meta" style="margin-top: 2px;">料金：${Number(st.cost).toLocaleString()} 円 ／ 駅から ${st.step3_dist_km} km</div>
          </li>`).join("")}
      </ul>
    </div>`
        : row.hotel == null
          ? `
    <div class="space-card">
      <div class="space-tag">滞在空間（大円距離遷移・${ACTIVITY_RADIUS_KM}km以内：0件）</div>
      <div class="space-main">該当宿泊施設なし</div>
      <p class="space-meta">基準地点から ${ACTIVITY_RADIUS_KM} km 以内に登録宿泊施設がありません。</p>
    </div>`
          : `
    <div class="space-card ${pipeline.originSpace === "stay" ? "is-origin-space" : ""}">
      <div class="space-tag">滞在空間 ${pipeline.originSpace === "stay" ? "（起点・フィルタ＋正規化内積）" : "（大円距離遷移）"}</div>
      <div class="space-main">${escapeHtml(row.hotel)}</div>
      <p class="space-meta">料金：${Number(row.cost).toLocaleString()} 円</p>
    </div>`;

  let actCard = "";
  const actSpots = rows.filter((r) => r.shop != null);

  if (pipeline.originSpace === "activity") {
    const p3ActList = actTopRows.length > 0 ? actTopRows : [row];
    actCard = `
      <div class="space-card is-origin-space">
        <div class="space-tag">活動空間（起点・正規化内積・上位${p3ActList.length}件）</div>
        <ul style="list-style: none; margin: 8px 0 0 0; padding: 0;">
          ${p3ActList.map((item, idx) => `
            <li style="margin-bottom: 8px; line-height: 1.45;">
              <strong>${idx + 1}. ${escapeHtml(item.shop)}</strong>（${escapeHtml(item.verb)}）
              <div class="space-meta" style="margin-top: 2px;">類似度：${item.sim_score}${idx === 0 ? "（移動先の基準地点）" : ""}</div>
            </li>`).join("")}
        </ul>
      </div>`;
  } else if (actSpots.length === 0) {
    actCard = `
      <div class="space-card">
        <div class="space-tag">活動空間（大円距離遷移・半径${ACTIVITY_RADIUS_KM}km以内：${actSpots.length}件）</div>
        <div class="space-main">該当スポットなし</div>
        <p class="space-meta">基準地点から ${ACTIVITY_RADIUS_KM} km 以内に登録スポットがありません。</p>
      </div>`;
  } else {
    const spotListHtml = actSpots
      .map(
        (item, idx) => `
          <li style="margin-bottom: 6px; line-height: 1.5;">
            <strong>${idx + 1}. ${escapeHtml(item.shop)}</strong>（${escapeHtml(item.verb)}）
            <span class="space-meta" style="display:inline; margin-left:6px;">— ${item.act_dist_km} km${item.nearest_hotel ? `（最寄り：${escapeHtml(item.nearest_hotel)}）` : ""}</span>
          </li>`
      )
      .join("");

    actCard = (patternKey === "p1")
      ? `
      <div class="space-card is-act-fill">
        <div class="space-tag">活動空間（大円距離遷移・半径${ACTIVITY_RADIUS_KM}km以内：${actSpots.length}件）</div>
        <div class="act-scroll-frame">
          <ul>
            ${spotListHtml}
          </ul>
        </div>
      </div>`
      : `
      <div class="space-card">
        <div class="space-tag">活動空間（大円距離遷移・半径${ACTIVITY_RADIUS_KM}km以内：${actSpots.length}件）</div>
        <ul style="list-style: none; margin: 8px 0 0 0; padding: 0 6px 0 0; max-height: 260px; overflow-y: auto;">
          ${spotListHtml}
        </ul>
      </div>`;
  }

  let orderedCards = "";
  if (patternKey === "p1" || patternKey === "p4") orderedCards = moveCard + stayCard + actCard;
  else if (patternKey === "p2") orderedCards = stayCard + actCard + moveCard;
  else if (patternKey === "p3") orderedCards = actCard + moveCard + stayCard;

  const rightBadgeHtml =
    patternKey === "p1" || patternKey === "p4"
      ? `<span class="badge">半径${ACTIVITY_RADIUS_KM}km以内：${actSpots.length}件</span>`
      : patternKey === "p3"
        ? `<span class="badge">宿泊候補：上位${p3Stays.length}件</span>`
        : `<span class="badge">最終遷移距離：${row.step3_dist_km != null ? `${row.step3_dist_km} km` : "-"}</span>`;

  area.innerHTML = `
    <div class="plan-header">
      <div><strong>選択パターン：</strong>${escapeHtml(pipeline.label)}</div>
      <div>
        <span class="badge">起点類似度：${row.sim_score}</span>
        ${rightBadgeHtml}
      </div>
    </div>
    <div class="plan-flow plan-flow--no-arrows">${orderedCards}</div>`;
}

// ============================================================
// Leaflet.js による日本地図表示＆ピン立て
// ============================================================
function createPinIcon(colorHex, labelText) {
  return L.divIcon({
    className: "custom-spatial-pin",
    html: `
      <div style="
        width: 30px;
        height: 30px;
        background: ${colorHex};
        color: #ffffff;
        border: 2.5px solid #ffffff;
        border-radius: 50% 50% 50% 0;
        transform: rotate(-45deg);
        box-shadow: 0 2px 6px rgba(0, 0, 0, 0.35);
        display: flex;
        align-items: center;
        justify-content: center;
      ">
        <span style="
          transform: rotate(45deg);
          font-size: 12px;
          font-weight: 700;
          line-height: 1;
        ">${escapeHtml(labelText)}</span>
      </div>`,
    iconSize: [30, 30],
    iconAnchor: [15, 30],
    popupAnchor: [0, -28]
  });
}

function renderMap(patternKey, pipeline, rows, stayTopRows = [], actTopRows = []) {
  const wrapper = document.getElementById("map-wrapper");
  const row = rows[0] || null;

  if (!row || typeof L === "undefined") {
    wrapper.classList.add("hidden");
    return;
  }

  wrapper.classList.remove("hidden");

  if (!leafletMap) {
    leafletMap = L.map("map").setView([36.2048, 138.2529], 5);
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    }).addTo(leafletMap);
    mapLayerGroup = L.layerGroup().addTo(leafletMap);
  }

  mapLayerGroup.clearLayers();
  const boundsPoints = [];

  if (!pipeline.isDaytrip && patternKey === "p1" && stayTopRows.length > 0) {
    stayTopRows.forEach((st, idx) => {
      if (st.stay_lat == null || st.stay_lng == null) return;
      const stayLatLng = [Number(st.stay_lat), Number(st.stay_lng)];
      boundsPoints.push(stayLatLng);

      const stayMarker = L.marker(stayLatLng, {
        icon: createPinIcon("#2563eb", `宿${idx + 1}`),
        zIndexOffset: 520 - idx
      });
      stayMarker.bindPopup(`
        <strong>【滞在空間 #${idx + 1}】${escapeHtml(st.hotel)}</strong><br/>
        料金：${Number(st.cost).toLocaleString()} 円<br/>
        移動先からの距離：${st.stay_dist_km} km
      `);
      stayMarker.addTo(mapLayerGroup);

      L.circle(stayLatLng, {
        radius: MAX_ACTIVITY_RADIUS_KM * 1000,
        color: "#2563eb",
        weight: 1,
        dashArray: "5, 5",
        fillColor: "#3b82f6",
        fillOpacity: 0.03
      }).addTo(mapLayerGroup);
    });
  } else if (!pipeline.isDaytrip && patternKey === "p3") {
    const p3Stays = rows.filter((r) => r.hotel != null && r.stay_lat != null && r.stay_lng != null);
    p3Stays.forEach((st, idx) => {
      const stayLatLng = [Number(st.stay_lat), Number(st.stay_lng)];
      boundsPoints.push(stayLatLng);

      const stayMarker = L.marker(stayLatLng, {
        icon: createPinIcon("#2563eb", `宿${idx + 1}`),
        zIndexOffset: 520 - idx
      });
      stayMarker.bindPopup(`
        <strong>【滞在空間 #${idx + 1}】${escapeHtml(st.hotel)}</strong><br/>
        料金：${Number(st.cost).toLocaleString()} 円<br/>
        移動先からの距離：${st.step3_dist_km} km
      `);
      stayMarker.addTo(mapLayerGroup);
    });
  } else if (!pipeline.isDaytrip && row.stay_lat != null && row.stay_lng != null) {
    const stayLatLng = [Number(row.stay_lat), Number(row.stay_lng)];
    boundsPoints.push(stayLatLng);

    const stayMarker = L.marker(stayLatLng, {
      icon: createPinIcon("#2563eb", "宿"),
      zIndexOffset: 500
    });
    stayMarker.bindPopup(`
      <strong>【滞在空間】${escapeHtml(row.hotel)}</strong><br/>
      料金：${Number(row.cost).toLocaleString()} 円
    `);
    stayMarker.addTo(mapLayerGroup);

    if (patternKey === "p2") {
      L.circle(stayLatLng, {
        radius: MAX_ACTIVITY_RADIUS_KM * 1000,
        color: "#2563eb",
        weight: 1.5,
        dashArray: "5, 5",
        fillColor: "#3b82f6",
        fillOpacity: 0.06
      }).addTo(mapLayerGroup);
    }
  }

  if (row.dest_lat != null && row.dest_lng != null) {
    const cityLatLng = [Number(row.dest_lat), Number(row.dest_lng)];
    boundsPoints.push(cityLatLng);

    const cityMarker = L.marker(cityLatLng, {
      icon: createPinIcon("#16a34a", "都"),
      zIndexOffset: 300
    });
    cityMarker.bindPopup(`
      <strong>【移動空間】${escapeHtml(row.dest_hub)}</strong><br/>
      出発地（${escapeHtml(row.origin_hub)}）からの移動距離：${row.move_dist_km} km
    `);
    cityMarker.addTo(mapLayerGroup);

    if (patternKey === "p4") {
      L.circle(cityLatLng, {
        radius: MAX_ACTIVITY_RADIUS_KM * 1000,
        color: "#16a34a",
        weight: 1.5,
        dashArray: "5, 5",
        fillColor: "#22c55e",
        fillOpacity: 0.06
      }).addTo(mapLayerGroup);
    }
  }

  const actSpots =
    patternKey === "p3"
      ? (actTopRows.length > 0 ? actTopRows.filter((r) => r.act_lat != null && r.act_lng != null) : (row.shop != null && row.act_lat != null && row.act_lng != null ? [row] : []))
      : rows.filter((r) => r.shop != null && r.act_lat != null && r.act_lng != null);

  actSpots.forEach((spot, idx) => {
    const actLatLng = [Number(spot.act_lat), Number(spot.act_lng)];
    boundsPoints.push(actLatLng);

    const pinLabel = pipeline.originSpace === "activity" ? (actSpots.length === 1 ? "活" : `活${idx + 1}`) : String(idx + 1);
    const distLine =
      spot.act_dist_km != null
        ? `<br/>基準地点からの距離：<strong>${spot.act_dist_km} km</strong>（${idx + 1}位）`
        : (spot.sim_score != null ? `<br/>類似度：<strong>${spot.sim_score}</strong>（${p3State.items.length > 1 ? "同率1位・表示中" : "1位"}）` : "");

    const actMarker = L.marker(actLatLng, {
      icon: createPinIcon("#dc2626", pinLabel),
      zIndexOffset: 600 - idx
    });
    actMarker.bindPopup(`
      <strong>【活動空間】${escapeHtml(spot.shop)}</strong><br/>
      体験内容：${escapeHtml(spot.verb)}${distLine}
    `);
    actMarker.addTo(mapLayerGroup);
  });

  setTimeout(() => {
    leafletMap.invalidateSize();
    if (boundsPoints.length === 1) {
      leafletMap.setView(boundsPoints[0], 13);
    } else if (boundsPoints.length > 1) {
      const bounds = L.latLngBounds(boundsPoints);
      leafletMap.fitBounds(bounds, { padding: [45, 45], maxZoom: 14 });
    }
  }, 50);
}

function execQueryResult(sql, params = []) {
  if (!params || params.length === 0) {
    const res = db.exec(sql);
    return res && res.length > 0 ? res[0] : null;
  }
  const stmt = db.prepare(sql);
  try {
    stmt.bind(params);
    const columns = stmt.getColumnNames();
    const values = [];
    while (stmt.step()) {
      values.push(stmt.get());
    }
    return { columns, values };
  } finally {
    stmt.free();
  }
}

function renderTraceTables(steps) {
  const area = document.getElementById("trace-area");
  area.innerHTML = steps
    .map((step) => {
      const resultSet = execQueryResult(step.sql, step.params || []);
      return `
        <div class="trace-block">
          <h3>${escapeHtml(step.title)}</h3>
          ${buildHtmlTable(resultSet, step.highlightCount)}
        </div>`;
    })
    .join("");
}

function renderBaseTablesPreview() {
  const tables = [
    { title: "移動空間マトリクス M_m (move_matrix)", sql: "SELECT * FROM move_matrix;" },
    { title: "滞在空間マトリクス M_s (stay_matrix)", sql: "SELECT * FROM stay_matrix;" },
    { title: "活動空間マトリクス M_a (activity_matrix)", sql: "SELECT * FROM activity_matrix;" }
  ];
  document.getElementById("db-preview-area").innerHTML = tables
    .map((t) => {
      const res = db.exec(t.sql);
      return `<div class="trace-block"><h3>${escapeHtml(t.title)}</h3>${buildHtmlTable(res[0], 0)}</div>`;
    })
    .join("");
}

// ============================================================
// ユーティリティ関数
// ============================================================
function queryRows(sql, params = []) {
  const resultSet = execQueryResult(sql, params);
  if (!resultSet) return [];
  const { columns, values } = resultSet;
  return values.map((row) => {
    const obj = {};
    columns.forEach((col, i) => (obj[col] = row[i]));
    return obj;
  });
}

function buildHtmlTable(resultSet, highlightCount = 0) {
  if (!resultSet || resultSet.values.length === 0) {
    return `<p class="placeholder">該当データなし（0件）</p>`;
  }
  const head = resultSet.columns.map((c) => `<th>${escapeHtml(c)}</th>`).join("");
  const body = resultSet.values
    .map((row, idx) => {
      const cls = idx < highlightCount ? ' class="row-top"' : "";
      const tds = row
        .map((val) => {
          if (val === "通過") return `<td><span class="pill-ok">通過</span></td>`;
          if (val === "除外") return `<td><span class="pill-ng">除外</span></td>`;
          return `<td>${val == null ? "-" : escapeHtml(String(val))}</td>`;
        })
        .join("");
      return `<tr${cls}>${tds}</tr>`;
    })
    .join("");

  return `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}


// 矢印非表示・カード内スクロール用の最小スタイル補正
(function injectUiTweaks() {
  if (document.getElementById("ui-tweaks-style")) return;
  const style = document.createElement("style");
  style.id = "ui-tweaks-style";
  style.textContent = `
    .plan-flow--no-arrows { gap: 16px; }
    .plan-flow--no-arrows .space-card.is-act-fill {
      display: flex;
      flex-direction: column;
      align-items: stretch;
    }
    .plan-flow--no-arrows .space-card.is-fixed-height {
      height: 380px;
      box-sizing: border-box;
    }
    .plan-flow--no-arrows .space-card.is-fixed-height > .act-scroll-frame {
      min-height: 180px;
    }
    .plan-flow--no-arrows .space-card.is-act-fill > .space-tag {
      align-self: flex-start;
      flex-shrink: 0;
    }
    .plan-flow--no-arrows .space-card.is-act-fill > .act-scroll-frame {
      position: relative;
      flex: 1 1 auto;
      width: 100%;
      min-height: 260px;
      margin-top: 8px;
    }
    .plan-flow--no-arrows .space-card.is-act-fill > .act-scroll-frame > ul {
      position: absolute;
      top: 0;
      right: 0;
      bottom: 0;
      left: 0;
      max-height: none;
      list-style: none;
      margin: 0;
      padding: 0 6px 0 0;
      overflow-y: auto;
    }
    .plan-flow--no-arrows .space-card::before,
    .plan-flow--no-arrows .space-card::after { content: none !important; display: none !important; }
    .plan-flow--no-arrows > .flow-arrow,
    .plan-flow--no-arrows > .arrow { display: none !important; }
    .p3-guide {
      flex-shrink: 0;
      margin: 6px 0 0 0;
      font-size: 0.78rem;
      line-height: 1.45;
      color: #475569;
    }
    .p3-act-list {
      list-style: none;
      margin: 8px 0 0 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .p3-act-list > li {
      flex-shrink: 0;
    }
    .p3-act-item {
      width: 100%;
      box-sizing: border-box;
      text-align: left;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      border-radius: 8px;
      padding: 8px 10px;
      cursor: pointer;
      font-family: inherit;
      font-size: inherit;
      color: inherit;
      line-height: 1.4;
      transition: background 0.15s ease, border-color 0.15s ease;
    }
    .p3-act-item:hover {
      background: #f1f5f9;
      border-color: #94a3b8;
    }
    .p3-act-item.is-selected {
      background: #eff6ff;
      border-color: #2563eb;
      box-shadow: inset 3px 0 0 #2563eb;
    }
    .p3-act-title {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
    }
    .p3-selected-pill {
      display: inline-block;
      font-size: 0.7rem;
      font-weight: 700;
      color: #1d4ed8;
      background: #dbeafe;
      border-radius: 999px;
      padding: 1px 7px;
      line-height: 1.5;
    }
    .p3-hub-line {
      margin-top: 3px;
      font-size: 0.78rem;
      color: #15803d;
      font-weight: 600;
    }
  `;
  document.head.appendChild(style);
})();

document.addEventListener("DOMContentLoaded", initApp);
