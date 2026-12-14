// ============================================================
// 設定エリア（将来データセットや語彙を入れ替える場合はここを変更）
// ============================================================
const DATA_SQL_PATH = "./data.sql";
const SQL_WASM_CDN  = "https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.10.3/";

// システム定数：活動空間への距離遷移における探索上限（km）と最大表示件数
const MAX_ACTIVITY_RADIUS_KM = 10.0;
const MAX_ACTIVITY_TOP_K     = 5;

const DEFAULT_STATE = {
  originCity: "東京",
  pattern: "p1",
  moveWords: ["寒い", "安い", "空いている"],
  stayFilter: { maxWTime: 5, maxCost: 10000 },
  stayWords: ["落ち着く", "機能的"],
  activityWords: ["温かい", "ワクワクする", "おいしい", "非日常"]
};

let db = null;
let leafletMap = null;
let mapLayerGroup = null;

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

    // 初期状態（検証用デフォルト値）で自動実行
    runRecommendation();
  } catch (err) {
    statusEl.textContent = `エラー: ${err.message}（※ローカル直開きではなく GitHub Pages またはローカルサーバ経由で開いてください）`;
    statusEl.classList.add("error");
    console.error(err);
  }
}

// SQLiteへ大円距離・数学関数を登録（MySQL / DB Fiddleと同一クエリを動かすため）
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
  // 出発地プルダウン
  const cities = queryRows("SELECT city FROM move_matrix ORDER BY rowid;");
  const originSelect = document.getElementById("origin-select");
  originSelect.innerHTML = cities
    .map((r) => `<option value="${escapeHtml(r.city)}">${escapeHtml(r.city)}</option>`)
    .join("");

  // 各空間の印象語チェックボックス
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
  document.getElementById("origin-select").value = DEFAULT_STATE.originCity;
  document.querySelector(`input[name="pattern"][value="${DEFAULT_STATE.pattern}"]`).checked = true;
  document.getElementById("max-wtime").value = DEFAULT_STATE.stayFilter.maxWTime;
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
  const originCity = document.getElementById("origin-select").value;
  const moveWords = getCheckedValues("move-word");
  const stayWords = getCheckedValues("stay-word");
  const activityWords = getCheckedValues("activity-word");
  const maxWTime = Number(document.getElementById("max-wtime").value) || 0;
  const maxCost = Number(document.getElementById("max-cost").value) || 0;

  db.run("DELETE FROM input_common_origin;");
  db.run("INSERT INTO input_common_origin VALUES (?);", [originCity]);

  db.run("DELETE FROM input_move_words;");
  moveWords.forEach((w) => db.run("INSERT INTO input_move_words VALUES (?);", [w]));

  db.run("DELETE FROM input_stay_filter;");
  db.run("INSERT INTO input_stay_filter VALUES (?, ?);", [maxWTime, maxCost]);

  db.run("DELETE FROM input_stay_words;");
  stayWords.forEach((w) => db.run("INSERT INTO input_stay_words VALUES (?);", [w]));

  db.run("DELETE FROM input_activity_words;");
  activityWords.forEach((w) => db.run("INSERT INTO input_activity_words VALUES (?);", [w]));

  return { originCity, moveWords, stayWords, activityWords, maxWTime, maxCost };
}

