-- ============================================================
-- 1. 移動空間マトリクス M'_m（地理座標を統合）＋ 辞書
-- ============================================================
CREATE TABLE move_matrix (
    city    VARCHAR(20) PRIMARY KEY,
    c_lat   DOUBLE,
    c_lng   DOUBLE,
    temp    DOUBLE,
    hum     INT,
    weather INT,      -- 1: 晴れ, 0: くもり, -1: 雨・雪
    price   DOUBLE,   -- 物価指数
    pop     INT       -- 人口密度
);

INSERT INTO move_matrix VALUES
('東京', 35.6812, 139.7671, 15.0, 50,  1, 105.0, 6400),
('大阪', 34.7024, 135.4959, 16.0, 55,  1, 101.0, 4600),
('札幌', 43.0687, 141.3508,  2.0, 68, -1,  99.0, 1700),
('沖縄', 26.2124, 127.6809, 24.0, 75,  0,  97.0,  640);

CREATE TABLE move_impression_dict (
    word      VARCHAR(20) PRIMARY KEY,
    v_temp    INT,
    v_hum     INT,
    v_weather INT,
    v_price   INT,
    v_pop     INT
);

INSERT INTO move_impression_dict VALUES
('暑い',       1,  0,  0,  0,  0),
('寒い',      -1,  0,  0,  0,  0),
('ジメジメ',   0,  1,  0,  0,  0),
('カラカラ',   0, -1,  0,  0,  0),
('天気が良い', 0,  0,  1,  0,  0),
('天気が悪い', 0,  0, -1,  0,  0),
('高い',       0,  0,  0,  1,  0),
('安い',       0,  0,  0, -1,  0),
('混んでいる', 0,  0,  0,  0,  1),
('空いている', 0,  0,  0,  0, -1);

-- ============================================================
-- 2. 滞在空間マトリクス M'_s（city列なし・独立空間）＋ 辞書
-- ============================================================
CREATE TABLE stay_matrix (
    hotel         VARCHAR(50) PRIMARY KEY,
    h_lat         DOUBLE,
    h_lng         DOUBLE,
    w_time        INT,   -- 駅からの所要時間（分）
    cost          INT,   -- 宿泊料金（円）
    f1_高級感     INT,
    f2_落ち着く   INT,
    f3_機能的     INT,
    f4_開放的     INT,
    f5_癒される   INT,
    f6_カジュアル INT
);

INSERT INTO stay_matrix VALUES
('さっぽろ駅直結ビジネスホテル', 43.0680, 141.3515,  2,  7500, -1,  0,  1, -1,  0,  1),
('すすきの天然温泉ホテル',       43.0554, 141.3533,  5, 12000,  0,  1,  0,  0,  1,  0),
('丸の内ラグジュアリーホテル',   35.6820, 139.7640,  3, 35000,  1,  1,  1,  1,  1, -1),
('梅田駅近シティホテル',         34.7040, 135.4980,  3,  9500,  0,  1,  1,  0,  0,  0),
('難波カプセル＆スパ',           34.6660, 135.5010,  5,  4800, -1,  0,  1, -1,  1,  1),
('国際通りビジネスホテル',       26.2150, 127.6850,  4,  6500, -1,  0,  1,  0,  0,  1),
('首里高台リゾート宿',           26.2170, 127.7190, 15, 18000,  1,  1, -1,  1,  1, -1);

CREATE TABLE stay_impression_dict (
    word  VARCHAR(20) PRIMARY KEY,
    v_f1  INT,
    v_f2  INT,
    v_f3  INT,
    v_f4  INT,
    v_f5  INT,
    v_f6  INT
);

INSERT INTO stay_impression_dict VALUES
('高級感',     1, 0, 0, 0, 0, 0),
('落ち着く',   0, 1, 0, 0, 0, 0),
('機能的',     0, 0, 1, 0, 0, 0),
('開放的',     0, 0, 0, 1, 0, 0),
('癒される',   0, 0, 0, 0, 1, 0),
('カジュアル', 0, 0, 0, 0, 0, 1);

-- ============================================================
-- 3. 活動空間マトリクス M'_a（独立空間）＋ 辞書
-- ============================================================
CREATE TABLE activity_matrix (
    shop         VARCHAR(50) PRIMARY KEY,
    verb         VARCHAR(50),
    s_lat        DOUBLE,
    s_lng        DOUBLE,
    fp1_温かい   INT,
    fp2_ワクワク INT,
    fp3_おいしい INT,
    fp4_癒される INT,
    fp5_静か     INT,
    fp6_非日常   INT
);

INSERT INTO activity_matrix VALUES
('沖縄アグー豚専門店H', 'アグー豚を食べる',     26.2145, 127.6840,  1,  1,  1,  0,  0,  1),
('温泉B',               '風呂に入る',           43.0554, 141.3533,  1,  0,  0,  1,  1,  1),
('パフェA',             'パフェを食べる',       43.0650, 141.3520, -1,  1,  1,  0,  1,  1),
('たこ焼き店E',         'たこ焼きを食べる',     34.7030, 135.4970,  1,  1,  1,  0, -1,  0),
('二条市場D',           '海鮮丼を食べる',       43.0581, 141.3592,  0,  1,  1,  0, -1,  1),
('時計台資料館C',       '歴史建造物を見学する', 43.0626, 141.3536,  0,  0,  0,  0,  1,  0);

CREATE TABLE activity_impression_dict (
    word  VARCHAR(20) PRIMARY KEY,
    v_fp1 INT,
    v_fp2 INT,
    v_fp3 INT,
    v_fp4 INT,
    v_fp5 INT,
    v_fp6 INT
);

INSERT INTO activity_impression_dict VALUES
('温かい',       1, 0, 0, 0, 0, 0),
('ワクワクする', 0, 1, 0, 0, 0, 0),
('おいしい',     0, 0, 1, 0, 0, 0),
('癒される',     0, 0, 0, 1, 0, 0),
('静か',         0, 0, 0, 0, 1, 0),
('非日常',       0, 0, 0, 0, 0, 1);

-- ============================================================
-- 4. ユーザー入力テーブル（実行時にUIの入力値で動的に更新）
-- ============================================================
CREATE TABLE input_common_origin (origin_city VARCHAR(20) PRIMARY KEY);
CREATE TABLE input_move_words (word VARCHAR(20) PRIMARY KEY);
CREATE TABLE input_stay_filter (max_w_time INT, max_cost INT);
CREATE TABLE input_stay_words (word VARCHAR(20) PRIMARY KEY);
CREATE TABLE input_activity_words (word VARCHAR(20) PRIMARY KEY);
