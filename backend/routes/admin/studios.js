/**
 * 後台：場地設定 Routes
 */
const router      = require('express').Router();
const auth        = require('../../middleware/auth');
const auditLog    = require('../../middleware/auditLog');
const StudioModel = require('../../models/StudioModel');
const { pool }    = require('../../config/database');
const dayjs       = require('dayjs');

router.use(auth);

// ⚠️ 注意：/business-hours 這類「具名路由」必須定義在 /:id 之前，
//    否則會被 /:id 攔截（把 "business-hours" 當成場地 id → 回傳「找不到此場地」）。

// 依日期範圍取得封鎖時段（排程日曆用）
router.get('/blocked-dates', async (req, res, next) => {
  try {
    const { date_from, date_to, studio_id } = req.query;
    if (!date_from || !date_to)
      return res.status(400).json({ success: false, message: '請提供 date_from 與 date_to' });
    const [rows] = await pool.query(
      `SELECT d.id, d.studio_id, d.block_date, d.start_time, d.end_time, d.reason, s.name AS studio_name
       FROM blocked_dates d LEFT JOIN studios s ON s.id = d.studio_id
       WHERE d.block_date BETWEEN ? AND ? AND (? IS NULL OR d.studio_id IS NULL OR d.studio_id = ?)
       ORDER BY d.block_date, d.start_time`,
      [date_from, date_to, studio_id || null, studio_id || null]
    );
    res.json({ success: true, data: rows });
  } catch (err) { next(err); }
});

// 取得營業時間
router.get('/business-hours', async (req, res, next) => {
  try {
    const [rows] = await pool.query(
      'SELECT * FROM business_hours WHERE studio_id IS NULL ORDER BY weekday ASC'
    );
    res.json({ success: true, data: rows });
  } catch (err) { next(err); }
});

// 更新營業時間
router.put('/business-hours', async (req, res, next) => {
  try {
    const { hours } = req.body; // [{ weekday, open_time, close_time, is_open }]
    if (!Array.isArray(hours) || !hours.length)
      return res.status(400).json({ success: false, message: '請提供營業時間資料' });

    // 正規化為 HH:MM:SS
    const norm = (t, fallback) => {
      const s = String(t || '').trim();
      if (/^\d{2}:\d{2}$/.test(s))       return s + ':00';
      if (/^\d{2}:\d{2}:\d{2}$/.test(s)) return s;
      return fallback;
    };

    for (const h of hours) {
      const weekday = parseInt(h.weekday);
      if (!(weekday >= 0 && weekday <= 6))
        return res.status(400).json({ success: false, message: `星期值不正確：${h.weekday}` });

      const open  = norm(h.open_time,  '09:00:00');
      const close = norm(h.close_time, '21:00:00');
      const isOpen = h.is_open ? 1 : 0;
      if (isOpen && close <= open)
        return res.status(400).json({ success: false, message: `星期 ${weekday}：結束時間必須晚於開始時間` });

      // 先更新全場地設定（studio_id IS NULL）；若該天沒有資料列則新增
      const [r] = await pool.query(
        'UPDATE business_hours SET open_time=?, close_time=?, is_open=? WHERE weekday=? AND studio_id IS NULL',
        [open, close, isOpen, weekday]
      );
      if (r.affectedRows === 0) {
        await pool.query(
          'INSERT INTO business_hours (studio_id, weekday, open_time, close_time, is_open) VALUES (NULL,?,?,?,?)',
          [weekday, open, close, isOpen]
        );
      }
      // 同步覆寫各場地的個別設定，避免舊的場地專屬時段蓋過全場地設定
      await pool.query(
        'UPDATE business_hours SET open_time=?, close_time=?, is_open=? WHERE weekday=? AND studio_id IS NOT NULL',
        [open, close, isOpen, weekday]
      );
    }
    await auditLog(req, 'update', 'settings', 'business_hours', '更新營業時間');
    res.json({ success: true, message: '營業時間已更新' });
  } catch (err) {
    res.status(500).json({ success: false, message: `儲存失敗：${err.sqlMessage || err.message}` });
  }
});

// 取得所有場地（後台，含非啟用）
router.get('/', async (req, res, next) => {
  try {
    const [studios] = await pool.query('SELECT * FROM studios ORDER BY sort_order ASC');
    for (const s of studios) {
      const [f] = await pool.query('SELECT feature FROM studio_features WHERE studio_id=?', [s.id]);
      s.features = f.map(r => r.feature);
    }
    res.json({ success: true, data: studios });
  } catch (err) { next(err); }
});

// 新增場地
router.post('/', async (req, res, next) => {
  try {
    const { name } = req.body;
    if (!name) return res.status(400).json({ success: false, message: '請填入場地名稱' });
    const studio = await StudioModel.create(req.body);
    res.status(201).json({ success: true, data: studio, message: `場地「${studio.name}」已建立` });
  } catch (err) { next(err); }
});