// ============================================================
// 各パターンのSQL定義（①②④は10km以内かつ上位5件、③は1対1対応）
// ============================================================
const PATTERN_PIPELINES = {
  // パターン①：移動 → 滞在 → 活動（10km以内・上位5件）
  p1: {
    label: "① 移動 → 滞在 → 活動",
    originSpace: "move",
    steps: [
      {
        title: "Step 1a: 移動クエリベクトル q_m",
        highlightCount: 0,
        sql: `
          SELECT
            SIGN(SUM(d.v_temp))    AS q_temp,
            SIGN(SUM(d.v_hum))     AS q_hum,
            SIGN(SUM(d.v_weather)) AS q_weather,
            SIGN(SUM(d.v_price))   AS q_price,
            SIGN(SUM(d.v_pop))     AS q_pop,
            ROUND(SQRT(
              POW(SIGN(SUM(d.v_temp)),2) + POW(SIGN(SUM(d.v_hum)),2) + POW(SIGN(SUM(d.v_weather)),2)
              + POW(SIGN(SUM(d.v_price)),2) + POW(SIGN(SUM(d.v_pop)),2)
            ), 3) AS norm_q
          FROM input_move_words w
          JOIN move_impression_dict d ON w.word = d.word;`
      },
      {
        title: "Step 1b: 出発地と他都市の環境差分および符号ベクトル x_m",
        highlightCount: 0,
        sql: `
          SELECT
            o.city AS origin_city,
            dest.city AS dest_city,
            ROUND(dest.temp - o.temp, 1)   AS diff_temp,    SIGN(dest.temp - o.temp)       AS x_temp,
            dest.hum - o.hum               AS diff_hum,     SIGN(dest.hum - o.hum)         AS x_hum,
            dest.weather - o.weather       AS diff_weather, SIGN(dest.weather - o.weather) AS x_weather,
            ROUND(dest.price - o.price, 1) AS diff_price,   SIGN(dest.price - o.price)     AS x_price,
            dest.pop - o.pop               AS diff_pop,     SIGN(dest.pop - o.pop)         AS x_pop
          FROM input_common_origin io
          JOIN move_matrix o    ON io.origin_city = o.city
          JOIN move_matrix dest ON dest.city <> o.city;`
      },
      {
        title: "Step 1c: 移動空間 正規化内積ランキング（1位＝移動先）",
        highlightCount: 1,
        sql: `
          WITH q AS (
            SELECT SIGN(SUM(d.v_temp)) AS q_temp, SIGN(SUM(d.v_hum)) AS q_hum,
                   SIGN(SUM(d.v_weather)) AS q_weather, SIGN(SUM(d.v_price)) AS q_price, SIGN(SUM(d.v_pop)) AS q_pop
            FROM input_move_words w JOIN move_impression_dict d ON w.word = d.word
          ),
          x AS (
            SELECT o.city AS origin_city, dest.city AS dest_city,
                   SIGN(dest.temp - o.temp) AS x_temp, SIGN(dest.hum - o.hum) AS x_hum,
                   SIGN(dest.weather - o.weather) AS x_weather, SIGN(dest.price - o.price) AS x_price,
                   SIGN(dest.pop - o.pop) AS x_pop
            FROM input_common_origin io
            JOIN move_matrix o ON io.origin_city = o.city
            JOIN move_matrix dest ON dest.city <> o.city
          ),
          calc AS (
            SELECT x.origin_city, x.dest_city,
              (x.x_temp*q.q_temp + x.x_hum*q.q_hum + x.x_weather*q.q_weather + x.x_price*q.q_price + x.x_pop*q.q_pop) AS dot_product,
              SQRT(POW(x.x_temp,2) + POW(x.x_hum,2) + POW(x.x_weather,2) + POW(x.x_price,2) + POW(x.x_pop,2)) AS norm_x,
              SQRT(POW(q.q_temp,2) + POW(q.q_hum,2) + POW(q.q_weather,2) + POW(q.q_price,2) + POW(q.q_pop,2)) AS norm_q
            FROM x CROSS JOIN q
          )
          SELECT
            origin_city, dest_city,
            dot_product AS 内積_分子,
            ROUND(norm_x, 3) AS norm_x,
            ROUND(norm_q, 3) AS norm_q,
            ROUND(norm_x * norm_q, 3) AS 分母,
            ROUND(COALESCE(1.0 * dot_product / NULLIF(norm_x * norm_q, 0), 0), 3) AS sim_move
          FROM calc
          ORDER BY sim_move DESC, dest_city ASC;`
      },
      {
        title: "Step 2: 移動先1位の座標 → 滞在空間 大円距離ランキング（1位＝滞在先）",
        highlightCount: 1,
        sql: `
          WITH q AS (
            SELECT SIGN(SUM(d.v_temp)) AS q_temp, SIGN(SUM(d.v_hum)) AS q_hum, SIGN(SUM(d.v_weather)) AS q_weather,
                   SIGN(SUM(d.v_price)) AS q_price, SIGN(SUM(d.v_pop)) AS q_pop
            FROM input_move_words w JOIN move_impression_dict d ON w.word = d.word
          ),
          p1_move AS (
            SELECT dest.city AS dest_city, dest.c_lat, dest.c_lng
            FROM input_common_origin io JOIN move_matrix o ON io.origin_city = o.city
            JOIN move_matrix dest ON dest.city <> o.city CROSS JOIN q
            ORDER BY COALESCE(
              1.0 * (SIGN(dest.temp-o.temp)*q.q_temp + SIGN(dest.hum-o.hum)*q.q_hum + SIGN(dest.weather-o.weather)*q.q_weather
               + SIGN(dest.price-o.price)*q.q_price + SIGN(dest.pop-o.pop)*q.q_pop) /
              NULLIF(SQRT(POW(SIGN(dest.temp-o.temp),2)+POW(SIGN(dest.hum-o.hum),2)+POW(SIGN(dest.weather-o.weather),2)
                         +POW(SIGN(dest.price-o.price),2)+POW(SIGN(dest.pop-o.pop),2))
              * SQRT(POW(q.q_temp,2)+POW(q.q_hum,2)+POW(q.q_weather,2)+POW(q.q_price,2)+POW(q.q_pop,2)), 0), 0
            ) DESC, dest.city ASC
            LIMIT 1
          )
          SELECT
            m.dest_city AS 基準移動先, s.hotel, s.w_time, s.cost,
            ROUND(calc_distance_km(m.c_lat, m.c_lng, s.h_lat, s.h_lng), 2) AS dist_km
          FROM p1_move m CROSS JOIN stay_matrix s
          ORDER BY dist_km ASC;`
      },
      {
        title: `Step 3: 滞在先1位の座標 → 活動空間 大円距離抽出（${MAX_ACTIVITY_RADIUS_KM}km以内・上位${MAX_ACTIVITY_TOP_K}件）`,
        highlightCount: MAX_ACTIVITY_TOP_K,
        sql: `
          WITH q AS (
            SELECT SIGN(SUM(d.v_temp)) AS q_temp, SIGN(SUM(d.v_hum)) AS q_hum, SIGN(SUM(d.v_weather)) AS q_weather,
                   SIGN(SUM(d.v_price)) AS q_price, SIGN(SUM(d.v_pop)) AS q_pop
            FROM input_move_words w JOIN move_impression_dict d ON w.word = d.word
          ),
          p1_move AS (
            SELECT dest.city AS dest_city, dest.c_lat, dest.c_lng
            FROM input_common_origin io JOIN move_matrix o ON io.origin_city = o.city
            JOIN move_matrix dest ON dest.city <> o.city CROSS JOIN q
            ORDER BY COALESCE(
              1.0 * (SIGN(dest.temp-o.temp)*q.q_temp + SIGN(dest.hum-o.hum)*q.q_hum + SIGN(dest.weather-o.weather)*q.q_weather
               + SIGN(dest.price-o.price)*q.q_price + SIGN(dest.pop-o.pop)*q.q_pop) /
              NULLIF(SQRT(POW(SIGN(dest.temp-o.temp),2)+POW(SIGN(dest.hum-o.hum),2)+POW(SIGN(dest.weather-o.weather),2)
                         +POW(SIGN(dest.price-o.price),2)+POW(SIGN(dest.pop-o.pop),2))
              * SQRT(POW(q.q_temp,2)+POW(q.q_hum,2)+POW(q.q_weather,2)+POW(q.q_price,2)+POW(q.q_pop,2)), 0), 0
            ) DESC, dest.city ASC
            LIMIT 1
          ),
          p1_stay AS (
            SELECT s.hotel, s.h_lat, s.h_lng
            FROM p1_move m CROSS JOIN stay_matrix s
            ORDER BY calc_distance_km(m.c_lat, m.c_lng, s.h_lat, s.h_lng) ASC
            LIMIT 1
          )
          SELECT
            s.hotel AS 基準滞在先, a.shop, a.verb,
            ROUND(calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng), 2) AS dist_km
          FROM p1_stay s CROSS JOIN activity_matrix a
          WHERE calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng) <= ${MAX_ACTIVITY_RADIUS_KM}
          ORDER BY dist_km ASC LIMIT ${MAX_ACTIVITY_TOP_K};`
      }
    ],
    finalSql: `
      WITH origin_info AS (
        SELECT m.city AS origin_city, m.c_lat AS o_lat, m.c_lng AS o_lng
        FROM input_common_origin io JOIN move_matrix m ON io.origin_city = m.city
      ),
      q AS (
        SELECT SIGN(SUM(d.v_temp)) AS q_temp, SIGN(SUM(d.v_hum)) AS q_hum, SIGN(SUM(d.v_weather)) AS q_weather,
               SIGN(SUM(d.v_price)) AS q_price, SIGN(SUM(d.v_pop)) AS q_pop
        FROM input_move_words w JOIN move_impression_dict d ON w.word = d.word
      ),
      p1_move AS (
        SELECT oi.origin_city, oi.o_lat, oi.o_lng, dest.city AS dest_city, dest.c_lat, dest.c_lng,
          ROUND(COALESCE(
            1.0 * (SIGN(dest.temp-o.temp)*q.q_temp + SIGN(dest.hum-o.hum)*q.q_hum + SIGN(dest.weather-o.weather)*q.q_weather
             + SIGN(dest.price-o.price)*q.q_price + SIGN(dest.pop-o.pop)*q.q_pop) /
            NULLIF(SQRT(POW(SIGN(dest.temp-o.temp),2)+POW(SIGN(dest.hum-o.hum),2)+POW(SIGN(dest.weather-o.weather),2)
                       +POW(SIGN(dest.price-o.price),2)+POW(SIGN(dest.pop-o.pop),2))
            * SQRT(POW(q.q_temp,2)+POW(q.q_hum,2)+POW(q.q_weather,2)+POW(q.q_price,2)+POW(q.q_pop,2)), 0), 0
          ), 3) AS sim_score
        FROM input_common_origin io JOIN move_matrix o ON io.origin_city = o.city
        JOIN move_matrix dest ON dest.city <> o.city CROSS JOIN q CROSS JOIN origin_info oi
        ORDER BY sim_score DESC, dest.city ASC LIMIT 1
      ),
      p1_stay AS (
        SELECT m.*, s.hotel, s.w_time, s.cost, s.h_lat, s.h_lng,
               ROUND(calc_distance_km(m.c_lat, m.c_lng, s.h_lat, s.h_lng), 2) AS step2_dist_km
        FROM p1_move m CROSS JOIN stay_matrix s
        ORDER BY calc_distance_km(m.c_lat, m.c_lng, s.h_lat, s.h_lng) ASC LIMIT 1
      )
      SELECT
        s.sim_score, s.origin_city, s.dest_city,
        s.c_lat AS dest_lat, s.c_lng AS dest_lng,
        ROUND(calc_distance_km(s.o_lat, s.o_lng, s.c_lat, s.c_lng), 1) AS move_dist_km,
        s.hotel, s.cost, s.w_time,
        s.h_lat AS stay_lat, s.h_lng AS stay_lng, s.step2_dist_km,
        a.verb, a.shop,
        a.s_lat AS act_lat, a.s_lng AS act_lng,
        CASE
          WHEN a.shop IS NOT NULL THEN ROUND(calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng), 2)
          ELSE NULL
        END AS act_dist_km,
        NULL AS step3_dist_km
      FROM p1_stay s
      LEFT JOIN activity_matrix a
        ON calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng) <= ${MAX_ACTIVITY_RADIUS_KM}
      ORDER BY act_dist_km ASC
      LIMIT ${MAX_ACTIVITY_TOP_K};`
  },

  // パターン②：滞在 → 活動（10km以内・上位5件） → 移動
  p2: {
    label: "② 滞在 → 活動 → 移動",
    originSpace: "stay",
    steps: [
      {
        title: "Step 1a: 滞在クエリベクトル q_s",
        highlightCount: 0,
        sql: `
          SELECT
            SIGN(SUM(d.v_f1)) AS q_f1, SIGN(SUM(d.v_f2)) AS q_f2, SIGN(SUM(d.v_f3)) AS q_f3,
            SIGN(SUM(d.v_f4)) AS q_f4, SIGN(SUM(d.v_f5)) AS q_f5, SIGN(SUM(d.v_f6)) AS q_f6,
            ROUND(SQRT(
              POW(SIGN(SUM(d.v_f1)),2) + POW(SIGN(SUM(d.v_f2)),2) + POW(SIGN(SUM(d.v_f3)),2)
              + POW(SIGN(SUM(d.v_f4)),2) + POW(SIGN(SUM(d.v_f5)),2) + POW(SIGN(SUM(d.v_f6)),2)
            ), 3) AS norm_q
          FROM input_stay_words w JOIN stay_impression_dict d ON w.word = d.word;`
      },
      {
        title: "Step 1b: 滞在空間 物理条件フィルタリング判定（全件）",
        highlightCount: 0,
        sql: `
          SELECT
            s.hotel, s.w_time, f.max_w_time, s.cost, f.max_cost,
            CASE WHEN s.w_time <= f.max_w_time AND s.cost <= f.max_cost THEN '通過' ELSE '除外' END AS filter_status
          FROM stay_matrix s CROSS JOIN input_stay_filter f
          ORDER BY filter_status DESC, s.cost ASC;`
      },
      {
        title: "Step 1c: 滞在空間 正規化内積ランキング（1位＝滞在先）",
        highlightCount: 1,
        sql: `
          WITH q AS (
            SELECT SIGN(SUM(d.v_f1)) AS q1, SIGN(SUM(d.v_f2)) AS q2, SIGN(SUM(d.v_f3)) AS q3,
                   SIGN(SUM(d.v_f4)) AS q4, SIGN(SUM(d.v_f5)) AS q5, SIGN(SUM(d.v_f6)) AS q6
            FROM input_stay_words w JOIN stay_impression_dict d ON w.word = d.word
          ),
          calc AS (
            SELECT s.hotel, s.w_time, s.cost,
              (s.f1_高級感*q.q1 + s.f2_落ち着く*q.q2 + s.f3_機能的*q.q3 + s.f4_開放的*q.q4 + s.f5_癒される*q.q5 + s.f6_カジュアル*q.q6) AS dot_product,
              SQRT(POW(s.f1_高級感,2)+POW(s.f2_落ち着く,2)+POW(s.f3_機能的,2)+POW(s.f4_開放的,2)+POW(s.f5_癒される,2)+POW(s.f6_カジュアル,2)) AS norm_x,
              SQRT(POW(q.q1,2)+POW(q.q2,2)+POW(q.q3,2)+POW(q.q4,2)+POW(q.q5,2)+POW(q.q6,2)) AS norm_q
            FROM stay_matrix s CROSS JOIN input_stay_filter f CROSS JOIN q
            WHERE s.w_time <= f.max_w_time AND s.cost <= f.max_cost
          )
          SELECT
            hotel, w_time, cost,
            dot_product AS 内積_分子,
            ROUND(norm_x, 3) AS norm_x,
            ROUND(norm_q, 3) AS norm_q,
            ROUND(norm_x * norm_q, 3) AS 分母,
            ROUND(COALESCE(1.0 * dot_product / NULLIF(norm_x * norm_q, 0), 0), 3) AS sim_stay
          FROM calc
          ORDER BY sim_stay DESC, cost ASC;`
      },
      {
        title: `Step 2: 滞在先1位の座標 → 活動空間 大円距離抽出（${MAX_ACTIVITY_RADIUS_KM}km以内・上位${MAX_ACTIVITY_TOP_K}件）`,
        highlightCount: MAX_ACTIVITY_TOP_K,
        sql: `
          WITH q AS (
            SELECT SIGN(SUM(d.v_f1)) AS q1, SIGN(SUM(d.v_f2)) AS q2, SIGN(SUM(d.v_f3)) AS q3,
                   SIGN(SUM(d.v_f4)) AS q4, SIGN(SUM(d.v_f5)) AS q5, SIGN(SUM(d.v_f6)) AS q6
            FROM input_stay_words w JOIN stay_impression_dict d ON w.word = d.word
          ),
          p2_stay AS (
            SELECT s.hotel, s.h_lat, s.h_lng
            FROM stay_matrix s CROSS JOIN input_stay_filter f CROSS JOIN q
            WHERE s.w_time <= f.max_w_time AND s.cost <= f.max_cost
            ORDER BY COALESCE(
              1.0 * (s.f1_高級感*q.q1+s.f2_落ち着く*q.q2+s.f3_機能的*q.q3+s.f4_開放的*q.q4+s.f5_癒される*q.q5+s.f6_カジュアル*q.q6) /
              NULLIF(SQRT(POW(s.f1_高級感,2)+POW(s.f2_落ち着く,2)+POW(s.f3_機能的,2)+POW(s.f4_開放的,2)+POW(s.f5_癒される,2)+POW(s.f6_カジュアル,2))
              * SQRT(POW(q.q1,2)+POW(q.q2,2)+POW(q.q3,2)+POW(q.q4,2)+POW(q.q5,2)+POW(q.q6,2)), 0), 0
            ) DESC, s.cost ASC LIMIT 1
          )
          SELECT
            s.hotel AS 基準滞在先, a.shop, a.verb,
            ROUND(calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng), 2) AS dist_km
          FROM p2_stay s CROSS JOIN activity_matrix a
          WHERE calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng) <= ${MAX_ACTIVITY_RADIUS_KM}
          ORDER BY dist_km ASC LIMIT ${MAX_ACTIVITY_TOP_K};`
      },
      {
        title: "Step 3: 活動場所1位の座標 → 移動空間（都市）大円距離ランキング（1位＝移動先）",
        highlightCount: 1,
        sql: `
          WITH q AS (
            SELECT SIGN(SUM(d.v_f1)) AS q1, SIGN(SUM(d.v_f2)) AS q2, SIGN(SUM(d.v_f3)) AS q3,
                   SIGN(SUM(d.v_f4)) AS q4, SIGN(SUM(d.v_f5)) AS q5, SIGN(SUM(d.v_f6)) AS q6
            FROM input_stay_words w JOIN stay_impression_dict d ON w.word = d.word
          ),
          p2_stay AS (
            SELECT s.hotel, s.h_lat, s.h_lng
            FROM stay_matrix s CROSS JOIN input_stay_filter f CROSS JOIN q
            WHERE s.w_time <= f.max_w_time AND s.cost <= f.max_cost
            ORDER BY COALESCE(
              1.0 * (s.f1_高級感*q.q1+s.f2_落ち着く*q.q2+s.f3_機能的*q.q3+s.f4_開放的*q.q4+s.f5_癒される*q.q5+s.f6_カジュアル*q.q6) /
              NULLIF(SQRT(POW(s.f1_高級感,2)+POW(s.f2_落ち着く,2)+POW(s.f3_機能的,2)+POW(s.f4_開放的,2)+POW(s.f5_癒される,2)+POW(s.f6_カジュアル,2))
              * SQRT(POW(q.q1,2)+POW(q.q2,2)+POW(q.q3,2)+POW(q.q4,2)+POW(q.q5,2)+POW(q.q6,2)), 0), 0
            ) DESC, s.cost ASC LIMIT 1
          ),
          p2_act AS (
            SELECT a.shop, a.s_lat, a.s_lng
            FROM p2_stay s CROSS JOIN activity_matrix a
            WHERE calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng) <= ${MAX_ACTIVITY_RADIUS_KM}
            ORDER BY calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng) ASC LIMIT 1
          ),
          p2_ref AS (
            SELECT
              COALESCE((SELECT shop FROM p2_act), s.hotel) AS ref_name,
              COALESCE((SELECT s_lat FROM p2_act), s.h_lat) AS ref_lat,
              COALESCE((SELECT s_lng FROM p2_act), s.h_lng) AS ref_lng
            FROM p2_stay s
          )
          SELECT
            r.ref_name AS 基準地点, o.city AS origin_city, m.city AS dest_city,
            ROUND(calc_distance_km(r.ref_lat, r.ref_lng, m.c_lat, m.c_lng), 2) AS 基準_都市間距離_km,
            ROUND(calc_distance_km(o.c_lat, o.c_lng, m.c_lat, m.c_lng), 1) AS 出発地_移動先距離_km
          FROM p2_ref r
          CROSS JOIN input_common_origin io
          JOIN move_matrix o ON io.origin_city = o.city
          CROSS JOIN move_matrix m
          ORDER BY 基準_都市間距離_km ASC;`
      }
    ],
    finalSql: `
      WITH origin_info AS (
        SELECT m.city AS origin_city, m.c_lat AS o_lat, m.c_lng AS o_lng
        FROM input_common_origin io JOIN move_matrix m ON io.origin_city = m.city
      ),
      q AS (
        SELECT SIGN(SUM(d.v_f1)) AS q1, SIGN(SUM(d.v_f2)) AS q2, SIGN(SUM(d.v_f3)) AS q3,
               SIGN(SUM(d.v_f4)) AS q4, SIGN(SUM(d.v_f5)) AS q5, SIGN(SUM(d.v_f6)) AS q6
        FROM input_stay_words w JOIN stay_impression_dict d ON w.word = d.word
      ),
      p2_stay AS (
        SELECT s.hotel, s.w_time, s.cost, s.h_lat, s.h_lng,
          ROUND(COALESCE(
            1.0 * (s.f1_高級感*q.q1+s.f2_落ち着く*q.q2+s.f3_機能的*q.q3+s.f4_開放的*q.q4+s.f5_癒される*q.q5+s.f6_カジュアル*q.q6) /
            NULLIF(SQRT(POW(s.f1_高級感,2)+POW(s.f2_落ち着く,2)+POW(s.f3_機能的,2)+POW(s.f4_開放的,2)+POW(s.f5_癒される,2)+POW(s.f6_カジュアル,2))
            * SQRT(POW(q.q1,2)+POW(q.q2,2)+POW(q.q3,2)+POW(q.q4,2)+POW(q.q5,2)+POW(q.q6,2)), 0), 0
          ), 3) AS sim_score
        FROM stay_matrix s CROSS JOIN input_stay_filter f CROSS JOIN q
        WHERE s.w_time <= f.max_w_time AND s.cost <= f.max_cost
        ORDER BY sim_score DESC, s.cost ASC LIMIT 1
      ),
      p2_acts AS (
        SELECT a.verb, a.shop, a.s_lat, a.s_lng,
               ROUND(calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng), 2) AS act_dist_km
        FROM p2_stay s CROSS JOIN activity_matrix a
        WHERE calc_distance_km(s.h_lat, s.h_lng, a.s_lat, a.s_lng) <= ${MAX_ACTIVITY_RADIUS_KM}
        ORDER BY act_dist_km ASC LIMIT ${MAX_ACTIVITY_TOP_K}
      ),
      p2_ref AS (
        SELECT
          COALESCE((SELECT s_lat FROM p2_acts ORDER BY act_dist_km ASC LIMIT 1), s.h_lat) AS ref_lat,
          COALESCE((SELECT s_lng FROM p2_acts ORDER BY act_dist_km ASC LIMIT 1), s.h_lng) AS ref_lng
        FROM p2_stay s
      ),
      p2_move AS (
        SELECT m.city AS dest_city, m.c_lat, m.c_lng,
               ROUND(calc_distance_km(r.ref_lat, r.ref_lng, m.c_lat, m.c_lng), 2) AS step3_dist_km
        FROM p2_ref r CROSS JOIN move_matrix m
        ORDER BY step3_dist_km ASC LIMIT 1
      )
      SELECT
        s.sim_score, oi.origin_city, m.dest_city,
        m.c_lat AS dest_lat, m.c_lng AS dest_lng,
        ROUND(calc_distance_km(oi.o_lat, oi.o_lng, m.c_lat, m.c_lng), 1) AS move_dist_km,
        s.hotel, s.cost, s.w_time,
        s.h_lat AS stay_lat, s.h_lng AS stay_lng, NULL AS step2_dist_km,
        a.verb, a.shop,
        a.s_lat AS act_lat, a.s_lng AS act_lng, a.act_dist_km,
        m.step3_dist_km
      FROM p2_stay s
      CROSS JOIN origin_info oi
      CROSS JOIN p2_move m
      LEFT JOIN p2_acts a ON 1 = 1
      ORDER BY a.act_dist_km ASC;`
  },

  // パターン③：活動 → 移動 → 滞在（1対1対応のまま）
  p3: {
    label: "③ 活動 → 移動 → 滞在",
    originSpace: "activity",
    steps: [
      {
        title: "Step 1a: 活動クエリベクトル q_a",
        highlightCount: 0,
        sql: `
          SELECT
            SIGN(SUM(d.v_fp1)) AS q_fp1, SIGN(SUM(d.v_fp2)) AS q_fp2, SIGN(SUM(d.v_fp3)) AS q_fp3,
            SIGN(SUM(d.v_fp4)) AS q_fp4, SIGN(SUM(d.v_fp5)) AS q_fp5, SIGN(SUM(d.v_fp6)) AS q_fp6,
            ROUND(SQRT(
              POW(SIGN(SUM(d.v_fp1)),2) + POW(SIGN(SUM(d.v_fp2)),2) + POW(SIGN(SUM(d.v_fp3)),2)
              + POW(SIGN(SUM(d.v_fp4)),2) + POW(SIGN(SUM(d.v_fp5)),2) + POW(SIGN(SUM(d.v_fp6)),2)
            ), 3) AS norm_q
          FROM input_activity_words w JOIN activity_impression_dict d ON w.word = d.word;`
      },
      {
        title: "Step 1b: 活動空間 正規化内積ランキング（1位＝活動先）",
        highlightCount: 1,
        sql: `
          WITH q AS (
            SELECT SIGN(SUM(d.v_fp1)) AS q1, SIGN(SUM(d.v_fp2)) AS q2, SIGN(SUM(d.v_fp3)) AS q3,
                   SIGN(SUM(d.v_fp4)) AS q4, SIGN(SUM(d.v_fp5)) AS q5, SIGN(SUM(d.v_fp6)) AS q6
            FROM input_activity_words w JOIN activity_impression_dict d ON w.word = d.word
          ),
          calc AS (
            SELECT a.shop, a.verb,
              (a.fp1_温かい*q.q1 + a.fp2_ワクワク*q.q2 + a.fp3_おいしい*q.q3 + a.fp4_癒される*q.q4 + a.fp5_静か*q.q5 + a.fp6_非日常*q.q6) AS dot_product,
              SQRT(POW(a.fp1_温かい,2)+POW(a.fp2_ワクワク,2)+POW(a.fp3_おいしい,2)+POW(a.fp4_癒される,2)+POW(a.fp5_静か,2)+POW(a.fp6_非日常,2)) AS norm_x,
              SQRT(POW(q.q1,2)+POW(q.q2,2)+POW(q.q3,2)+POW(q.q4,2)+POW(q.q5,2)+POW(q.q6,2)) AS norm_q
            FROM activity_matrix a CROSS JOIN q
          )
          SELECT
            shop, verb,
            dot_product AS 内積_分子,
            ROUND(norm_x, 3) AS norm_x,
            ROUND(norm_q, 3) AS norm_q,
            ROUND(norm_x * norm_q, 3) AS 分母,
            ROUND(COALESCE(1.0 * dot_product / NULLIF(norm_x * norm_q, 0), 0), 3) AS sim_act
          FROM calc
          ORDER BY sim_act DESC, shop ASC;`
      },
      {
        title: "Step 2: 活動場所1位の座標 → 移動空間（都市）大円距離ランキング（1位＝移動先）",
        highlightCount: 1,
        sql: `
          WITH q AS (
            SELECT SIGN(SUM(d.v_fp1)) AS q1, SIGN(SUM(d.v_fp2)) AS q2, SIGN(SUM(d.v_fp3)) AS q3,
                   SIGN(SUM(d.v_fp4)) AS q4, SIGN(SUM(d.v_fp5)) AS q5, SIGN(SUM(d.v_fp6)) AS q6
            FROM input_activity_words w JOIN activity_impression_dict d ON w.word = d.word
          ),
          p3_act AS (
            SELECT a.shop, a.s_lat, a.s_lng
            FROM activity_matrix a CROSS JOIN q
            ORDER BY COALESCE(
              1.0 * (a.fp1_温かい*q.q1+a.fp2_ワクワク*q.q2+a.fp3_おいしい*q.q3+a.fp4_癒される*q.q4+a.fp5_静か*q.q5+a.fp6_非日常*q.q6) /
              NULLIF(SQRT(POW(a.fp1_温かい,2)+POW(a.fp2_ワクワク,2)+POW(a.fp3_おいしい,2)+POW(a.fp4_癒される,2)+POW(a.fp5_静か,2)+POW(a.fp6_非日常,2))
              * SQRT(POW(q.q1,2)+POW(q.q2,2)+POW(q.q3,2)+POW(q.q4,2)+POW(q.q5,2)+POW(q.q6,2)), 0), 0
            ) DESC, a.shop ASC LIMIT 1
          )
          SELECT
            a.shop AS 基準活動場所, o.city AS origin_city, m.city AS dest_city,
            ROUND(calc_distance_km(a.s_lat, a.s_lng, m.c_lat, m.c_lng), 2) AS 活動_都市間距離_km,
            ROUND(calc_distance_km(o.c_lat, o.c_lng, m.c_lat, m.c_lng), 1) AS 出発地_移動先距離_km
          FROM p3_act a
          CROSS JOIN input_common_origin io
          JOIN move_matrix o ON io.origin_city = o.city
          CROSS JOIN move_matrix m
          ORDER BY 活動_都市間距離_km ASC;`
      },
      {
        title: "Step 3: 移動先1位（都市）の座標 → 滞在空間 大円距離ランキング（1位＝滞在先）",
        highlightCount: 1,
        sql: `
          WITH q AS (
            SELECT SIGN(SUM(d.v_fp1)) AS q1, SIGN(SUM(d.v_fp2)) AS q2, SIGN(SUM(d.v_fp3)) AS q3,
                   SIGN(SUM(d.v_fp4)) AS q4, SIGN(SUM(d.v_fp5)) AS q5, SIGN(SUM(d.v_fp6)) AS q6
            FROM input_activity_words w JOIN activity_impression_dict d ON w.word = d.word
          ),
          p3_act AS (
            SELECT a.shop, a.s_lat, a.s_lng
            FROM activity_matrix a CROSS JOIN q
            ORDER BY COALESCE(
              1.0 * (a.fp1_温かい*q.q1+a.fp2_ワクワク*q.q2+a.fp3_おいしい*q.q3+a.fp4_癒される*q.q4+a.fp5_静か*q.q5+a.fp6_非日常*q.q6) /
              NULLIF(SQRT(POW(a.fp1_温かい,2)+POW(a.fp2_ワクワク,2)+POW(a.fp3_おいしい,2)+POW(a.fp4_癒される,2)+POW(a.fp5_静か,2)+POW(a.fp6_非日常,2))
              * SQRT(POW(q.q1,2)+POW(q.q2,2)+POW(q.q3,2)+POW(q.q4,2)+POW(q.q5,2)+POW(q.q6,2)), 0), 0
            ) DESC, a.shop ASC LIMIT 1
          ),
          p3_move AS (
            SELECT m.city AS dest_city, m.c_lat, m.c_lng
            FROM p3_act a CROSS JOIN move_matrix m
            ORDER BY calc_distance_km(a.s_lat, a.s_lng, m.c_lat, m.c_lng) ASC LIMIT 1
          )
          SELECT
            m.dest_city AS 基準移動先, s.hotel, s.w_time, s.cost,
            ROUND(calc_distance_km(m.c_lat, m.c_lng, s.h_lat, s.h_lng), 2) AS dist_km
          FROM p3_move m CROSS JOIN stay_matrix s
          ORDER BY dist_km ASC;`
      }
    ],
    finalSql: `
      WITH origin_info AS (
        SELECT m.city AS origin_city, m.c_lat AS o_lat, m.c_lng AS o_lng
        FROM input_common_origin io JOIN move_matrix m ON io.origin_city = m.city
      ),
      q AS (
        SELECT SIGN(SUM(d.v_fp1)) AS q1, SIGN(SUM(d.v_fp2)) AS q2, SIGN(SUM(d.v_fp3)) AS q3,
               SIGN(SUM(d.v_fp4)) AS q4, SIGN(SUM(d.v_fp5)) AS q5, SIGN(SUM(d.v_fp6)) AS q6
        FROM input_activity_words w JOIN activity_impression_dict d ON w.word = d.word
      ),
      p3_act AS (
        SELECT a.verb, a.shop, a.s_lat, a.s_lng,
          ROUND(COALESCE(
            1.0 * (a.fp1_温かい*q.q1+a.fp2_ワクワク*q.q2+a.fp3_おいしい*q.q3+a.fp4_癒される*q.q4+a.fp5_静か*q.q5+a.fp6_非日常*q.q6) /
            NULLIF(SQRT(POW(a.fp1_温かい,2)+POW(a.fp2_ワクワク,2)+POW(a.fp3_おいしい,2)+POW(a.fp4_癒される,2)+POW(a.fp5_静か,2)+POW(a.fp6_非日常,2))
            * SQRT(POW(q.q1,2)+POW(q.q2,2)+POW(q.q3,2)+POW(q.q4,2)+POW(q.q5,2)+POW(q.q6,2)), 0), 0
          ), 3) AS sim_score
        FROM activity_matrix a CROSS JOIN q
        ORDER BY sim_score DESC, a.shop ASC LIMIT 1
      ),
      p3_move AS (
        SELECT oi.origin_city, oi.o_lat, oi.o_lng, m.city AS dest_city, m.c_lat, m.c_lng,
               a.verb, a.shop, a.s_lat, a.s_lng, a.sim_score,
               ROUND(calc_distance_km(a.s_lat, a.s_lng, m.c_lat, m.c_lng), 2) AS step2_dist_km
        FROM p3_act a CROSS JOIN origin_info oi CROSS JOIN move_matrix m
        ORDER BY calc_distance_km(a.s_lat, a.s_lng, m.c_lat, m.c_lng) ASC LIMIT 1
      )
      SELECT
        m.sim_score, m.origin_city, m.dest_city,
        m.c_lat AS dest_lat, m.c_lng AS dest_lng,
        ROUND(calc_distance_km(m.o_lat, m.o_lng, m.c_lat, m.c_lng), 1) AS move_dist_km,
        s.hotel, s.cost, s.w_time,
        s.h_lat AS stay_lat, s.h_lng AS stay_lng, m.step2_dist_km,
        m.verb, m.shop,
        m.s_lat AS act_lat, m.s_lng AS act_lng, NULL AS act_dist_km,
        ROUND(calc_distance_km(m.c_lat, m.c_lng, s.h_lat, s.h_lng), 2) AS step3_dist_km
      FROM p3_move m CROSS JOIN stay_matrix s
      ORDER BY step3_dist_km ASC LIMIT 1;`
  },

  // パターン④（日帰り）：移動 → 活動（10km以内・上位5件）
  p4: {
    label: "④ 日帰り：移動 → 活動",
    originSpace: "move",
    isDaytrip: true,
    steps: [],
    daytripStep2: {
      title: `Step 2（日帰り）: 移動先1位の座標 → 活動空間 大円距離抽出（${MAX_ACTIVITY_RADIUS_KM}km以内・上位${MAX_ACTIVITY_TOP_K}件）`,
      highlightCount: MAX_ACTIVITY_TOP_K,
      sql: `
        WITH q AS (
          SELECT SIGN(SUM(d.v_temp)) AS q_temp, SIGN(SUM(d.v_hum)) AS q_hum, SIGN(SUM(d.v_weather)) AS q_weather,
                 SIGN(SUM(d.v_price)) AS q_price, SIGN(SUM(d.v_pop)) AS q_pop
          FROM input_move_words w JOIN move_impression_dict d ON w.word = d.word
        ),
        p4_move AS (
          SELECT dest.city AS dest_city, dest.c_lat, dest.c_lng
          FROM input_common_origin io JOIN move_matrix o ON io.origin_city = o.city
          JOIN move_matrix dest ON dest.city <> o.city CROSS JOIN q
          ORDER BY COALESCE(
            1.0 * (SIGN(dest.temp-o.temp)*q.q_temp + SIGN(dest.hum-o.hum)*q.q_hum + SIGN(dest.weather-o.weather)*q.q_weather
             + SIGN(dest.price-o.price)*q.q_price + SIGN(dest.pop-o.pop)*q.q_pop) /
            NULLIF(SQRT(POW(SIGN(dest.temp-o.temp),2)+POW(SIGN(dest.hum-o.hum),2)+POW(SIGN(dest.weather-o.weather),2)
                       +POW(SIGN(dest.price-o.price),2)+POW(SIGN(dest.pop-o.pop),2))
            * SQRT(POW(q.q_temp,2)+POW(q.q_hum,2)+POW(q.q_weather,2)+POW(q.q_price,2)+POW(q.q_pop,2)), 0), 0
          ) DESC, dest.city ASC LIMIT 1
        )
        SELECT
          m.dest_city AS 基準移動先, a.shop, a.verb,
          ROUND(calc_distance_km(m.c_lat, m.c_lng, a.s_lat, a.s_lng), 2) AS dist_km
        FROM p4_move m CROSS JOIN activity_matrix a
        WHERE calc_distance_km(m.c_lat, m.c_lng, a.s_lat, a.s_lng) <= ${MAX_ACTIVITY_RADIUS_KM}
        ORDER BY dist_km ASC LIMIT ${MAX_ACTIVITY_TOP_K};`
    },
    finalSql: `
      WITH origin_info AS (
        SELECT m.city AS origin_city, m.c_lat AS o_lat, m.c_lng AS o_lng
        FROM input_common_origin io JOIN move_matrix m ON io.origin_city = m.city
      ),
      q AS (
        SELECT SIGN(SUM(d.v_temp)) AS q_temp, SIGN(SUM(d.v_hum)) AS q_hum, SIGN(SUM(d.v_weather)) AS q_weather,
               SIGN(SUM(d.v_price)) AS q_price, SIGN(SUM(d.v_pop)) AS q_pop
        FROM input_move_words w JOIN move_impression_dict d ON w.word = d.word
      ),
      p4_move AS (
        SELECT oi.origin_city, oi.o_lat, oi.o_lng, dest.city AS dest_city, dest.c_lat, dest.c_lng,
          ROUND(COALESCE(
            1.0 * (SIGN(dest.temp-o.temp)*q.q_temp + SIGN(dest.hum-o.hum)*q.q_hum + SIGN(dest.weather-o.weather)*q.q_weather
             + SIGN(dest.price-o.price)*q.q_price + SIGN(dest.pop-o.pop)*q.q_pop) /
            NULLIF(SQRT(POW(SIGN(dest.temp-o.temp),2)+POW(SIGN(dest.hum-o.hum),2)+POW(SIGN(dest.weather-o.weather),2)
                       +POW(SIGN(dest.price-o.price),2)+POW(SIGN(dest.pop-o.pop),2))
            * SQRT(POW(q.q_temp,2)+POW(q.q_hum,2)+POW(q.q_weather,2)+POW(q.q_price,2)+POW(q.q_pop,2)), 0), 0
          ), 3) AS sim_score
        FROM input_common_origin io JOIN move_matrix o ON io.origin_city = o.city
        JOIN move_matrix dest ON dest.city <> o.city CROSS JOIN q CROSS JOIN origin_info oi
        ORDER BY sim_score DESC, dest.city ASC LIMIT 1
      )
      SELECT
        m.sim_score, m.origin_city, m.dest_city,
        m.c_lat AS dest_lat, m.c_lng AS dest_lng,
        ROUND(calc_distance_km(m.o_lat, m.o_lng, m.c_lat, m.c_lng), 1) AS move_dist_km,
        NULL AS hotel, NULL AS cost, NULL AS w_time,
        NULL AS stay_lat, NULL AS stay_lng, NULL AS step2_dist_km,
        a.verb, a.shop,
        a.s_lat AS act_lat, a.s_lng AS act_lng,
        CASE
          WHEN a.shop IS NOT NULL THEN ROUND(calc_distance_km(m.c_lat, m.c_lng, a.s_lat, a.s_lng), 2)
          ELSE NULL
        END AS act_dist_km,
        NULL AS step3_dist_km
      FROM p4_move m
      LEFT JOIN activity_matrix a
        ON calc_distance_km(m.c_lat, m.c_lng, a.s_lat, a.s_lng) <= ${MAX_ACTIVITY_RADIUS_KM}
      ORDER BY act_dist_km ASC
      LIMIT ${MAX_ACTIVITY_TOP_K};`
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

  // 起点印象語の未選択チェック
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

  const pipeline = PATTERN_PIPELINES[patternKey];
  const traceSteps =
    patternKey === "p4"
      ? [...PATTERN_PIPELINES.p1.steps.slice(0, 3), pipeline.daytripStep2]
      : pipeline.steps;

  // 最終結果と各ステップを実行
  const finalRows = queryRows(pipeline.finalSql);
  renderFinalResult(patternKey, pipeline, finalRows);
  renderMap(patternKey, pipeline, finalRows);
  renderTraceTables(traceSteps);
}

function showValidationError(msg) {
  const el = document.getElementById("validation-msg");
  el.textContent = msg;
  el.classList.remove("hidden");
}

function renderFinalResult(patternKey, pipeline, rows) {
  const area = document.getElementById("result-area");
  const row = rows[0] || null;
  if (!row) {
    area.innerHTML = `<p class="validation-msg">条件に一致する候補が見つかりませんでした（滞在空間の徒歩・料金フィルタ条件を緩めて再実行してください）。</p>`;
    return;
  }

  // パターンごとにカードの並び順を遷移順に揃える
  const moveCard = `
    <div class="space-card ${pipeline.originSpace === "move" ? "is-origin-space" : ""}">
      <div class="space-tag">移動空間 ${pipeline.originSpace === "move" ? "（起点・正規化内積）" : "（大円距離遷移）"}</div>
      <div class="space-main">${escapeHtml(row.origin_city)} → ${escapeHtml(row.dest_city)}</div>
      <p class="space-meta">都市間移動距離：${row.move_dist_km} km</p>
    </div>`;

  const stayCard = pipeline.isDaytrip
    ? `
    <div class="space-card is-skipped">
      <div class="space-tag">滞在空間（スキップ）</div>
      <div class="space-main">日帰り（宿泊なし）</div>
      <p class="space-meta">移動先座標から活動空間へ直接遷移</p>
    </div>`
    : `
    <div class="space-card ${pipeline.originSpace === "stay" ? "is-origin-space" : ""}">
      <div class="space-tag">滞在空間 ${pipeline.originSpace === "stay" ? "（起点・フィルタ＋正規化内積）" : "（大円距離遷移）"}</div>
      <div class="space-main">${escapeHtml(row.hotel)}</div>
      <p class="space-meta">料金：${Number(row.cost).toLocaleString()} 円 ／ 駅徒歩：${row.w_time} 分</p>
    </div>`;

  // 活動空間カード：③（起点）は1件表示、①②④（距離遷移）は10km以内・上位5件をテキスト出力
  let actCard = "";
  const actSpots = rows.filter((r) => r.shop != null);

  if (pipeline.originSpace === "activity") {
    actCard = `
      <div class="space-card is-origin-space">
        <div class="space-tag">活動空間（起点・正規化内積）</div>
        <div class="space-main">${escapeHtml(row.verb)}</div>
        <p class="space-meta">店舗・場所：${escapeHtml(row.shop)}</p>
      </div>`;
  } else if (actSpots.length === 0) {
    actCard = `
      <div class="space-card">
        <div class="space-tag">活動空間（大円距離遷移・${MAX_ACTIVITY_RADIUS_KM}km以内：0件）</div>
        <div class="space-main">該当スポットなし</div>
        <p class="space-meta">基準地点から ${MAX_ACTIVITY_RADIUS_KM} km 以内に登録スポットがありません。</p>
      </div>`;
  } else {
    const spotListHtml = actSpots
      .map(
        (item, idx) => `
          <li style="margin-bottom: 6px; line-height: 1.5;">
            <strong>${idx + 1}. ${escapeHtml(item.shop)}</strong>（${escapeHtml(item.verb)}）
            <span class="space-meta" style="display:inline; margin-left:6px;">— ${item.act_dist_km} km</span>
          </li>`
      )
      .join("");

    actCard = `
      <div class="space-card">
        <div class="space-tag">活動空間（大円距離遷移・${MAX_ACTIVITY_RADIUS_KM}km以内 上位${actSpots.length}件）</div>
        <ul style="list-style: none; margin: 8px 0 0 0; padding: 0;">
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
      ? `<span class="badge">活動スポット：${actSpots.length}件（${MAX_ACTIVITY_RADIUS_KM}km以内）</span>`
      : `<span class="badge">最終遷移距離：${row.step3_dist_km} km</span>`;

  area.innerHTML = `
    <div class="plan-header">
      <div><strong>選択パターン：</strong>${escapeHtml(pipeline.label)}</div>
      <div>
        <span class="badge">起点類似度：${row.sim_score}</span>
        ${rightBadgeHtml}
      </div>
    </div>
    <div class="plan-flow">${orderedCards}</div>`;
}

// ============================================================
// Leaflet.js による日本地図表示＆ピン立て（宿泊施設＝青／観光スポット＝赤）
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

function renderMap(patternKey, pipeline, rows) {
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

  // 1. 宿泊施設（青ピン：#2563eb）
  if (!pipeline.isDaytrip && row.stay_lat != null && row.stay_lng != null) {
    const stayLatLng = [Number(row.stay_lat), Number(row.stay_lng)];
    boundsPoints.push(stayLatLng);

    const stayMarker = L.marker(stayLatLng, {
      icon: createPinIcon("#2563eb", "宿"),
      zIndexOffset: 500
    });
    stayMarker.bindPopup(`
      <strong>【滞在空間】${escapeHtml(row.hotel)}</strong><br/>
      料金：${Number(row.cost).toLocaleString()} 円 ／ 駅徒歩：${row.w_time} 分
    `);
    stayMarker.addTo(mapLayerGroup);

    // パターン①・②では宿泊施設から半径10kmの探索円を描画
    if (patternKey === "p1" || patternKey === "p2") {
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

  // 2. 移動先都市（緑ピン：#16a34a）※日帰り(p4)の基準地点、および活動起点(p3)で表示
  if ((patternKey === "p4" || patternKey === "p3") && row.dest_lat != null && row.dest_lng != null) {
    const cityLatLng = [Number(row.dest_lat), Number(row.dest_lng)];
    boundsPoints.push(cityLatLng);

    const cityMarker = L.marker(cityLatLng, {
      icon: createPinIcon("#16a34a", "都"),
      zIndexOffset: 400
    });
    cityMarker.bindPopup(`
      <strong>【移動空間】${escapeHtml(row.dest_city)}</strong><br/>
      出発地（${escapeHtml(row.origin_city)}）からの移動距離：${row.move_dist_km} km
    `);
    cityMarker.addTo(mapLayerGroup);

    // 日帰り(p4)では移動先都市から半径10kmの探索円を描画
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

  // 3. 観光スポット（赤ピン：#dc2626）※①②④は近い順1〜5の番号付き、③は1件
  const actSpots = rows.filter((r) => r.shop != null && r.act_lat != null && r.act_lng != null);
  actSpots.forEach((spot, idx) => {
    const actLatLng = [Number(spot.act_lat), Number(spot.act_lng)];
    boundsPoints.push(actLatLng);

    const pinLabel = pipeline.originSpace === "activity" ? "活" : String(idx + 1);
    const distLine =
      spot.act_dist_km != null
        ? `<br/>基準地点からの距離：<strong>${spot.act_dist_km} km</strong>（${idx + 1}位）`
        : "";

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

  // 地図サイズ再計算＆全ピンが画面内に収まるようズーム調整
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

function renderTraceTables(steps) {
  const area = document.getElementById("trace-area");
  area.innerHTML = steps
    .map((step) => {
      const res = db.exec(step.sql);
      return `
        <div class="trace-block">
          <h3>${escapeHtml(step.title)}</h3>
          ${buildHtmlTable(res[0], step.highlightCount)}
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
function queryRows(sql) {
  const res = db.exec(sql);
  if (!res || res.length === 0) return [];
  const { columns, values } = res[0];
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

document.addEventListener("DOMContentLoaded", initApp);
