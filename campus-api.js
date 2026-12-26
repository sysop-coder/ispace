/**
 * 豐東國中｜校園空間與座位查詢系統 共用公開唯讀 SDK (campus-api.js)
 * Version: 1.0.0
 *
 * 用途：
 *   讓校內其他自建網頁（如教學筆電借用、定期考領卷、設備報修、代課查詢）或
 *   Google Apps Script HtmlService 前端，只需引入本檔即可快速讀取最新教師座位、
 *   分機、職稱、科別、導師班級、教室資料與即時上課狀態。
 *
 * 資安原則：
 *   僅唯讀 Firebase Realtime Database 之公開節點 (public_campus)，
 *   絕不存取機密節點 (private_campus)，亦不提供任何寫入功能。
 *
 * 快速範例：
 *   <script src="https://你的帳號.github.io/你的倉庫/campus-api.js"></script>
 *   <script>
 *     (async () => {
 *       const teachers = await CampusAPI.getTeachers();
 *       const info = await CampusAPI.getTeacherByName('張峻華', { withLiveStatus: true });
 *       console.log(info.office, info.seatId, info.ext, info.title, info.subject, info.status);
 *     })();
 *   </script>
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CampusAPI = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function () {
  'use strict';

  const VERSION = '1.0.0';

  const DEFAULT_BELL_CONFIG = {
    homeroomEnabled: true,
    homeroomStart: '12:00',
    homeroomEnd: '13:05',
    periods: [
      { period: 1, start: '08:20', end: '09:05' },
      { period: 2, start: '09:15', end: '10:00' },
      { period: 3, start: '10:10', end: '10:55' },
      { period: 4, start: '11:05', end: '11:50' },
      { period: 5, start: '13:15', end: '14:00' },
      { period: 6, start: '14:10', end: '14:55' },
      { period: 7, start: '15:15', end: '15:55' },
      { period: 8, start: '16:05', end: '16:50' }
    ]
  };

  const config = {
    dbUrl: 'https://ispace-d5541-default-rtdb.asia-southeast1.firebasedatabase.app',
    cacheKey: 'FTJH_CAMPUS_API_CACHE_V1',
    placeholderNames: ['無座位', '電腦桌', '預'],
    // 同一頁面連續呼叫時，60 秒內不重複 ping updatedAt.json，降低不必要請求
    versionCheckTtlMs: 60 * 1000
  };

  // 記憶體狀態
  let memCache = null; // { updatedAt, hasClassrooms, office, officeOrder, classroom, classroomOrder, bellConfig, checkedAt }
  let inFlightLoad = null;

  // ==========================================
  // 內部工具函式
  // ==========================================
  function safeStorageGet(key) {
    try {
      return (typeof window !== 'undefined' && window.localStorage) ? window.localStorage.getItem(key) : null;
    } catch (e) {
      return null;
    }
  }

  function safeStorageSet(key, val) {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(key, val);
      }
    } catch (e) {
      // 沙盒 iframe 或無痕模式略過
    }
  }

  function safeStorageRemove(key) {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.removeItem(key);
      }
    } catch (e) {
      // 略過
    }
  }

  function toArray(val) {
    if (Array.isArray(val)) return val.filter(item => item !== null && item !== undefined);
    if (val && typeof val === 'object') {
      return Object.values(val).filter(item => item !== null && item !== undefined);
    }
    return [];
  }

  function getOrderedKeys(dataObj, preferredOrder) {
    const keys = Object.keys(dataObj || {});
    if (!Array.isArray(preferredOrder) || preferredOrder.length === 0) return keys;
    const ordered = preferredOrder.filter(k => keys.includes(k));
    keys.forEach(k => { if (!ordered.includes(k)) ordered.push(k); });
    return ordered;
  }

  function isPlaceholderName(name) {
    const clean = String(name || '').trim();
    return clean === '' || config.placeholderNames.includes(clean);
  }

  function splitTitleAndSubject(dept, homeroomClass) {
    const hr = String(homeroomClass || '').trim();
    const d = String(dept || '').trim();
    if (hr) {
      if (d && d !== hr && d !== '導師') {
        if (/(主任|組長|幹事|秘書|護理師|佐理員|守衛|協行|輔導老師|導師)/.test(d)) {
          return { title: d, subject: '' };
        }
        return { title: '導師', subject: d };
      }
      return { title: '導師', subject: '' };
    }
    if (!d) return { title: '', subject: '' };
    if (/(主任|組長|幹事|秘書|護理師|佐理員|守衛|協行|輔導老師|導師)/.test(d)) {
      return { title: d, subject: '' };
    }
    return { title: '', subject: d };
  }

  function resolveSeatTitleSubject(s) {
    if (!s || typeof s !== 'object') return { title: '', subject: '' };
    if (s.title !== undefined || s.subject !== undefined) {
      return {
        title: String(s.title || '').trim(),
        subject: String(s.subject || '').trim()
      };
    }
    return splitTitleAndSubject(s.dept, s.homeroomClass);
  }

  function normalizeBellConfig(rawCfg) {
    const src = (rawCfg && typeof rawCfg === 'object') ? rawCfg : DEFAULT_BELL_CONFIG;
    const rawPeriods = toArray(src.periods).filter(p => p && p.start && p.end);
    const periods = (rawPeriods.length > 0 ? rawPeriods : DEFAULT_BELL_CONFIG.periods)
      .map((p, idx) => ({
        period: Number(p.period) || (idx + 1),
        start: String(p.start).trim(),
        end: String(p.end).trim()
      }))
      .sort((a, b) => a.period - b.period);

    return {
      homeroomEnabled: src.homeroomEnabled !== false,
      homeroomStart: String(src.homeroomStart || '12:00').trim(),
      homeroomEnd: String(src.homeroomEnd || '13:05').trim(),
      periods
    };
  }

  function normalizeSchedule(fs) {
    const out = {};
    if (!fs || typeof fs !== 'object') return out;
    for (let d = 1; d <= 5; d++) {
      const dayVal = fs[d] || fs[String(d)];
      if (!dayVal || typeof dayVal !== 'object') continue;
      const pMap = {};
      Object.keys(dayVal).forEach(k => {
        if (String(k) === '0') return;
        const txt = String(dayVal[k] || '').trim();
        if (txt) pMap[String(k)] = txt;
      });
      if (Object.keys(pMap).length > 0) out[String(d)] = pMap;
    }
    return out;
  }

  function normalizeExtraInfo(raw) {
    return toArray(raw)
      .filter(e => e && String(e.label || '').trim() && String(e.value || '').trim())
      .map(e => ({ label: String(e.label).trim(), value: String(e.value).trim() }));
  }

  function compareSeatId(aId, bId) {
    const pa = String(aId || '').split('-');
    const pb = String(bId || '').split('-');
    const ca = parseInt(pa[0], 10) || 0;
    const cb = parseInt(pb[0], 10) || 0;
    if (ca !== cb) return ca - cb;
    const ra = parseInt(pa[1], 10) || 0;
    const rb = parseInt(pb[1], 10) || 0;
    return ra - rb;
  }

  function baseUrl() {
    return String(config.dbUrl || '').replace(/\/+$/, '');
  }

  async function fetchJson(path) {
    const url = `${baseUrl()}/${path.replace(/^\/+/, '')}`;
    const resp = await fetch(url, { method: 'GET', cache: 'no-store' });
    if (!resp.ok) {
      throw new Error(`CampusAPI 讀取失敗 (${resp.status}): ${path}`);
    }
    return resp.json();
  }

  function readPersistedCache() {
    if (memCache) return memCache;
    const raw = safeStorageGet(config.cacheKey);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.office && typeof parsed.office === 'object') {
        memCache = parsed;
        return memCache;
      }
    } catch (e) {
      // 快取毀損時略過
    }
    return null;
  }

  function persistCache(data) {
    memCache = data;
    safeStorageSet(config.cacheKey, JSON.stringify(data));
  }

  // ==========================================
  // 鐘聲與即時上課狀態演算
  // ==========================================
  function getCurrentPeriodInfo(dateInput, customBellConfig) {
    const bell = normalizeBellConfig(customBellConfig || (memCache && memCache.bellConfig) || DEFAULT_BELL_CONFIG);
    const now = dateInput ? new Date(dateInput) : new Date();
    const dayOfWeek = now.getDay();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const clockStr = `${hh}:${mm}`;
    const timeNum = now.getHours() * 100 + now.getMinutes();
    const dayChar = ['日', '一', '二', '三', '四', '五', '六'][dayOfWeek];

    const result = {
      day: dayOfWeek,
      period: 0,
      text: `週${dayChar} ${clockStr} ｜ 下課 / 休息時間`,
      isHomeroomTime: false,
      isActiveClass: false
    };

    if (dayOfWeek === 0 || dayOfWeek === 6) {
      result.text = `週${dayChar} ${clockStr} ｜ 非上課日`;
      return result;
    }

    if (bell.homeroomEnabled) {
      const hs = bell.homeroomStart.split(':');
      const he = bell.homeroomEnd.split(':');
      const hStart = parseInt(hs[0], 10) * 100 + parseInt(hs[1], 10);
      const hEnd = parseInt(he[0], 10) * 100 + parseInt(he[1], 10);
      if (timeNum >= hStart && timeNum <= hEnd) {
        result.isHomeroomTime = true;
        result.isActiveClass = true;
        result.text = `週${dayChar} ${clockStr} ｜ 中午導師時間 (${bell.homeroomStart}–${bell.homeroomEnd})`;
        return result;
      }
    }

    for (let i = 0; i < bell.periods.length; i++) {
      const p = bell.periods[i];
      const s = p.start.split(':');
      const e = p.end.split(':');
      const startNum = parseInt(s[0], 10) * 100 + parseInt(s[1], 10);
      const endNum = parseInt(e[0], 10) * 100 + parseInt(e[1], 10);
      if (timeNum >= startNum && timeNum <= endNum) {
        result.period = p.period;
        result.isActiveClass = true;
        result.text = `週${dayChar} ${clockStr} ｜ 第 ${p.period} 節 (${p.start}–${p.end})`;
        break;
      }
    }

    return result;
  }

  function computeTeacherStatus(teacherObj, dateInput, customBellConfig) {
    const periodInfo = getCurrentPeriodInfo(dateInput, customBellConfig);
    if (!teacherObj || teacherObj.isPlaceholder || !teacherObj.name) {
      return { status: '', classLocation: '', periodInfo };
    }
    let status = '在位';
    let classLocation = '';
    const fs = teacherObj.fullSchedule || {};
    const todaySched = (periodInfo.day >= 1 && periodInfo.day <= 5) ? fs[String(periodInfo.day)] : null;

    if (periodInfo.isHomeroomTime && teacherObj.homeroomClass) {
      status = '導師時間';
      classLocation = teacherObj.homeroomClass;
    } else if (periodInfo.period > 0 && todaySched && todaySched[String(periodInfo.period)]) {
      status = '上課中';
      classLocation = todaySched[String(periodInfo.period)];
    }

    return { status, classLocation, periodInfo };
  }

  function computeClassroomStatus(roomObj, dateInput, customBellConfig) {
    const periodInfo = getCurrentPeriodInfo(dateInput, customBellConfig);
    if (!roomObj || !roomObj.className) {
      return { currentSubject: '', isFree: true, periodInfo };
    }
    let currentSubject = '空堂 / 無課';
    const fs = roomObj.fullSchedule || {};
    const todaySched = (periodInfo.day >= 1 && periodInfo.day <= 5) ? fs[String(periodInfo.day)] : null;

    if (periodInfo.period > 0 && todaySched) {
      currentSubject = todaySched[String(periodInfo.period)] || '空堂 / 自修';
    } else if (periodInfo.isHomeroomTime) {
      currentSubject = '導師時間';
    } else if (periodInfo.period === 0) {
      currentSubject = '下課時間';
    }

    const isFree = !currentSubject || currentSubject === '空堂 / 無課' || currentSubject === '空堂 / 自修' || currentSubject === '下課時間';
    return { currentSubject, isFree, periodInfo };
  }

  // ==========================================
  // 資料正規化輸出
  // ==========================================
  function buildNormalizedTeachers(rawData, options) {
    const opts = options || {};
    const includePlaceholders = Boolean(opts.includePlaceholders);
    const withLiveStatus = Boolean(opts.withLiveStatus);
    const filterOffice = opts.office ? String(opts.office).trim() : '';
    const officeMap = rawData.office || {};
    const order = getOrderedKeys(officeMap, rawData.officeOrder);
    const bell = rawData.bellConfig || DEFAULT_BELL_CONFIG;

    const list = [];
    order.forEach(officeName => {
      if (filterOffice && officeName !== filterOffice) return;
      toArray(officeMap[officeName]).forEach(s => {
        if (!s || typeof s !== 'object') return;
        const name = String(s.name || '').trim();
        const placeholder = isPlaceholderName(name);
        if (!includePlaceholders && placeholder) return;

        const seatId = String(s.id || '').trim();
        const ts = resolveSeatTitleSubject(s);
        const homeroomClass = String(s.homeroomClass || '').trim();
        const item = {
          name,
          office: officeName,
          seatId,
          id: seatId,
          ext: String(s.ext || '').trim(),
          title: ts.title,
          subject: ts.subject,
          dept: [ts.title, ts.subject].filter(Boolean).join(' / ') || String(s.dept || '').trim(),
          homeroomClass,
          extraInfo: normalizeExtraInfo(s.extraInfo),
          fullSchedule: normalizeSchedule(s.fullSchedule),
          isPlaceholder: placeholder
        };

        if (withLiveStatus) {
          const st = computeTeacherStatus(item, opts.date, bell);
          item.status = st.status;
          item.classLocation = st.classLocation;
        }
        list.push(item);
      });
    });

    if (opts.sortBy === 'seat') {
      list.sort((a, b) => compareSeatId(a.seatId, b.seatId));
    } else if (opts.sortBy !== 'none') {
      list.sort((a, b) => a.name.localeCompare(b.name, 'zh-TW', { collation: 'stroke' }));
    }
    return list;
  }

  function buildNormalizedClassrooms(rawData, options) {
    const opts = options || {};
    const includeEmpty = Boolean(opts.includeEmpty);
    const withLiveStatus = Boolean(opts.withLiveStatus);
    const filterBuilding = opts.building ? String(opts.building).trim() : '';
    const roomMap = rawData.classroom || {};
    const order = getOrderedKeys(roomMap, rawData.classroomOrder);
    const bell = rawData.bellConfig || DEFAULT_BELL_CONFIG;

    const list = [];
    order.forEach(building => {
      if (filterBuilding && building !== filterBuilding) return;
      toArray(roomMap[building]).forEach(r => {
        if (!r || typeof r !== 'object') return;
        const className = String(r.className || '').trim();
        if (!includeEmpty && !className) return;

        const roomId = String(r.id || '').trim();
        const item = {
          building,
          roomId,
          id: roomId,
          className,
          teacher: String(r.teacher || '').trim(),
          ext: String(r.ext || '').trim(),
          note: String(r.note || '').trim(),
          extraInfo: normalizeExtraInfo(r.extraInfo),
          fullSchedule: normalizeSchedule(r.fullSchedule)
        };

        if (withLiveStatus) {
          const st = computeClassroomStatus(item, opts.date, bell);
          item.currentSubject = st.currentSubject;
          item.isFree = st.isFree;
        }
        list.push(item);
      });
    });

    if (opts.sortBy !== 'none') {
      list.sort((a, b) => a.className.localeCompare(b.className, 'zh-TW'));
    }
    return list;
  }

  // ==========================================
  // 資料載入與版本比對快取
  // ==========================================
  async function load(options) {
    const opts = options || {};
    const forceRefresh = Boolean(opts.forceRefresh);
    const needClassrooms = Boolean(opts.includeClassrooms);

    const existing = readPersistedCache();
    const nowMs = Date.now();

    // 若快取完整且尚未超過短時節流視窗，直接返回記憶體資料
    if (
      !forceRefresh &&
      existing &&
      (!needClassrooms || existing.hasClassrooms) &&
      existing.checkedAt &&
      (nowMs - existing.checkedAt < config.versionCheckTtlMs)
    ) {
      return existing;
    }

    // 合併同時發起的並發請求
    if (inFlightLoad && !forceRefresh) {
      const res = await inFlightLoad;
      if (!needClassrooms || res.hasClassrooms) return res;
    }

    const task = (async () => {
      try {
        const remoteUpdatedAt = await fetchJson('public_campus/updatedAt.json');

        // 版本一致且符合是否需要班級資料的條件 -> 免下載整包
        if (
          !forceRefresh &&
          existing &&
          existing.updatedAt === remoteUpdatedAt &&
          (!needClassrooms || existing.hasClassrooms)
        ) {
          existing.checkedAt = Date.now();
          persistCache(existing);
          return existing;
        }

        let nextData;
        if (needClassrooms) {
          const full = await fetchJson('public_campus.json');
          nextData = {
            updatedAt: (full && full.updatedAt) || remoteUpdatedAt || '',
            hasClassrooms: true,
            office: (full && full.office) || {},
            officeOrder: toArray(full && full.officeOrder),
            classroom: (full && full.classroom) || {},
            classroomOrder: toArray(full && full.classroomOrder),
            bellConfig: normalizeBellConfig(full && full.bellConfig),
            checkedAt: Date.now()
          };
        } else {
          // 僅抓取教師查詢所需的 3 個節點，省去班級課表傳輸量
          const [office, officeOrder, bellCfg] = await Promise.all([
            fetchJson('public_campus/office.json'),
            fetchJson('public_campus/officeOrder.json'),
            fetchJson('public_campus/bellConfig.json')
          ]);
          nextData = {
            updatedAt: remoteUpdatedAt || '',
            hasClassrooms: false,
            office: office || {},
            officeOrder: toArray(officeOrder),
            classroom: {},
            classroomOrder: [],
            bellConfig: normalizeBellConfig(bellCfg),
            checkedAt: Date.now()
          };
        }

        persistCache(nextData);
        return nextData;
      } catch (err) {
        // 網路異常時若有舊快取則自動降級回傳，避免外部系統白屏
        if (existing && (!needClassrooms || existing.hasClassrooms)) {
          return existing;
        }
        throw err;
      } finally {
        inFlightLoad = null;
      }
    })();

    inFlightLoad = task;
    return task;
  }

  // ==========================================
  // 公開 API 方法
  // ==========================================
  const CampusAPI = {
    VERSION,

    /**
     * 自訂設定（選用）
     * @param {{ dbUrl?: string, cacheKey?: string, placeholderNames?: string[], versionCheckTtlMs?: number }} opts
     */
    configure(opts) {
      if (!opts || typeof opts !== 'object') return CampusAPI;
      if (opts.dbUrl) config.dbUrl = String(opts.dbUrl);
      if (opts.cacheKey) config.cacheKey = String(opts.cacheKey);
      if (Array.isArray(opts.placeholderNames)) config.placeholderNames = opts.placeholderNames.slice();
      if (typeof opts.versionCheckTtlMs === 'number' && opts.versionCheckTtlMs >= 0) {
        config.versionCheckTtlMs = opts.versionCheckTtlMs;
      }
      return CampusAPI;
    },

    /** 清除記憶體與 localStorage 快取 */
    clearCache() {
      memCache = null;
      inFlightLoad = null;
      safeStorageRemove(config.cacheKey);
    },

    /** 載入原始資料並回傳（內建 updatedAt 版本檢查快取） */
    load,

    /** 取得處室分頁名稱陣列（依本系統排序） */
    async getOffices(options) {
      const data = await load(options);
      return getOrderedKeys(data.office, data.officeOrder);
    },

    /**
     * 取得全校教師陣列（預設排除空位與「無座位／電腦桌／預」，依姓氏筆畫排序）
     * @param {{ office?: string, includePlaceholders?: boolean, withLiveStatus?: boolean, date?: Date|string|number, sortBy?: 'stroke'|'seat'|'none', forceRefresh?: boolean }} options
     */
    async getTeachers(options) {
      const data = await load(options);
      return buildNormalizedTeachers(data, options);
    },

    /** 取得指定處室的教師陣列（預設依座位編號排序） */
    async getTeachersByOffice(officeName, options) {
      const opts = Object.assign({ sortBy: 'seat' }, options, { office: officeName });
      return CampusAPI.getTeachers(opts);
    },

    /** 依精確姓名取得單一教師卡片資料（找不到回傳 null） */
    async getTeacherByName(name, options) {
      const target = String(name || '').trim();
      if (!target) return null;
      const list = await CampusAPI.getTeachers(Object.assign({}, options, { sortBy: 'none' }));
      return list.find(t => t.name === target) || null;
    },

    /**
     * 智慧搜尋教師（支援姓氏前綴優先、姓名包含、處室、座號、分機、職稱、科別、導師班級、擴充欄位）
     */
    async findTeachers(query, options) {
      const q = String(query || '').trim();
      const list = await CampusAPI.getTeachers(options);
      if (!q) return list;

      const kw = q.toLowerCase();
      const starts = [];
      const includes = [];
      const others = [];

      list.forEach(t => {
        const ln = t.name.toLowerCase();
        if (ln.startsWith(kw)) {
          starts.push(t);
        } else if (ln.includes(kw)) {
          includes.push(t);
        } else {
          const hit = (
            t.office.toLowerCase().includes(kw) ||
            t.seatId.toLowerCase().includes(kw) ||
            t.ext.toLowerCase().includes(kw) ||
            t.title.toLowerCase().includes(kw) ||
            t.subject.toLowerCase().includes(kw) ||
            t.dept.toLowerCase().includes(kw) ||
            t.homeroomClass.toLowerCase().includes(kw) ||
            t.extraInfo.some(e => e.label.toLowerCase().includes(kw) || e.value.toLowerCase().includes(kw))
          );
          if (hit) others.push(t);
        }
      });

      return starts.concat(includes, others);
    },

    /** 取得大樓棟別名稱陣列 */
    async getBuildings(options) {
      const data = await load(Object.assign({}, options, { includeClassrooms: true }));
      return getOrderedKeys(data.classroom, data.classroomOrder);
    },

    /** 取得全校班級／教室陣列 */
    async getClassrooms(options) {
      const data = await load(Object.assign({}, options, { includeClassrooms: true }));
      return buildNormalizedClassrooms(data, options);
    },

    /** 依班級／教室名稱查詢單一教室卡片（例如 '923'） */
    async getClassroomByName(className, options) {
      const target = String(className || '').trim();
      if (!target) return null;
      const list = await CampusAPI.getClassrooms(Object.assign({}, options, { sortBy: 'none' }));
      return list.find(r => r.className === target) || null;
    },

    /** 取得目前作息節次資訊（同步；若已載入資料則自動套用雲端 bellConfig） */
    getCurrentPeriodInfo(dateInput) {
      return getCurrentPeriodInfo(dateInput);
    },

    /** 計算指定教師物件在當下（或指定時間）的在位／上課／導師時間狀態（同步） */
    computeTeacherStatus(teacherObj, dateInput) {
      return computeTeacherStatus(teacherObj, dateInput);
    },

    /** 計算指定教室物件在當下（或指定時間）的課程狀態（同步） */
    computeClassroomStatus(roomObj, dateInput) {
      return computeClassroomStatus(roomObj, dateInput);
    }
  };

  return CampusAPI;
});