// 刪除場地
router.delete('/:id', async (req, res, next) => {
  try {
    await StudioModel.delete(req.params.id);
    res.json({ success: true, message: '場地已刪除' });
  } catch (err) {
    // 若是有效預約衝突，回傳 409
    if (err.message.includes('有效預約')) {
      return res.status(409).json({ success: false, message: err.message });
    }
    next(err);
  }
});

// 更新場地
router.put('/:id', async (req, res, next) => {
  try {
    const studio = await StudioModel.update(req.params.id, req.body);
    if (!studio) return res.status(404).json({ success: false, message: '找不到此場地' });
    res.json({ success: true, data: studio });
  } catch (err) { next(err); }
});

// 取得/更新封鎖日期
router.get('/:id/blocked-dates', async (req, res, next) => {
  try {
    const [rows] = await pool.query(
      'SELECT * FROM blocked_dates WHERE studio_id=? OR studio_id IS NULL ORDER BY block_date ASC',
      [req.params.id]
    );
    res.json({ success: true, data: rows });
  } catch (err) { next(err); }
});

// 新增封鎖時段（可跨日，每天拆成一筆；studio_id 空白＝全部場地）
// 起訖以整點為單位：預約時段的檢查只比對小時
const HOUR_RE = /^([01]\d|2[0-4]):00$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
router.post('/blocked-dates', async (req, res, next) => {
  try {
    const { start_date, start_time, end_date, end_time, reason, force } = req.body;
    const studio_id = req.body.studio_id ? parseInt(req.body.studio_id) : null;
    const bad = message => res.status(400).json({ success: false, message });
    if (!DATE_RE.test(start_date) || !dayjs(start_date).isValid() || !DATE_RE.test(end_date) || !dayjs(end_date).isValid())
      return bad('請選擇開始與結束日期');
    if (!HOUR_RE.test(start_time) || !HOUR_RE.test(end_time)) return bad('請選擇開始與結束時間');
    if (`${end_date} ${end_time}` <= `${start_date} ${start_time}`) return bad('結束時間須晚於開始時間');
    const dayCount = dayjs(end_date).diff(dayjs(start_date), 'day') + 1;
    if (dayCount > 92) return bad('一次最多封鎖 92 天');
    if (studio_id && !(await StudioModel.findById(studio_id))) return bad('找不到此場地');

    const rows = [];
    for (let i = 0; i < dayCount; i++) {
      const date = dayjs(start_date).add(i, 'day').format('YYYY-MM-DD');
      const from = date === start_date ? start_time : '00:00';
      const to   = date === end_date   ? end_time   : '24:00';
      if (from >= to) continue; // 例如結束在隔天 00:00
      rows.push({ date, from, to });
    }

    // 已有預約不會因封鎖而取消，先提醒管理員確認
    if (!force) {
      const conflicts = [];
      for (const r of rows) {
        const [found] = await pool.query(
          `SELECT b.booking_no, b.booking_date, b.start_time, b.end_time, s.name AS studio_name
           FROM bookings b JOIN studios s ON s.id = b.studio_id
           WHERE b.booking_date=? AND (? IS NULL OR b.studio_id=?)
             AND b.status IN ('pending_payment','confirmed')
             AND b.start_time < ? AND b.end_time > ?`,
          [r.date, studio_id, studio_id, r.to, r.from]
        );
        conflicts.push(...found);
      }
      if (conflicts.length)
        return res.status(409).json({ success: false, code: 'HAS_BOOKINGS', conflicts, message: '此時段已有預約' });
    }

    const values = rows.map(r => {
      const allDay = r.from === '00:00' && r.to === '24:00';
      return [studio_id, r.date, allDay ? null : r.from, allDay ? null : r.to, String(reason || '').slice(0, 200) || null, req.admin.id];
    });
    await pool.query(
      'INSERT INTO blocked_dates (studio_id, block_date, start_time, end_time, reason, created_by) VALUES ?',
      [values]
    );
    await auditLog(req, 'create', 'blocked_date', null,
      `封鎖 ${studio_id ? '場地 ' + studio_id : '全部場地'}：${start_date} ${start_time}→${end_date} ${end_time}`);
    res.status(201).json({ success: true, message: '已封鎖' });
  } catch (err) { next(err); }
});

router.delete('/blocked-dates/:id', async (req, res, next) => {
  try {
    const [[row]] = await pool.query('SELECT * FROM blocked_dates WHERE id=?', [req.params.id]);
    if (!row) return res.status(404).json({ success: false, message: '此封鎖已不存在' });
    await pool.query('DELETE FROM blocked_dates WHERE id=?', [row.id]);
    await auditLog(req, 'delete', 'blocked_date', row.id,
      `解除封鎖 ${row.studio_id ? '場地 ' + row.studio_id : '全部場地'}：${row.block_date} ${row.start_time || '整天'}${row.end_time ? '-' + row.end_time : ''}`);
    res.json({ success: true, message: '已解除封鎖' });
  } catch (err) { next(err); }
});

module.exports = router;
