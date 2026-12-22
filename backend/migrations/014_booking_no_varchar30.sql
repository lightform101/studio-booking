-- booking_no 欄位擴大為 VARCHAR(30)，以容納 TMP 暫存號格式
-- 注意：此處不可加 UNIQUE。啟動時會重跑所有 migration，每次都會多建一個重複索引
-- 唯一索引已由 001 的 booking_no 欄位定義建立
ALTER TABLE bookings
  MODIFY COLUMN booking_no VARCHAR(30) NOT NULL
    COMMENT 'SS-YYYYMMDD-NNNNN（正式）或 TMP-xxxxx（暫存）';
