/**
 * Weekly Dinner & Grocery Planner - Main Application Core Logic
 */

import { cloudDb } from './cloudDb.js';

// Default Stores Configuration
const DEFAULT_STORES = [
  { id: 'aeon', name: 'イオン', color: '#9333ea', cssClass: 'tag-aeon' },
  { id: 'life', name: 'ライフ', color: '#16a34a', cssClass: 'tag-life' },
  { id: 'gyomu', name: '業務スーパー', color: '#d97706', cssClass: 'tag-gyomu' },
  { id: 'kaldi', name: 'カルディ', color: '#0284c7', cssClass: 'tag-kaldi' },
  { id: 'butcher', name: '近所の肉屋', color: '#e11d48', cssClass: 'tag-butcher' },
  { id: 'greengrocer', name: '八百屋', color: '#65a30d', cssClass: 'tag-greengrocer' },
  { id: 'other', name: 'その他', color: '#64748b', cssClass: 'tag-other' },
];

// Days of the week base definition
const DAYS_OF_WEEK_BASE = [
  { key: 'mon', label: '月曜日', short: '月' },
  { key: 'tue', label: '火曜日', short: '火' },
  { key: 'wed', label: '水曜日', short: '水' },
  { key: 'thu', label: '木曜日', short: '木' },
  { key: 'fri', label: '金曜日', short: '金' },
  { key: 'sat', label: '土曜日', short: '土' },
  { key: 'sun', label: '日曜日', short: '日' },
];

const DAY_KEY_TO_JS_DAY = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6
};

const COLOR_VISION_MODES = {
  standard: { label: '標準（C型・パステルテーマ）', themeColor: '#ff4d6d' },
  protan: { label: 'P型（1型色覚）', themeColor: '#0072b2' },
  deutan: { label: 'D型（2型色覚）', themeColor: '#0072b2' },
  tritan: { label: 'T型（3型色覚）', themeColor: '#c81e4a' },
  monochrome: { label: 'A型 / 高コントラスト', themeColor: '#111827' },
};

function applyColorVisionMode(mode) {
  const validMode = Object.prototype.hasOwnProperty.call(COLOR_VISION_MODES, mode) ? mode : 'standard';
  document.documentElement.setAttribute('data-color-vision', validMode);
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  if (themeMeta) {
    themeMeta.setAttribute('content', COLOR_VISION_MODES[validMode].themeColor);
  }
  return validMode;
}

function formatDateToISO(d) {
  const target = (d instanceof Date && !isNaN(d)) ? d : new Date();
  const year = target.getFullYear();
  const month = String(target.getMonth() + 1).padStart(2, '0');
  const day = String(target.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Fix legacy UTC-shifted week keys (1 day earlier in JST from older toISOString() code)
 * so existing saved/cloud weeks align seamlessly with the local startDayOfWeek key.
 */
function normalizeWeekKey(weekKey, startDayKey = 'mon') {
  if (!weekKey || typeof weekKey !== 'string') return weekKey;
  const parsed = parseISODate(weekKey);
  if (isNaN(parsed)) return weekKey;
  const targetStartNum = DAY_KEY_TO_JS_DAY[startDayKey] !== undefined ? DAY_KEY_TO_JS_DAY[startDayKey] : 1;
  if (parsed.getDay() === targetStartNum) {
    return formatDateToISO(parsed);
  }
  const nextDay = new Date(parsed);
  nextDay.setDate(nextDay.getDate() + 1);
  if (nextDay.getDay() === targetStartNum) {
    return formatDateToISO(nextDay);
  }
  return formatDateToISO(parsed);
}

function planHasContent(plan) {
  if (!plan || !plan.days || typeof plan.days !== 'object') return false;
  return Object.values(plan.days).some((dayRaw) => {
    const day = normalizeDayData(dayRaw);
    return day.dishes.some((dish) =>
      (dish.title && dish.title.trim() !== '') ||
      (dish.memo && dish.memo.trim() !== '') ||
      (Array.isArray(dish.ingredients) && dish.ingredients.length > 0)
    );
  });
}

function planHasNamedDish(plan) {
  if (!plan || !plan.days || typeof plan.days !== 'object') return false;
  return Object.values(plan.days).some((dayRaw) => {
    const day = normalizeDayData(dayRaw);
    return day.dishes.some((dish) => dish.title && dish.title.trim() !== '');
  });
}

/**
 * Normalize dish/item names for reliable deduplication and fuzzy autocomplete search.
 */
function normalizeLookupName(str) {
  if (!str || typeof str !== 'string') return '';
  return str
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function toHiragana(str) {
  return normalizeLookupName(str).replace(/[\u30A1-\u30F6]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0x60)
  );
}

/**
 * Deterministic Firestore-safe map key (never contains '.', '/', '~', '*', '[', ']').
 */
function makeCatalogKey(rawName) {
  const norm = normalizeLookupName(rawName);
  if (!norm) return '';
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < norm.length; i++) {
    const c = norm.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (c + i);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `k_${h1.toString(36)}_${h2.toString(36)}`;
}

function diffDaysFromToday(isoDateStr) {
  if (!isoDateStr || typeof isoDateStr !== 'string') return 999;
  const target = parseISODate(isoDateStr);
  if (isNaN(target)) return 999;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diffMs = today.getTime() - target.getTime();
  return Math.max(0, Math.floor(diffMs / 86400000));
}

function parseISODate(isoStr) {
  if (!isoStr || typeof isoStr !== 'string') return new Date();
  const parts = isoStr.split('-').map(Number);
  if (parts.length < 3 || isNaN(parts[0])) return new Date();
  return new Date(parts[0], parts[1] - 1, parts[2], 0, 0, 0, 0);
}

function getWeekStartDate(baseDate = new Date(), startDayKey = 'mon') {
  const date = (typeof baseDate === 'string') ? parseISODate(baseDate) : new Date(baseDate);
  date.setHours(0, 0, 0, 0);
  const currentDayNum = date.getDay();
  const targetStartNum = DAY_KEY_TO_JS_DAY[startDayKey] !== undefined ? DAY_KEY_TO_JS_DAY[startDayKey] : 1;

  let diff = currentDayNum - targetStartNum;
  if (diff < 0) {
    diff += 7;
  }
  date.setDate(date.getDate() - diff);
  return date;
}

function getDayDateInWeek(weekStartDate, dayKey) {
  const startNum = weekStartDate.getDay();
  const targetNum = DAY_KEY_TO_JS_DAY[dayKey] !== undefined ? DAY_KEY_TO_JS_DAY[dayKey] : 1;
  let offset = targetNum - startNum;
  if (offset < 0) {
    offset += 7;
  }
  const d = new Date(weekStartDate);
  d.setDate(d.getDate() + offset);
  return d;
}

function getOrderedDaysOfWeek() {
  const startKey = (state && state.startDayOfWeek) ? state.startDayOfWeek : 'mon';
  const startIndex = DAYS_OF_WEEK_BASE.findIndex(d => d.key === startKey);
  if (startIndex === -1 || startIndex === 0) return DAYS_OF_WEEK_BASE;
  return [
    ...DAYS_OF_WEEK_BASE.slice(startIndex),
    ...DAYS_OF_WEEK_BASE.slice(0, startIndex)
  ];
}

function sanitizeWeeklyPlan(plan) {
  let validPlan = plan;
  if (!validPlan || typeof validPlan !== 'object') {
    validPlan = JSON.parse(JSON.stringify(DEFAULT_WEEKLY_PLAN));
  }
  if (!validPlan.startDate) {
    validPlan.startDate = formatDateToISO(getWeekStartDate(new Date(), (state && state.startDayOfWeek) ? state.startDayOfWeek : 'mon'));
  }
  if (!validPlan.days || typeof validPlan.days !== 'object') {
    validPlan.days = JSON.parse(JSON.stringify(DEFAULT_WEEKLY_PLAN.days));
  }

  const requiredKeys = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  requiredKeys.forEach(key => {
    if (!validPlan.days[key]) {
      validPlan.days[key] = {
        dishes: [{
          id: 'dish_' + Date.now() + Math.random().toString(36).substr(2, 4),
          title: '',
          rating: 5,
          memo: '',
          ingredients: []
        }]
      };
    }
  });
  return validPlan;
}

function normalizeDayData(dayData) {
  if (!dayData || typeof dayData !== 'object') {
    return { dishes: [{ id: 'dish_' + Date.now(), title: '', rating: 5, memo: '', ingredients: [] }] };
  }

  let dishes = [];
  if (dayData.dishes && Array.isArray(dayData.dishes) && dayData.dishes.length > 0) {
    dishes = dayData.dishes;
  } else {
    const oldDishTitle = typeof dayData.dish === 'string' ? dayData.dish : '';
    const oldRating = typeof dayData.rating === 'number' ? dayData.rating : 5;
    const oldMemo = typeof dayData.memo === 'string' ? dayData.memo : '';
    let oldIngredients = [];
    if (Array.isArray(dayData.ingredients)) {
      oldIngredients = dayData.ingredients;
    } else if (typeof dayData.ingredients === 'string' && dayData.ingredients.trim() !== '') {
      oldIngredients = dayData.ingredients.split(',').map((name, idx) => ({
        id: 'ing_legacy_' + idx,
        name: name.trim(),
        storeId: 'other',
        checked: false
      }));
    }

    dishes = [{
      id: 'dish_single_legacy',
      title: oldDishTitle,
      rating: oldRating,
      memo: oldMemo,
      ingredients: oldIngredients
    }];
  }

  const sanitizedDishes = dishes.map((dish, dIdx) => {
    if (!dish || typeof dish !== 'object') {
      return { id: 'dish_legacy_' + dIdx, title: '', rating: 5, memo: '', ingredients: [] };
    }
    const safeDish = {
      id: dish.id || ('dish_legacy_' + dIdx),
      title: typeof dish.title === 'string' ? dish.title : '',
      rating: typeof dish.rating === 'number' ? dish.rating : 5,
      memo: typeof dish.memo === 'string' ? dish.memo : '',
      ingredients: []
    };

    if (Array.isArray(dish.ingredients)) {
      safeDish.ingredients = dish.ingredients.filter(ing => ing && typeof ing === 'object').map((ing, iIdx) => ({
        id: ing.id || ('ing_' + (safeDish.id || 'dish') + '_' + iIdx),
        name: typeof ing.name === 'string' ? ing.name : String(ing || ''),
        storeId: typeof ing.storeId === 'string' ? ing.storeId : 'other',
        checked: Boolean(ing.checked),
        order: typeof ing.order === 'number' ? ing.order : undefined
      }));
    } else if (typeof dish.ingredients === 'string' && dish.ingredients.trim() !== '') {
      safeDish.ingredients = dish.ingredients.split(',').map((name, iIdx) => ({
        id: 'ing_' + (safeDish.id || 'dish') + '_' + iIdx,
        name: name.trim(),
        storeId: 'other',
        checked: false,
        order: undefined
      }));
    }

    return safeDish;
  });

  return { dishes: sanitizedDishes };
}

function getSortedStoresByUsage() {
  if (!state || !state.stores) return [];
  const counts = {};
  state.stores.forEach(s => counts[s.id] = 0);

  if (state.currentPlan && state.currentPlan.days) {
    Object.values(state.currentPlan.days).forEach(dayRaw => {
      const day = normalizeDayData(dayRaw);
      if (day && day.dishes) {
        day.dishes.forEach(dish => {
          if (dish.ingredients) {
            dish.ingredients.forEach(ing => {
              if (ing.storeId) {
                counts[ing.storeId] = (counts[ing.storeId] || 0) + 1;
              }
            });
          }
        });
      }
    });
  }

  if (state.extraShoppingItems && Array.isArray(state.extraShoppingItems)) {
    state.extraShoppingItems.forEach(item => {
      if (item.storeId) {
        counts[item.storeId] = (counts[item.storeId] || 0) + 1;
      }
    });
  }

  return [...state.stores].sort((a, b) => (counts[b.id] || 0) - (counts[a.id] || 0));
}

// Default Initial Sample Data
const DEFAULT_WEEKLY_PLAN = {
  id: 'current',
  startDate: formatDateToISO(getWeekStartDate(new Date())),
  days: {
    mon: {
      dish: '特製ハンバーグ & ガルニ',
      memo: '奥さん特製和風おろしソース！子供も大好きなメニュー',
      rating: 5,
      ingredients: [
        { id: 'i1', name: '合い挽き肉 400g', storeId: 'butcher', checked: false },
        { id: 'i2', name: '玉ねぎ 2個', storeId: 'greengrocer', checked: false },
        { id: 'i3', name: '大根 1/2本', storeId: 'greengrocer', checked: false },
        { id: 'i4', name: 'パン粉', storeId: 'life', checked: false },
      ]
    },
    tue: {
      dish: '鮭の塩焼き & 具だくさん豚汁',
      memo: 'ヘルシー和食の日。ごぼうと豚肉たっぷりで栄養満点',
      rating: 4,
      ingredients: [
        { id: 'i5', name: '生サーモン切身 4切れ', storeId: 'aeon', checked: false },
        { id: 'i6', name: '豚コマ肉 200g', storeId: 'butcher', checked: false },
        { id: 'i7', name: 'ごぼう 1本', storeId: 'greengrocer', checked: false },
        { id: 'i8', name: 'こんにゃく', storeId: 'gyomu', checked: false },
      ]
    },
    wed: {
      dish: '本格キーマカレー & ナン',
      memo: 'スパイスを効かせて食欲UP！カルディのスパイス使用',
      rating: 5,
      ingredients: [
        { id: 'i9', name: '豚ひき肉 300g', storeId: 'butcher', checked: false },
        { id: 'i10', name: 'カレールー & スパイス', storeId: 'kaldi', checked: false },
        { id: 'i11', name: '冷凍ナン', storeId: 'gyomu', checked: false },
      ]
    },
    thu: {
      dish: '鶏肉と彩り野菜の黒酢あん炒め',
      memo: '酸味がきいてさっぱり美味しいディナー',
      rating: 4,
      ingredients: [
        { id: 'i12', name: '鶏もも肉 2枚', storeId: 'aeon', checked: false },
        { id: 'i13', name: 'パプリカ (赤・黄)', storeId: 'greengrocer', checked: false },
        { id: 'i14', name: 'ナス 3本', storeId: 'greengrocer', checked: false },
        { id: 'i15', name: '黒酢', storeId: 'life', checked: false },
      ]
    },
    fri: {
      dish: '海鮮チヂミ & 旨辛キムチ鍋',
      memo: '金曜夜は韓国風料理でパッと賑やかに！ビールと最高',
      rating: 5,
      ingredients: [
        { id: 'i16', name: 'シーフードミックス', storeId: 'gyomu', checked: false },
        { id: 'i17', name: '白菜キムチ', storeId: 'aeon', checked: false },
        { id: 'i18', name: 'ニラ 1束', storeId: 'greengrocer', checked: false },
        { id: 'i19', name: '豆腐 2パック', storeId: 'life', checked: false },
      ]
    },
    sat: {
      dish: '自家製手打ち風パスタ & シーザーサラダ',
      memo: '休日だからちょっと凝ったオリーブオイル系パスタ',
      rating: 5,
      ingredients: [
        { id: 'i20', name: '生パスタ麺', storeId: 'kaldi', checked: false },
        { id: 'i21', name: '生ハム', storeId: 'kaldi', checked: false },
        { id: 'i22', name: '粉チーズ & ドレッシング', storeId: 'aeon', checked: false },
        { id: 'i23', name: 'ロメインレタス', storeId: 'greengrocer', checked: false },
      ]
    },
    sun: {
      dish: '黒毛和牛の贅沢すき焼き',
      memo: '1週間の締めくくり！家族みんなで鍋を囲む時間',
      rating: 5,
      ingredients: [
        { id: 'i24', name: 'すき焼き用牛肉 600g', storeId: 'butcher', checked: false },
        { id: 'i25', name: '長ネギ 2本', storeId: 'greengrocer', checked: false },
        { id: 'i26', name: '焼き豆腐', storeId: 'life', checked: false },
        { id: 'i27', name: 'しらたき', storeId: 'gyomu', checked: false },
        { id: 'i28', name: '卵 1パック', storeId: 'aeon', checked: false },
      ]
    }
  }
};

// App State Management
class AppState {
  constructor() {
    this.stores = (Array.isArray(JSON.parse(localStorage.getItem('stores'))) && JSON.parse(localStorage.getItem('stores')).length > 0)
      ? JSON.parse(localStorage.getItem('stores'))
      : DEFAULT_STORES;
    this.startDayOfWeek = localStorage.getItem('week_start_day') || 'mon';

    // Selected week start date (YYYY-MM-DD, local timezone)
    const todayWeekStart = formatDateToISO(getWeekStartDate(new Date(), this.startDayOfWeek));
    const savedSelectedWeek = localStorage.getItem('selected_week_start_date');
    this.selectedWeekStartDate = savedSelectedWeek
      ? normalizeWeekKey(savedSelectedWeek, this.startDayOfWeek)
      : todayWeekStart;

    this.plansByWeek = {};
    try {
      const savedPlans = JSON.parse(localStorage.getItem('plans_by_week'));
      if (savedPlans && typeof savedPlans === 'object') {
        Object.keys(savedPlans).forEach((rawKey) => {
          const normalizedKey = normalizeWeekKey(rawKey, this.startDayOfWeek);
          const candidate = sanitizeWeeklyPlan({
            ...savedPlans[rawKey],
            startDate: normalizedKey
          });
          if (!this.plansByWeek[normalizedKey] || (!planHasContent(this.plansByWeek[normalizedKey]) && planHasContent(candidate))) {
            this.plansByWeek[normalizedKey] = candidate;
          }
        });
      }
    } catch (e) {}

    // Migration fallback for single current_plan
    const savedCurrent = JSON.parse(localStorage.getItem('current_plan'));
    if (savedCurrent) {
      const sanitized = sanitizeWeeklyPlan(savedCurrent);
      const planStart = normalizeWeekKey(sanitized.startDate || todayWeekStart, this.startDayOfWeek);
      sanitized.startDate = planStart;
      if (!this.plansByWeek[planStart]) {
        this.plansByWeek[planStart] = sanitized;
      }
    }

    this.ensureWeekPlan(this.selectedWeekStartDate);

    this.history = Array.isArray(JSON.parse(localStorage.getItem('history_plans')))
      ? JSON.parse(localStorage.getItem('history_plans'))
      : [];
    this.extraShoppingItems = Array.isArray(JSON.parse(localStorage.getItem('extra_shopping_items')))
      ? JSON.parse(localStorage.getItem('extra_shopping_items'))
      : [];
    this.backupHistory = Array.isArray(JSON.parse(localStorage.getItem('backup_files_history')))
      ? JSON.parse(localStorage.getItem('backup_files_history'))
      : [];
    this.dishCatalog = {};
    try {
      const savedDishCat = JSON.parse(localStorage.getItem('dish_catalog'));
      if (savedDishCat && typeof savedDishCat === 'object' && !Array.isArray(savedDishCat)) {
        this.dishCatalog = savedDishCat;
      }
    } catch (e) {}
    this.itemCatalog = {};
    try {
      const savedItemCat = JSON.parse(localStorage.getItem('item_catalog'));
      if (savedItemCat && typeof savedItemCat === 'object' && !Array.isArray(savedItemCat)) {
        this.itemCatalog = savedItemCat;
      }
    } catch (e) {}

    this.activeTab = 'planner'; // planner, shopping, history, settings
    this.activeHistorySubtab = 'archive'; // archive, ranking, suggestions, catalog
    this.rankingSortBy = 'count'; // count, recent, rating
    this.catalogSortBy = 'recent'; // recent, count, rating, title
    this.catalogSearchQuery = '';
    this.editingCatalogKey = null;
    this.editingCatalogRating = 5;
    this.editingCatalogIngredients = [];
    this.geminiApiKey = localStorage.getItem('gemini_api_key') || '';
    this.geminiSeasonalDish = null;
    this.geminiLoading = false;
    this.geminiError = '';
    this.geminiRecentTitles = [];
    this.geminiResolvedModel = localStorage.getItem('gemini_resolved_model') || '';
    this.geminiProgressPercent = 0;
    this.geminiProgressText = '';
    this.geminiElapsedSec = 0;
    this.geminiAbortController = null;
    this.rankingSearchQuery = '';
    this.suggestionMinDays = 14;
    this.suggestionsCollapsed = localStorage.getItem('suggestions_collapsed') === 'true';
    this.suggestionShuffleOffset = 0;

    this.shoppingFilterStore = 'all';
    this.editingDayKey = null;
    this.editingSourceDayKey = null;
    this.editingDayData = null;
    this.colorVisionMode = localStorage.getItem('color_vision_mode') || 'standard';
    this.debugMode = localStorage.getItem('gdrive_debug_mode') === 'true';
    this.lastDebugData = null;

    // Seed local autocomplete catalog from existing plans, history, and extra items
    this.seedCatalogFromExistingData();
  }

  seedCatalogFromExistingData() {
    const todayStr = formatDateToISO(new Date());

    // 1. Seed from all saved weeks
    Object.keys(this.plansByWeek || {}).forEach((weekKey) => {
      const plan = this.plansByWeek[weekKey];
      if (!plan || !plan.days) return;
      const weekStart = parseISODate(plan.startDate || weekKey);
      Object.keys(plan.days).forEach((dayKey) => {
        const dayDateStr = formatDateToISO(getDayDateInWeek(weekStart, dayKey));
        const dayData = normalizeDayData(plan.days[dayKey]);
        dayData.dishes.forEach((dish) => {
          this._upsertDishCatalogLocal(dish, dayDateStr, false);
          (dish.ingredients || []).forEach((ing) => {
            this._upsertItemCatalogLocal(ing.name, ing.storeId, 'ingredient', dayDateStr, false);
          });
        });
      });
    });

    // 2. Seed from history archives
    (this.history || []).forEach((hist) => {
      if (!hist || !hist.plan || !hist.plan.days) return;
      const weekStart = parseISODate(hist.startDate || hist.plan.startDate || todayStr);
      Object.keys(hist.plan.days).forEach((dayKey) => {
        const dayDateStr = formatDateToISO(getDayDateInWeek(weekStart, dayKey));
        const dayData = normalizeDayData(hist.plan.days[dayKey]);
        dayData.dishes.forEach((dish) => {
          this._upsertDishCatalogLocal(dish, dayDateStr, false);
          (dish.ingredients || []).forEach((ing) => {
            this._upsertItemCatalogLocal(ing.name, ing.storeId, 'ingredient', dayDateStr, false);
          });
        });
      });
    });

    // 3. Seed from current extra shopping items
    (this.extraShoppingItems || []).forEach((item) => {
      this._upsertItemCatalogLocal(item.name, item.storeId, 'extra', todayStr, false);
    });
  }

  _upsertDishCatalogLocal(dish, dateStr, incrementCount = true) {
    if (!dish || typeof dish.title !== 'string') return null;
    const title = dish.title.trim();
    if (!title) return null;
    const key = makeCatalogKey(title);
    if (!key) return null;

    const existing = this.dishCatalog[key];
    // Do not resurrect manually deleted dishes during automatic seeding
    if (existing && existing.deleted && !incrementCount) {
      return null;
    }

    const cleanIngredients = Array.isArray(dish.ingredients)
      ? dish.ingredients
          .filter((i) => i && typeof i.name === 'string' && i.name.trim() !== '')
          .map((i) => ({ name: i.name.trim(), storeId: i.storeId || 'other' }))
      : [];

    const existingDate = existing && existing.lastUsedAt ? existing.lastUsedAt : '';
    const isNewerOrSame = !existingDate || !dateStr || dateStr >= existingDate;
    const preserveManualEdits = Boolean(existing && existing.editedManually && !incrementCount);

    const updated = {
      key,
      title: preserveManualEdits ? existing.title : (isNewerOrSame ? title : existing.title),
      normalizedTitle: normalizeLookupName(preserveManualEdits ? existing.title : title),
      lastMemo: preserveManualEdits
        ? (existing.lastMemo || '')
        : (isNewerOrSame && dish.memo ? String(dish.memo).trim() : (existing ? existing.lastMemo || '' : '')),
      lastRating: preserveManualEdits
        ? (typeof existing.lastRating === 'number' ? existing.lastRating : 5)
        : (isNewerOrSame && typeof dish.rating === 'number' ? dish.rating : (existing ? existing.lastRating || 5 : 5)),
      lastIngredients: preserveManualEdits
        ? (Array.isArray(existing.lastIngredients) ? existing.lastIngredients : cleanIngredients)
        : ((isNewerOrSame && cleanIngredients.length > 0)
            ? cleanIngredients
            : (existing && Array.isArray(existing.lastIngredients) ? existing.lastIngredients : cleanIngredients)),
      count: existing ? (incrementCount ? (existing.count || 1) + 1 : Math.max(1, existing.count || 1)) : 1,
      lastUsedAt: isNewerOrSame ? (dateStr || formatDateToISO(new Date())) : existingDate,
      deleted: false,
      editedManually: existing ? Boolean(existing.editedManually) : false,
      updatedAt: existing && existing.updatedAt ? existing.updatedAt : new Date().toISOString()
    };

    this.dishCatalog[key] = updated;
    return updated;
  }

  /**
   * Create or update a dish entry directly from the Dish DB management UI.
   */
  upsertCatalogDishManual({ originalKey = null, title, rating = 5, memo = '', ingredients = [] }) {
    const cleanTitle = typeof title === 'string' ? title.trim() : '';
    if (!cleanTitle) return null;
    const newKey = makeCatalogKey(cleanTitle);
    if (!newKey) return null;

    const nowIso = new Date().toISOString();
    const todayStr = formatDateToISO(new Date());
    const cleanIngredients = Array.isArray(ingredients)
      ? ingredients
          .filter((i) => i && typeof i.name === 'string' && i.name.trim() !== '')
          .map((i) => ({ name: i.name.trim(), storeId: i.storeId || 'other' }))
      : [];

    const changedEntries = {};
    const oldEntry = originalKey ? this.dishCatalog[originalKey] : null;
    if (originalKey && originalKey !== newKey && oldEntry) {
      const deletedOld = {
        ...oldEntry,
        deleted: true,
        deletedAt: nowIso,
        updatedAt: nowIso
      };
      this.dishCatalog[originalKey] = deletedOld;
      changedEntries[originalKey] = deletedOld;
    }

    const existingTarget = this.dishCatalog[newKey];
    const baseEntry = existingTarget && !existingTarget.deleted ? existingTarget : oldEntry;
    const updated = {
      key: newKey,
      title: cleanTitle,
      normalizedTitle: normalizeLookupName(cleanTitle),
      lastMemo: typeof memo === 'string' ? memo.trim() : '',
      lastRating: typeof rating === 'number' ? Math.min(5, Math.max(1, rating)) : 5,
      lastIngredients: cleanIngredients,
      count: baseEntry ? Math.max(1, baseEntry.count || 1) : 1,
      lastUsedAt: (baseEntry && baseEntry.lastUsedAt) ? baseEntry.lastUsedAt : todayStr,
      deleted: false,
      editedManually: true,
      updatedAt: nowIso
    };

    this.dishCatalog[newKey] = updated;
    changedEntries[newKey] = updated;

    // Also register ingredients in itemCatalog for autocomplete
    const changedItems = {};
    cleanIngredients.forEach((ing) => {
      const catItem = this._upsertItemCatalogLocal(ing.name, ing.storeId, 'ingredient', todayStr, false);
      if (catItem) changedItems[catItem.key] = catItem;
    });

    this.saveLocal(true);

    if (typeof cloudDb !== 'undefined' && cloudDb.isSignedIn()) {
      cloudDb.mergeDishCatalogEntries(changedEntries).catch((err) => {
        console.warn('Dish catalog manual upsert sync error:', err);
      });
      if (Object.keys(changedItems).length > 0) {
        cloudDb.mergeItemCatalogEntries(changedItems).catch((err) => {
          console.warn('Item catalog sync error:', err);
        });
      }
    }

    return updated;
  }

  /**
   * Soft-delete a dish entry from the Dish DB so it does not resurrect from history
   * and syncs cleanly across devices.
   */
  deleteCatalogDish(dishKey) {
    if (!dishKey) return false;
    const existing = this.dishCatalog[dishKey];
    if (!existing) return false;

    const nowIso = new Date().toISOString();
    const tombstoned = {
      ...existing,
      deleted: true,
      deletedAt: nowIso,
      updatedAt: nowIso
    };
    this.dishCatalog[dishKey] = tombstoned;
    this.saveLocal(true);

    if (typeof cloudDb !== 'undefined' && cloudDb.isSignedIn()) {
      cloudDb.mergeDishCatalogEntries({ [dishKey]: tombstoned }).catch((err) => {
        console.warn('Dish catalog delete sync error:', err);
      });
    }
    return true;
  }

  _upsertItemCatalogLocal(rawName, storeId, kind = 'ingredient', dateStr = '', incrementCount = true) {
    if (!rawName || typeof rawName !== 'string') return null;
    const name = rawName.trim();
    if (!name) return null;
    const key = makeCatalogKey(name);
    if (!key) return null;

    const existing = this.itemCatalog[key];
    const resolvedKind = existing && existing.kind && existing.kind !== kind ? 'both' : kind;
    const resolvedDate = dateStr || formatDateToISO(new Date());
    const existingDate = existing && existing.lastUsedAt ? existing.lastUsedAt : '';
    const isNewerOrSame = !existingDate || resolvedDate >= existingDate;

    const updated = {
      key,
      name: isNewerOrSame ? name : existing.name,
      normalizedName: normalizeLookupName(name),
      lastStoreId: (isNewerOrSame && storeId) ? storeId : (existing ? existing.lastStoreId || 'other' : (storeId || 'other')),
      kind: resolvedKind,
      count: existing ? (incrementCount ? (existing.count || 1) + 1 : Math.max(1, existing.count || 1)) : 1,
      lastUsedAt: isNewerOrSame ? resolvedDate : existingDate
    };

    this.itemCatalog[key] = updated;
    return updated;
  }

  /**
   * Automatically save/update a week's archive entry in history (1 entry per week: auto_{weekStartDate}).
   */
  autoArchiveWeek(weekStartDateStr) {
    if (!weekStartDateStr) return null;
    const plan = this.plansByWeek[weekStartDateStr];
    if (!plan || !planHasNamedDish(plan)) return null;

    const autoId = `auto_${weekStartDateStr}`;
    const autoEntry = {
      id: autoId,
      isAuto: true,
      savedAt: new Date().toISOString(),
      startDate: weekStartDateStr,
      title: `${formatDateRange(weekStartDateStr)} の献立`,
      plan: JSON.parse(JSON.stringify(plan))
    };

    if (!Array.isArray(this.history)) this.history = [];
    const existingIdx = this.history.findIndex((h) => h && h.id === autoId);
    if (existingIdx >= 0) {
      this.history[existingIdx] = autoEntry;
    } else {
      this.history.unshift(autoEntry);
    }

    // Keep history sorted by startDate desc (newest week first), fallback to savedAt desc
    this.history.sort((a, b) => {
      const aDate = String(a.startDate || (a.plan && a.plan.startDate) || '');
      const bDate = String(b.startDate || (b.plan && b.plan.startDate) || '');
      if (aDate !== bDate) return bDate.localeCompare(aDate);
      return String(b.savedAt || '').localeCompare(String(a.savedAt || ''));
    });

    return autoEntry;
  }

  /**
   * Collect updated catalog entries for changed days of a week.
   */
  recordWeekToCatalog(weekStartDateStr, dayKeys = null) {
    const plan = this.plansByWeek[weekStartDateStr];
    if (!plan || !plan.days) return { dishesDelta: {}, itemsDelta: {} };
    const weekStart = parseISODate(plan.startDate || weekStartDateStr);
    const keysToScan = Array.isArray(dayKeys) && dayKeys.length > 0
      ? dayKeys
      : ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

    const dishesDelta = {};
    const itemsDelta = {};

    keysToScan.forEach((dk) => {
      const dayRaw = plan.days[dk];
      if (!dayRaw) return;
      const dayDateStr = formatDateToISO(getDayDateInWeek(weekStart, dk));
      const dayData = normalizeDayData(dayRaw);
      dayData.dishes.forEach((dish) => {
        const dEntry = this._upsertDishCatalogLocal(dish, dayDateStr, true);
        if (dEntry) dishesDelta[dEntry.key] = dEntry;
        (dish.ingredients || []).forEach((ing) => {
          const iEntry = this._upsertItemCatalogLocal(ing.name, ing.storeId, 'ingredient', dayDateStr, true);
          if (iEntry) itemsDelta[iEntry.key] = iEntry;
        });
      });
    });

    return { dishesDelta, itemsDelta };
  }

  recordExtraItemToCatalog(item) {
    if (!item || !item.name) return {};
    const entry = this._upsertItemCatalogLocal(item.name, item.storeId, 'extra', formatDateToISO(new Date()), true);
    return entry ? { [entry.key]: entry } : {};
  }

  saveBackupHistory(filename, data) {
    if (!filename || !data) return;
    if (!Array.isArray(this.backupHistory)) this.backupHistory = [];
    if (this.backupHistory.length > 0 && this.backupHistory[0].filename === filename) return;
    this.backupHistory.unshift({
      filename: filename,
      timestamp: Date.now(),
      data: data
    });
    if (this.backupHistory.length > 30) this.backupHistory.pop();
    try {
      localStorage.setItem('backup_files_history', JSON.stringify(this.backupHistory));
    } catch (e) {}
  }

  get currentPlan() {
    return this.ensureWeekPlan(this.selectedWeekStartDate);
  }

  set currentPlan(val) {
    if (val && this.selectedWeekStartDate) {
      this.plansByWeek[this.selectedWeekStartDate] = sanitizeWeeklyPlan(val);
    }
  }

  ensureWeekPlan(weekStartDateStr) {
    if (!this.plansByWeek[weekStartDateStr]) {
      const newPlan = JSON.parse(JSON.stringify(DEFAULT_WEEKLY_PLAN));
      newPlan.id = 'plan_' + weekStartDateStr;
      newPlan.startDate = weekStartDateStr;
      const todayWeekStart = formatDateToISO(getWeekStartDate(new Date(), this.startDayOfWeek));
      if (weekStartDateStr !== todayWeekStart) {
        Object.keys(newPlan.days).forEach(k => {
          newPlan.days[k] = {
            dishes: [{
              id: 'dish_' + weekStartDateStr + '_' + k,
              title: '',
              rating: 5,
              memo: '',
              ingredients: []
            }]
          };
        });
      }
      this.plansByWeek[weekStartDateStr] = sanitizeWeeklyPlan(newPlan);
    } else {
      this.plansByWeek[weekStartDateStr] = sanitizeWeeklyPlan(this.plansByWeek[weekStartDateStr]);
    }
    return this.plansByWeek[weekStartDateStr];
  }

  changeSelectedWeek(deltaDays) {
    const current = parseISODate(this.selectedWeekStartDate);
    current.setDate(current.getDate() + deltaDays);
    const newStart = getWeekStartDate(current, this.startDayOfWeek);
    this.selectedWeekStartDate = formatDateToISO(newStart);
    this.ensureWeekPlan(this.selectedWeekStartDate);
    this.saveLocal(true);
    renderApp();
  }

  selectWeekByDate(targetDateStr) {
    if (!targetDateStr) return;
    const targetDate = parseISODate(targetDateStr);
    const newStart = getWeekStartDate(targetDate, this.startDayOfWeek);
    this.selectedWeekStartDate = formatDateToISO(newStart);
    this.ensureWeekPlan(this.selectedWeekStartDate);
    this.saveLocal(true);
    renderApp();
  }

  jumpToCurrentWeek() {
    const todayWeekStart = getWeekStartDate(new Date(), this.startDayOfWeek);
    this.selectedWeekStartDate = formatDateToISO(todayWeekStart);
    this.ensureWeekPlan(this.selectedWeekStartDate);
    this.saveLocal(true);
    renderApp();
  }

  saveLocal(options = false) {
    const syncOpt = (options && typeof options === 'object') ? options : null;
    const scope = syncOpt ? syncOpt.scope : null;
    const targetWeek = (syncOpt && syncOpt.weekStartDate) ? syncOpt.weekStartDate : this.selectedWeekStartDate;

    let autoArchivedEntry = null;
    let dishesDelta = {};
    let itemsDelta = {};

    // Automatic history archiving & catalog recording on menu/item changes
    if (syncOpt && !syncOpt.skipAutoHistory) {
      if (scope === 'weekDay' || scope === 'weekDays' || scope === 'weekFull') {
        const changedKeys = scope === 'weekDay' && syncOpt.dayKey
          ? [syncOpt.dayKey]
          : (scope === 'weekDays' && Array.isArray(syncOpt.dayKeys) ? syncOpt.dayKeys : null);
        const rec = this.recordWeekToCatalog(targetWeek, changedKeys);
        dishesDelta = rec.dishesDelta;
        itemsDelta = rec.itemsDelta;
        if (!syncOpt.skipAutoArchive) {
          autoArchivedEntry = this.autoArchiveWeek(targetWeek);
        }
      } else if (scope === 'extraUpsert' && syncOpt.item && !syncOpt.skipCatalog) {
        itemsDelta = this.recordExtraItemToCatalog(syncOpt.item);
      }
    }

    localStorage.setItem('stores', JSON.stringify(this.stores));
    localStorage.setItem('selected_week_start_date', this.selectedWeekStartDate);
    localStorage.setItem('plans_by_week', JSON.stringify(this.plansByWeek));
    localStorage.setItem('current_plan', JSON.stringify(this.currentPlan));
    localStorage.setItem('history_plans', JSON.stringify(this.history));
    localStorage.setItem('extra_shopping_items', JSON.stringify(this.extraShoppingItems));
    localStorage.setItem('week_start_day', this.startDayOfWeek);
    try {
      localStorage.setItem('dish_catalog', JSON.stringify(this.dishCatalog));
      localStorage.setItem('item_catalog', JSON.stringify(this.itemCatalog));
    } catch (e) {}

    const skipCloudSync = options === true || (options && options.skipCloudSync === true);
    if (skipCloudSync || !cloudDb.isSignedIn()) {
      return;
    }

    const effectiveOpt = syncOpt || { scope: 'weekFull', weekStartDate: this.selectedWeekStartDate };
    this._syncToCloud({
      ...effectiveOpt,
      autoArchivedEntry,
      dishesDelta,
      itemsDelta
    });
  }

  _syncToCloud(syncOpt) {
    if (!cloudDb.isSignedIn()) return;

    updateSyncStatusUI('syncing', 'クラウド同期中...');

    const tasks = [];
    const scope = syncOpt.scope || 'all';
    const targetWeek = syncOpt.weekStartDate || this.selectedWeekStartDate;

    try {
      if (scope === 'meta') {
        tasks.push(cloudDb.saveMetaConfig({
          startDayOfWeek: this.startDayOfWeek,
          stores: this.stores
        }));
      } else if (scope === 'weekDay' && syncOpt.dayKey) {
        const plan = this.ensureWeekPlan(targetWeek);
        const dayData = normalizeDayData(plan.days[syncOpt.dayKey]);
        tasks.push(cloudDb.saveWeekDays(targetWeek, { [syncOpt.dayKey]: dayData }));
      } else if (scope === 'weekDays' && Array.isArray(syncOpt.dayKeys) && syncOpt.dayKeys.length > 0) {
        const plan = this.ensureWeekPlan(targetWeek);
        const daysMap = {};
        syncOpt.dayKeys.forEach((dk) => {
          daysMap[dk] = normalizeDayData(plan.days[dk]);
        });
        tasks.push(cloudDb.saveWeekDays(targetWeek, daysMap));
      } else if (scope === 'weekFull') {
        const plan = this.ensureWeekPlan(targetWeek);
        tasks.push(cloudDb.saveFullWeek(targetWeek, plan));
      } else if (scope === 'extraUpsert' && syncOpt.item) {
        tasks.push(cloudDb.upsertExtraItem(syncOpt.item));
      } else if (scope === 'extraDelete' && syncOpt.itemId) {
        tasks.push(cloudDb.deleteExtraItem(syncOpt.itemId));
      } else if (scope === 'extraClear') {
        tasks.push(cloudDb.clearAllExtraItems());
      } else if (scope === 'reorder') {
        if (Array.isArray(syncOpt.dayKeys) && syncOpt.dayKeys.length > 0) {
          const plan = this.ensureWeekPlan(targetWeek);
          const daysMap = {};
          syncOpt.dayKeys.forEach((dk) => {
            daysMap[dk] = normalizeDayData(plan.days[dk]);
          });
          tasks.push(cloudDb.saveWeekDays(targetWeek, daysMap));
        }
        if (Array.isArray(syncOpt.extraItems) && syncOpt.extraItems.length > 0) {
          tasks.push(cloudDb.upsertExtraItemsBatch(syncOpt.extraItems));
        }
      } else if (scope === 'historyUpsert' && syncOpt.hist) {
        tasks.push(cloudDb.upsertHistoryItem(syncOpt.hist));
      } else if (scope === 'historyDelete' && syncOpt.histId) {
        tasks.push(cloudDb.deleteHistoryItem(syncOpt.histId));
      } else {
        tasks.push(cloudDb.uploadAllLocalData(this.exportAllData()));
      }

      // Also push automatic history archive & catalog deltas to Cloud Firestore
      if (scope !== 'all') {
        if (syncOpt.autoArchivedEntry) {
          tasks.push(cloudDb.upsertHistoryItem(syncOpt.autoArchivedEntry));
        }
        if (syncOpt.dishesDelta && Object.keys(syncOpt.dishesDelta).length > 0) {
          tasks.push(cloudDb.mergeDishCatalogEntries(syncOpt.dishesDelta));
        }
        if (syncOpt.itemsDelta && Object.keys(syncOpt.itemsDelta).length > 0) {
          tasks.push(cloudDb.mergeItemCatalogEntries(syncOpt.itemsDelta));
        }
      }
    } catch (err) {
      tasks.push(Promise.reject(err));
    }

    Promise.all(tasks)
      .then(() => {
        updateSyncStatusUI('realtime', 'クラウド同期中');
        updateCloudSettingsStatusUI();
      })
      .catch((err) => {
        console.error('Cloud Firestore sync error:', err);
        const formatted = cloudDb.formatFirestoreError(err);
        if (err && err.code === 'permission-denied') {
          updateSyncStatusUI('error', '権限エラー');
          showToast(formatted.message);
        } else if (!navigator.onLine || (err && err.code === 'unavailable')) {
          updateSyncStatusUI('offline', 'オフライン待機');
        } else {
          updateSyncStatusUI('error', '同期エラー');
          showToast(`クラウド同期エラー: ${formatted.message}`);
        }
        updateCloudSettingsStatusUI();
      });
  }

  applyRemoteMeta(metaData) {
    if (!metaData || typeof metaData !== 'object') return false;
    let changed = false;
    if (typeof metaData.startDayOfWeek === 'string' && metaData.startDayOfWeek) {
      if (this.startDayOfWeek !== metaData.startDayOfWeek) {
        this.startDayOfWeek = metaData.startDayOfWeek;
        // Re-align selected week start date when week start day changes so both devices view the same week key
        const aligned = getWeekStartDate(parseISODate(this.selectedWeekStartDate), this.startDayOfWeek);
        this.selectedWeekStartDate = formatDateToISO(aligned);
        this.ensureWeekPlan(this.selectedWeekStartDate);
      }
      changed = true;
    }
    if (Array.isArray(metaData.stores) && metaData.stores.length > 0) {
      this.stores = metaData.stores;
      changed = true;
    }
    if (changed) {
      this.saveLocal(true);
      renderApp();
    }
    return changed;
  }

  applyRemoteWeeks(remotePlansByWeek) {
    if (!remotePlansByWeek || typeof remotePlansByWeek !== 'object') return false;
    const weekKeys = Object.keys(remotePlansByWeek);
    if (weekKeys.length === 0) return false;

    // Apply legacy-shifted keys first, then canonical keys so canonical always takes precedence when both exist
    const orderedKeys = [...weekKeys].sort((a, b) => {
      const aCanonical = normalizeWeekKey(a, this.startDayOfWeek) === a ? 1 : 0;
      const bCanonical = normalizeWeekKey(b, this.startDayOfWeek) === b ? 1 : 0;
      return aCanonical - bCanonical;
    });

    orderedKeys.forEach((weekKey) => {
      const rawPlan = remotePlansByWeek[weekKey];
      if (!rawPlan || typeof rawPlan !== 'object') return;
      const normalizedKey = normalizeWeekKey(weekKey, this.startDayOfWeek);
      const sanitized = sanitizeWeeklyPlan({
        ...rawPlan,
        id: rawPlan.id || `plan_${normalizedKey}`,
        startDate: normalizedKey
      });
      this.plansByWeek[normalizedKey] = sanitized;
      if (planHasNamedDish(sanitized) && !this.history.some((h) => h && h.id === `auto_${normalizedKey}`)) {
        this.autoArchiveWeek(normalizedKey);
      }
    });

    this.ensureWeekPlan(this.selectedWeekStartDate);
    this.seedCatalogFromExistingData();
    this.saveLocal(true);
    renderApp();
    return true;
  }

  applyRemoteExtraItems(items) {
    if (!Array.isArray(items)) return false;
    this.extraShoppingItems = items.map((item, idx) => ({
      id: item.id || `extra_remote_${idx}`,
      name: typeof item.name === 'string' ? item.name : '',
      storeId: typeof item.storeId === 'string' ? item.storeId : 'other',
      checked: Boolean(item.checked),
      order: typeof item.order === 'number' ? item.order : idx * 10
    }));
    this.seedCatalogFromExistingData();
    this.saveLocal(true);
    renderApp();
    return true;
  }

  applyRemoteHistory(historyList) {
    if (!Array.isArray(historyList)) return false;
    this.history = historyList.filter((h) => h && typeof h === 'object');
    this.seedCatalogFromExistingData();
    this.saveLocal(true);
    renderApp();
    return true;
  }

  applyRemoteDishCatalog(entries) {
    if (!entries || typeof entries !== 'object') return false;
    let changed = false;
    Object.keys(entries).forEach((k) => {
      const entry = entries[k];
      if (!entry || typeof entry !== 'object' || (!entry.title && !entry.deleted)) return;
      const existing = this.dishCatalog[k];
      const incomingTs = entry.updatedAt || entry.deletedAt || entry.lastUsedAt || '';
      const existingTs = existing ? (existing.updatedAt || existing.deletedAt || existing.lastUsedAt || '') : '';
      if (!existing || !existingTs || (incomingTs && incomingTs >= existingTs)) {
        this.dishCatalog[k] = {
          ...existing,
          ...entry,
          deleted: Boolean(entry.deleted),
          count: Math.max(existing ? (existing.count || 1) : 1, entry.count || 1)
        };
        changed = true;
      }
    });
    if (changed) {
      this.saveLocal(true);
      renderApp();
    }
    return true;
  }

  applyRemoteItemCatalog(entries) {
    if (!entries || typeof entries !== 'object') return false;
    Object.keys(entries).forEach((k) => {
      const entry = entries[k];
      if (!entry || typeof entry !== 'object' || !entry.name) return;
      const existing = this.itemCatalog[k];
      if (!existing || !existing.lastUsedAt || (entry.lastUsedAt && entry.lastUsedAt >= existing.lastUsedAt)) {
        this.itemCatalog[k] = {
          ...existing,
          ...entry,
          count: Math.max(existing ? (existing.count || 1) : 1, entry.count || 1)
        };
      }
    });
    this.saveLocal(true);
    return true;
  }

  exportAllData() {
    return {
      version: '3.4.0',
      exportedAt: new Date().toISOString(),
      startDayOfWeek: this.startDayOfWeek,
      selectedWeekStartDate: this.selectedWeekStartDate,
      stores: this.stores,
      plansByWeek: this.plansByWeek,
      currentPlan: this.currentPlan,
      history: this.history,
      extraShoppingItems: this.extraShoppingItems,
      dishCatalog: this.dishCatalog,
      itemCatalog: this.itemCatalog
    };
  }

  importAllData(data, skipCloudSync = false) {
    if (!data) return false;
    if (data.startDayOfWeek) this.startDayOfWeek = data.startDayOfWeek;
    if (data.selectedWeekStartDate) this.selectedWeekStartDate = data.selectedWeekStartDate;
    if (data.stores && Array.isArray(data.stores) && data.stores.length > 0) {
      this.stores = data.stores;
    }
    if (data.plansByWeek && typeof data.plansByWeek === 'object') {
      this.plansByWeek = data.plansByWeek;
    }
    if (data.currentPlan && data.currentPlan.days) {
      this.currentPlan = data.currentPlan;
    }
    if (data.history && Array.isArray(data.history)) {
      this.history = data.history;
    }
    if (data.extraShoppingItems && Array.isArray(data.extraShoppingItems)) {
      this.extraShoppingItems = data.extraShoppingItems;
    }
    if (data.dishCatalog && typeof data.dishCatalog === 'object') {
      this.dishCatalog = { ...this.dishCatalog, ...data.dishCatalog };
    }
    if (data.itemCatalog && typeof data.itemCatalog === 'object') {
      this.itemCatalog = { ...this.itemCatalog, ...data.itemCatalog };
    }
    this.seedCatalogFromExistingData();
    this.saveLocal(skipCloudSync ? true : { scope: 'all' });
    return true;
  }
}

const state = new AppState();
window.state = state;
window.cloudDb = cloudDb;

export function formatBackupDisplayName(filename) {
  if (!filename || typeof filename !== 'string') return 'バックアップデータ';
  const regex = /^WeeklyDinner_Backup_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})\.json$/i;
  const match = filename.trim().match(regex);
  if (match) {
    const [_, year, month, day, hour, min, sec] = match;
    return `${year}年${parseInt(month, 10)}月${parseInt(day, 10)}日 ${hour}時${min}分${sec}秒のデータ`;
  }
  return filename;
}
window.formatBackupDisplayName = formatBackupDisplayName;

// Initialize App & Event Listeners
async function initApp() {
  state.colorVisionMode = applyColorVisionMode(state.colorVisionMode);
  renderApp();
  setupNavigation();
  setupEventListeners();
  initIcons();

  const warningBanner = document.getElementById('drive-unsynced-warning');
  const warningGoBtn = document.getElementById('warning-go-settings-btn');
  if (warningGoBtn) {
    warningGoBtn.addEventListener('click', () => switchTab('settings'));
  }

  window.addEventListener('online', () => {
    if (cloudDb.isSignedIn() && cloudDb.isSubscribed) {
      updateSyncStatusUI('realtime', 'クラウド同期中');
    }
  });
  window.addEventListener('offline', () => {
    if (cloudDb.isSignedIn()) {
      updateSyncStatusUI('offline', 'オフライン待機');
    }
  });

  if (cloudDb.isConfigured()) {
    updateSyncStatusUI('syncing', 'クラウド接続中...');
    try {
      await cloudDb.init(handleCloudAuthStateChange);
    } catch (err) {
      console.warn('Cloud DB init skipped/failed:', err.message);
      updateSyncStatusUI('offline', 'ローカル保存');
      if (warningBanner) warningBanner.style.display = 'flex';
    }
  } else {
    updateSyncStatusUI('offline', 'ローカル保存');
    if (warningBanner) warningBanner.style.display = 'flex';
    showToast('⚠️ Google Cloud（共有DB）と未連携です。「クラウド設定」から設定・ログインしてください。');
  }
  updateCloudSettingsStatusUI();
}

async function handleCloudAuthStateChange(user) {
  const warningBanner = document.getElementById('drive-unsynced-warning');
  if (user) {
    if (warningBanner) warningBanner.style.display = 'none';
    updateCloudSettingsStatusUI();
    await startRealtimeCloudSync({ promptInitialUpload: false });
  } else {
    cloudDb.stopRealtimeSync();
    updateSyncStatusUI('offline', 'ローカル保存');
    if (warningBanner) warningBanner.style.display = 'flex';
    updateCloudSettingsStatusUI();
  }
}

async function startRealtimeCloudSync({ promptInitialUpload = false } = {}) {
  if (!cloudDb.isSignedIn()) return;

  try {
    updateSyncStatusUI('syncing', 'クラウド同期中...');

    const hasRemote = await cloudDb.hasRemoteData();
    if (!hasRemote && promptInitialUpload) {
      if (confirm('Google Cloud 共有データベースはまだ空です。現在のローカルデータをクラウドへ初回アップロードしますか？')) {
        await cloudDb.uploadAllLocalData(state.exportAllData());
        showToast('ローカルデータを Google Cloud 共有DB へ移行しました！✨');
      }
    }

    let isInitialSyncToastShown = false;
    cloudDb.startRealtimeSync({
      onMetaUpdate: (metaData) => {
        state.applyRemoteMeta(metaData);
        updateSyncStatusUI('realtime', 'クラウド同期中');
        updateCloudSettingsStatusUI();
      },
      onWeeksUpdate: (plansByWeek, meta) => {
        if (!meta.empty) {
          state.applyRemoteWeeks(plansByWeek);
        }
        updateSyncStatusUI(meta.fromCache && !navigator.onLine ? 'offline' : 'realtime', meta.fromCache && !navigator.onLine ? 'オフライン待機' : 'クラウド同期中');
        updateCloudSettingsStatusUI();
        if (!isInitialSyncToastShown && !meta.empty && !meta.hasPendingWrites) {
          isInitialSyncToastShown = true;
        }
      },
      onExtraItemsUpdate: (items, meta) => {
        if (!meta.empty || state.extraShoppingItems.length > 0) {
          state.applyRemoteExtraItems(items);
        }
        updateCloudSettingsStatusUI();
      },
      onHistoryUpdate: (historyList, meta) => {
        if (!meta.empty || state.history.length > 0) {
          state.applyRemoteHistory(historyList);
        }
        updateCloudSettingsStatusUI();
      },
      onDishCatalogUpdate: (entries) => {
        state.applyRemoteDishCatalog(entries);
      },
      onItemCatalogUpdate: (entries) => {
        state.applyRemoteItemCatalog(entries);
      },
      onError: (formattedErr, rawErr) => {
        console.error('Realtime sync error:', rawErr);
        if (rawErr && rawErr.code === 'permission-denied') {
          updateSyncStatusUI('error', '権限エラー');
        } else {
          updateSyncStatusUI('error', '同期エラー');
        }
        showToast(formattedErr.message);
        updateCloudSettingsStatusUI();
      }
    });

    updateSyncStatusUI('realtime', 'クラウド同期中');
    updateCloudSettingsStatusUI();
  } catch (err) {
    console.error('Failed to start realtime sync:', err);
    const formatted = cloudDb.formatFirestoreError(err);
    updateSyncStatusUI('error', err && err.code === 'permission-denied' ? '権限エラー' : '同期エラー');
    showToast(formatted.message);
    updateCloudSettingsStatusUI();
  }
}

function updateCloudSettingsStatusUI() {
  const pill = document.getElementById('cloud-connection-pill');
  const userEl = document.getElementById('cloud-user-display');
  const projectEl = document.getElementById('cloud-project-display');
  const householdEl = document.getElementById('cloud-household-display');
  const loginBtn = document.getElementById('cloud-login-btn');
  const logoutBtn = document.getElementById('cloud-logout-btn');

  const cfg = cloudDb.getConfig();
  const user = cloudDb.getCurrentUser();

  if (projectEl) projectEl.innerText = cfg && cfg.projectId ? cfg.projectId : '未設定';
  if (householdEl) householdEl.innerText = cloudDb.getHouseholdId();

  if (user) {
    if (userEl) userEl.innerText = `${user.displayName} (${user.email})`;
    if (loginBtn) loginBtn.style.display = 'none';
    if (logoutBtn) logoutBtn.style.display = 'inline-flex';
    if (pill) {
      if (cloudDb.lastError) {
        pill.innerText = 'エラーあり';
        pill.style.background = '#fee2e2';
        pill.style.color = '#b91c1c';
        pill.style.borderColor = '#fca5a5';
      } else {
        pill.innerText = 'リアルタイム同期中';
        pill.style.background = 'rgba(16, 185, 129, 0.15)';
        pill.style.color = '#059669';
        pill.style.borderColor = 'rgba(16, 185, 129, 0.4)';
      }
    }
  } else {
    if (userEl) userEl.innerText = cfg ? '未ログイン（設定保存済み）' : '未ログイン';
    if (loginBtn) loginBtn.style.display = 'inline-flex';
    if (logoutBtn) logoutBtn.style.display = 'none';
    if (pill) {
      pill.innerText = cfg ? '設定済み・未ログイン' : '未接続';
      pill.style.background = '#f1f5f9';
      pill.style.color = '#64748b';
      pill.style.borderColor = '#cbd5e1';
    }
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initApp);
} else {
  initApp();
}

function initIcons() {
  if (window.lucide) {
    window.lucide.createIcons();
  }
}

function showToast(msg) {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.innerText = msg;
  container.appendChild(toast);
  setTimeout(() => {
    toast.remove();
  }, 3000);
}

function updateSyncStatusUI(status, msg) {
  const badge = document.getElementById('sync-status');
  const text = document.getElementById('sync-status-text');
  if (!badge || !text) return;

  badge.className = 'sync-status-badge';
  if (status === 'synced' || status === 'realtime') {
    text.innerText = msg || 'クラウド同期中';
    badge.style.background = 'rgba(16, 185, 129, 0.15)';
    badge.style.borderColor = 'rgba(16, 185, 129, 0.4)';
    badge.style.color = '#059669';
  } else if (status === 'expired') {
    text.innerText = msg || '要再ログイン';
    badge.style.background = '#fef3c7';
    badge.style.borderColor = '#f59e0b';
    badge.style.color = '#d97706';
  } else if (status === 'error') {
    text.innerText = msg || '同期エラー';
    badge.style.background = '#fee2e2';
    badge.style.borderColor = '#f87171';
    badge.style.color = '#dc2626';
  } else if (status === 'syncing') {
    text.innerText = msg || '同期中...';
    badge.style.background = '#e0e7ff';
    badge.style.borderColor = '#818cf8';
    badge.style.color = '#4f46e5';
  } else {
    text.innerText = msg || 'ローカル保存';
    badge.classList.add('offline');
    badge.style.background = '#f1f5f9';
    badge.style.borderColor = '#cbd5e1';
    badge.style.color = 'var(--text-muted)';
  }
}
window.updateSyncStatusUI = updateSyncStatusUI;

// Navigation Logic
function setupNavigation() {
  const navButtons = document.querySelectorAll('.nav-item');
  navButtons.forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      const targetTab = btn.getAttribute('data-tab');
      switchTab(targetTab);
    });
  });
}

function switchTab(tabId) {
  state.activeTab = tabId;
  document.querySelectorAll('.nav-item').forEach(b => {
    if (b.getAttribute('data-tab') === tabId) {
      b.classList.add('active');
    } else {
      b.classList.remove('active');
    }
  });

  document.querySelectorAll('.page, .page-content').forEach(p => {
    if (p.id === `page-${tabId}`) {
      p.classList.add('active');
      p.style.setProperty('display', 'block', 'important');
    } else {
      p.classList.remove('active');
      p.style.setProperty('display', 'none', 'important');
    }
  });

  renderApp();
}

// Main Render Handler
function renderApp() {
  try { renderPlannerPage(); } catch (e) { console.error('Planner render error:', e); }
  try { renderShoppingPage(); } catch (e) { console.error('Shopping render error:', e); }
  try { renderHistoryPage(); } catch (e) { console.error('History render error:', e); }
  try { renderSettingsPage(); } catch (e) { console.error('Settings render error:', e); }
  initIcons();
}
window.renderApp = renderApp;

/* ==========================================================================
   1. Weekly Dinner Planner Page Render
   ========================================================================== */
function renderPlannerPage() {
  const container = document.getElementById('planner-cards-container');
  const dateRangeEl = document.getElementById('planner-date-range');
  const datePickerEl = document.getElementById('week-date-picker');
  if (!container || !dateRangeEl) return;

  renderExtraShoppingItems();
  renderPlannerSuggestionsCard();

  const weekStartDate = parseISODate(state.selectedWeekStartDate);
  const weekEndDate = new Date(weekStartDate);
  weekEndDate.setDate(weekEndDate.getDate() + 6);

  const todayWeekStart = formatDateToISO(getWeekStartDate(new Date(), state.startDayOfWeek));
  const isCurrentWeek = (state.selectedWeekStartDate === todayWeekStart);

  const days = getOrderedDaysOfWeek();
  const startDayShort = days[0] ? days[0].short : '月';
  const endDayShort = days[6] ? days[6].short : '日';

  const dateRangeText = `${weekStartDate.getFullYear()}/${weekStartDate.getMonth() + 1}/${weekStartDate.getDate()}(${startDayShort}) 〜 ${weekEndDate.getMonth() + 1}/${weekEndDate.getDate()}(${endDayShort})`;
  
  dateRangeEl.innerHTML = `${dateRangeText} ${isCurrentWeek ? '<span style="background:var(--accent-rose-gradient);color:white;font-size:0.72rem;padding:2px 8px;border-radius:12px;margin-left:6px;font-weight:800;">今週</span>' : ''}`;

  if (datePickerEl) {
    datePickerEl.value = state.selectedWeekStartDate;
  }

  let html = '';
  days.forEach(dayInfo => {
    const dayRaw = state.currentPlan.days[dayInfo.key];
    const dayData = normalizeDayData(dayRaw);
    const dayDate = getDayDateInWeek(weekStartDate, dayInfo.key);
    const dateFormatted = `${dayDate.getMonth() + 1}/${dayDate.getDate()}`;

    const isToday = checkIsToday(state.selectedWeekStartDate, dayInfo.key);

    let dishesHtml = '';
    if (dayData.dishes && dayData.dishes.length > 0) {
      dayData.dishes.forEach((dish, dIdx) => {
        dishesHtml += `
          <div class="planner-dish-item" style="${dIdx > 0 ? 'margin-top:14px;padding-top:14px;border-top:1px dashed #fecdd3;' : ''}">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
              <div class="menu-title" style="font-size:1.05rem;font-weight:800;color:var(--text-main);">
                ${escapeHtml(dish.title || '（未登録）')}
              </div>
              ${renderStarRatingHtml(dish.rating || 5, dayInfo.key, dish.id)}
            </div>
            ${dish.memo ? `<div class="menu-memo" style="margin-top:4px;">${escapeHtml(dish.memo)}</div>` : ''}

            <div class="ingredients-list" style="margin-top:8px;">
              ${Array.isArray(dish.ingredients) && dish.ingredients.length > 0 ? 
                dish.ingredients.map(ing => {
                  const storeId = (ing && ing.storeId) ? ing.storeId : 'other';
                  const store = (state.stores || []).find(s => s.id === storeId) || { name: '未定', cssClass: 'tag-other', color: '#64748b' };
                  return `
                    <div class="ingredient-chip">
                      <span>${escapeHtml((ing && ing.name) ? ing.name : '')}</span>
                      <span class="store-tag ${store.cssClass || 'tag-other'}" style="${store.color ? `background-color: ${store.color};` : ''}">${escapeHtml(store.name || '')}</span>
                    </div>
                  `;
                }).join('')
                : '<span style="font-size:0.78rem;color:var(--text-subtle);">食材未登録</span>'
              }
            </div>
          </div>
        `;
      });
    }

    html += `
      <div class="dinner-card" data-day="${dayInfo.key}">
        <div class="dinner-card-header">
          <span class="day-badge ${isToday ? 'today' : ''}">
            <i data-lucide="calendar" style="width:14px;height:14px;"></i>
            ${dayInfo.label} (${dateFormatted}) ${isToday ? '(本日)' : ''}
          </span>
          <div style="display:flex;gap:6px;align-items:center;">
            <button type="button" class="btn btn-secondary btn-sm copy-day-btn" data-day="${dayInfo.key}" title="他の曜日にメニューをコピー" style="font-size:0.75rem;padding:4px 8px;color:var(--accent-indigo);border-color:rgba(99,102,241,0.3);">
              <i data-lucide="copy" style="width:12px;height:12px;"></i> コピー
            </button>
            <button type="button" class="btn btn-secondary btn-sm add-dish-btn" data-day="${dayInfo.key}" style="font-size:0.78rem;padding:4px 8px;">
              <i data-lucide="plus" style="width:12px;height:12px;"></i> メニュー編集・追加
            </button>
          </div>
        </div>

        ${dishesHtml}
      </div>
    `;
  });

  container.innerHTML = html;

  // Attach Event Handlers
  container.querySelectorAll('.add-dish-btn, .edit-day-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const dayKey = btn.getAttribute('data-day');
      openEditDayModal(dayKey);
    });
  });

  container.querySelectorAll('.copy-day-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const dayKey = btn.getAttribute('data-day');
      openCopyDayModal(dayKey);
    });
  });

  container.querySelectorAll('.star-rating-display .star').forEach(star => {
    star.addEventListener('click', (e) => {
      e.stopPropagation();
      const dayKey = star.getAttribute('data-day');
      const dishId = star.getAttribute('data-dish-id');
      const starValue = parseInt(star.getAttribute('data-star'));

      if (dayKey && state.currentPlan.days[dayKey]) {
        const dayData = normalizeDayData(state.currentPlan.days[dayKey]);
        const targetDish = dayData.dishes.find(d => d.id === dishId) || dayData.dishes[0];
        if (targetDish) {
          targetDish.rating = starValue;
          state.currentPlan.days[dayKey] = dayData;
          state.saveLocal({ scope: 'weekDay', weekStartDate: state.selectedWeekStartDate, dayKey });
          renderPlannerPage();
          showToast(`${starValue}つ星に評価しました！⭐`);
        }
      }
    });
  });
}

function renderStarRatingHtml(rating = 5, dayKey = '', dishId = '') {
  let starsHtml = '';
  for (let i = 1; i <= 5; i++) {
    const isFilled = i <= rating;
    starsHtml += `<span class="star ${isFilled ? 'filled' : ''}" data-day="${dayKey}" data-dish-id="${dishId}" data-star="${i}" title="${i}つ星">★</span>`;
  }
  return `<div class="star-rating-display">${starsHtml}</div>`;
}

function checkIsToday(startDateStr, dayKey) {
  const start = getWeekStartDate(parseISODate(startDateStr), state.startDayOfWeek || 'mon');
  const targetDate = getDayDateInWeek(start, dayKey);
  
  const today = new Date();
  return today.getFullYear() === targetDate.getFullYear() &&
         today.getMonth() === targetDate.getMonth() &&
         today.getDate() === targetDate.getDate();
}

function formatDateRange(startDateStr) {
  const start = getWeekStartDate(parseISODate(startDateStr), state.startDayOfWeek || 'mon');
  const end = new Date(start);
  end.setDate(end.getDate() + 6);

  const days = getOrderedDaysOfWeek();
  const firstDay = days[0];
  const lastDay = days[days.length - 1];

  const startFormatted = `${start.getFullYear()}/${start.getMonth() + 1}/${start.getDate()}`;
  const endFormatted = `${end.getMonth() + 1}/${end.getDate()}`;
  return `${startFormatted} (${firstDay.short}) 〜 ${endFormatted} (${lastDay.short})`;
}

/* ==========================================================================
   2. Supermarket-wise Shopping List Page Render
   ========================================================================== */
function renderShoppingPage() {
  const filterBar = document.getElementById('store-filter-bar');
  const shoppingListContainer = document.getElementById('shopping-list-container');
  if (!filterBar || !shoppingListContainer) return;

  renderExtraShoppingItems();
  renderPlannerSuggestionsCard();

  const sortedStores = getSortedStoresByUsage();
  let filterHtml = `
    <button class="filter-chip ${state.shoppingFilterStore === 'all' ? 'active' : ''}" data-store="all">
      すべてのスーパー
    </button>
  `;
  sortedStores.forEach(store => {
    filterHtml += `
      <button class="filter-chip ${state.shoppingFilterStore === store.id ? 'active' : ''}" data-store="${store.id}">
        ${escapeHtml(store.name)}
      </button>
    `;
  });
  filterBar.innerHTML = filterHtml;

  filterBar.querySelectorAll('.filter-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      state.shoppingFilterStore = btn.getAttribute('data-store');
      renderShoppingPage();
    });
  });

  // Group all items (recipe ingredients + non-menu extra items) by store
  const itemsByStore = {};
  sortedStores.forEach(s => { itemsByStore[s.id] = []; });

  // 1. Non-menu Extra Shopping Items
  if (state.extraShoppingItems && Array.isArray(state.extraShoppingItems)) {
    state.extraShoppingItems.forEach((item, idx) => {
      const storeId = item.storeId || 'other';
      if (!itemsByStore[storeId]) itemsByStore[storeId] = [];
      itemsByStore[storeId].push({
        ...item,
        isExtra: true,
        sourceTag: '日常品メモ',
        dayKey: 'extra',
        orderIndex: typeof item.order === 'number' ? item.order : ((idx + 1) * 10)
      });
    });
  }

  // 2. Recipe Ingredients
  const days = getOrderedDaysOfWeek();
  days.forEach((dayInfo, dayIdx) => {
    const dayRaw = state.currentPlan.days[dayInfo.key];
    const dayData = normalizeDayData(dayRaw);
    if (dayData && dayData.dishes) {
      dayData.dishes.forEach((dish, dIdx) => {
        if (dish.ingredients && Array.isArray(dish.ingredients)) {
          dish.ingredients.forEach((ing, iIdx) => {
            const storeId = ing.storeId || 'other';
            if (!itemsByStore[storeId]) itemsByStore[storeId] = [];
            itemsByStore[storeId].push({
              ...ing,
              isExtra: false,
              sourceTag: `${dayInfo.short}: ${dish.title || 'メニュー'}`,
              dayKey: dayInfo.key,
              dishId: dish.id,
              orderIndex: typeof ing.order === 'number' ? ing.order : (1000 + dayIdx * 100 + dIdx * 10 + iIdx * 10)
            });
          });
        }
      });
    }
  });

  // Sort items inside each store group: Unchecked items first (top), checked items last (bottom)
  Object.keys(itemsByStore).forEach(sId => {
    itemsByStore[sId].sort((a, b) => {
      if (a.checked !== b.checked) {
        return (a.checked ? 1 : 0) - (b.checked ? 1 : 0);
      }
      return a.orderIndex - b.orderIndex;
    });
  });
  window.itemsByStore = itemsByStore;

  let listHtml = '';
  let totalItemsCount = 0;
  let checkedItemsCount = 0;

  sortedStores.forEach(store => {
    if (state.shoppingFilterStore !== 'all' && state.shoppingFilterStore !== store.id) {
      return;
    }

    const items = itemsByStore[store.id] || [];
    if (items.length === 0 && state.shoppingFilterStore !== 'all') {
      listHtml += `
        <div class="shopping-section" style="padding:24px;text-align:center;color:var(--text-muted);">
          ${escapeHtml(store.name)}の購入予定食材はありません 🎉
        </div>
      `;
      return;
    }
    if (items.length === 0) return;

    totalItemsCount += items.length;
    const storeCheckedCount = items.filter(i => i.checked).length;
    checkedItemsCount += storeCheckedCount;

    listHtml += `
      <div class="shopping-section" data-store-id="${store.id}">
        <div class="shopping-section-header">
          <div class="store-header-title">
            <span class="store-tag ${store.cssClass || 'tag-other'}" style="${store.color ? `background-color: ${store.color};` : ''}">${escapeHtml(store.name)}</span>
            <span>(${storeCheckedCount}/${items.length})</span>
          </div>
        </div>
        <div class="shopping-items-body">
          ${items.map((item, idx) => `
            <div class="shopping-item-row ${item.checked ? 'checked' : ''}" draggable="true" data-store-id="${store.id}" data-idx="${idx}">
              <div class="shopping-item-left">
                <div class="drag-handle" title="ドラッグして順序を移動" style="cursor:grab;padding:2px 4px;color:var(--text-subtle);display:flex;align-items:center;">
                  <i data-lucide="grip-vertical" style="width:16px;height:16px;"></i>
                </div>
                <div class="custom-checkbox ${item.checked ? 'checked' : ''}" 
                     data-is-extra="${item.isExtra}" data-day="${item.dayKey}" data-dish-id="${item.dishId || ''}" data-ing-id="${item.id}">
                  ${item.checked ? '<i data-lucide="check" style="width:14px;height:14px;"></i>' : ''}
                </div>
                <div>
                  <div class="shopping-item-name">${escapeHtml(item.name)}</div>
                </div>
              </div>
              <div style="display:flex;align-items:center;gap:6px;">
                <div class="shopping-item-menu" style="font-size:0.75rem;">${escapeHtml(item.sourceTag)}</div>
              </div>
            </div>
          `).join('')}
        </div>
      </div>
    `;
  });

  if (!listHtml) {
    listHtml = `
      <div style="text-align:center;padding:40px 16px;color:var(--text-muted);">
        <i data-lucide="shopping-bag" style="width:48px;height:48px;margin-bottom:12px;opacity:0.5;"></i>
        <p>買い物リストは空です。献立食材や日常品メモを追加してください。</p>
      </div>
    `;
  }

  shoppingListContainer.innerHTML = listHtml;
  if (window.lucide) window.lucide.createIcons();

  // Toggle Item Checked Handlers
  shoppingListContainer.querySelectorAll('.custom-checkbox').forEach(box => {
    box.addEventListener('click', () => {
      const isExtra = box.getAttribute('data-is-extra') === 'true';
      const dayKey = box.getAttribute('data-day');
      const dishId = box.getAttribute('data-dish-id');
      const ingId = box.getAttribute('data-ing-id');

      if (isExtra) {
        const item = state.extraShoppingItems.find(i => i.id === ingId);
        if (item) {
          item.checked = !item.checked;
          state.saveLocal({ scope: 'extraUpsert', item });
          renderShoppingPage();
        }
      } else {
        const dayData = normalizeDayData(state.currentPlan.days[dayKey]);
        const dish = dayData.dishes.find(d => d.id === dishId);
        if (dish && dish.ingredients) {
          const ing = dish.ingredients.find(i => i.id === ingId);
          if (ing) {
            ing.checked = !ing.checked;
            state.currentPlan.days[dayKey] = dayData;
            state.saveLocal({ scope: 'weekDay', weekStartDate: state.selectedWeekStartDate, dayKey });
            renderShoppingPage();
          }
        }
      }
    });
  });

  // Setup HTML5 Drag and Drop & Mobile Touch Drag Handlers
  setupShoppingListDragAndDrop(shoppingListContainer, itemsByStore);
}

function setupShoppingListDragAndDrop(container, itemsByStore) {
  let draggedRow = null;
  let draggedStoreId = null;
  let draggedIdx = null;

  // HTML5 Drag and Drop (Mouse)
  container.querySelectorAll('.shopping-item-row').forEach(row => {
    row.addEventListener('dragstart', (e) => {
      const storeId = row.getAttribute('data-store-id');
      const idx = parseInt(row.getAttribute('data-idx'));
      draggedRow = row;
      draggedStoreId = storeId;
      draggedIdx = idx;
      row.classList.add('dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', JSON.stringify({ storeId, idx }));
      }
    });

    row.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      const targetStoreId = row.getAttribute('data-store-id');
      if (targetStoreId === draggedStoreId && row !== draggedRow) {
        row.classList.add('drag-over');
      }
    });

    row.addEventListener('dragleave', () => {
      row.classList.remove('drag-over');
    });

    row.addEventListener('drop', (e) => {
      e.preventDefault();
      row.classList.remove('drag-over');
      const targetStoreId = row.getAttribute('data-store-id');
      const targetIdx = parseInt(row.getAttribute('data-idx'));

      let fromIdx = draggedIdx;
      let fromStoreId = draggedStoreId;

      if (e.dataTransfer) {
        try {
          const payload = JSON.parse(e.dataTransfer.getData('text/plain') || '{}');
          if (payload.idx !== undefined) fromIdx = parseInt(payload.idx);
          if (payload.storeId) fromStoreId = payload.storeId;
        } catch (err) {}
      }

      if (fromStoreId === targetStoreId && fromIdx !== null && !isNaN(fromIdx) && !isNaN(targetIdx) && fromIdx !== targetIdx) {
        reorderStoreItems(itemsByStore[fromStoreId], fromIdx, targetIdx);
      }
    });

    row.addEventListener('dragend', () => {
      row.classList.remove('dragging');
      container.querySelectorAll('.shopping-item-row').forEach(r => r.classList.remove('drag-over'));
    });
  });

  // Touch Drag & Drop (Mobile Smartphones)
  let touchDraggedRow = null;
  let touchDraggedStoreId = null;
  let touchDraggedIdx = null;

  container.querySelectorAll('.shopping-item-row').forEach(row => {
    const handle = row.querySelector('.drag-handle');
    if (!handle) return;

    handle.addEventListener('touchstart', (e) => {
      touchDraggedRow = row;
      touchDraggedStoreId = row.getAttribute('data-store-id');
      touchDraggedIdx = parseInt(row.getAttribute('data-idx'));
      row.classList.add('dragging');
    }, { passive: true });

    handle.addEventListener('touchmove', (e) => {
      if (!touchDraggedRow) return;
      const touch = e.touches[0];
      const targetEl = document.elementFromPoint(touch.clientX, touch.clientY);
      if (!targetEl) return;
      const targetRow = targetEl.closest('.shopping-item-row');

      container.querySelectorAll('.shopping-item-row').forEach(r => r.classList.remove('drag-over'));
      if (targetRow && targetRow.getAttribute('data-store-id') === touchDraggedStoreId && targetRow !== touchDraggedRow) {
        targetRow.classList.add('drag-over');
      }
    }, { passive: true });

    handle.addEventListener('touchend', (e) => {
      if (!touchDraggedRow) return;
      const touch = e.changedTouches[0];
      const targetEl = document.elementFromPoint(touch.clientX, touch.clientY);
      touchDraggedRow.classList.remove('dragging');
      container.querySelectorAll('.shopping-item-row').forEach(r => r.classList.remove('drag-over'));

      if (targetEl) {
        const targetRow = targetEl.closest('.shopping-item-row');
        if (targetRow && targetRow.getAttribute('data-store-id') === touchDraggedStoreId) {
          const targetIdx = parseInt(targetRow.getAttribute('data-idx'));
          if (touchDraggedIdx !== null && touchDraggedIdx !== targetIdx) {
            reorderStoreItems(itemsByStore[touchDraggedStoreId], touchDraggedIdx, targetIdx);
          }
        }
      }
      touchDraggedRow = null;
      touchDraggedStoreId = null;
      touchDraggedIdx = null;
    });
  });
}

function reorderStoreItems(itemsList, fromIdx, toIdx) {
  if (!itemsList || fromIdx < 0 || toIdx < 0 || fromIdx >= itemsList.length || toIdx >= itemsList.length) return;

  const [movedItem] = itemsList.splice(fromIdx, 1);
  itemsList.splice(toIdx, 0, movedItem);

  const changedDayKeys = new Set();
  const changedExtraItems = [];

  // Update orderIndex for all items in this store and lock in state using 10-step scale
  itemsList.forEach((item, newOrder) => {
    const assignedOrder = (newOrder + 1) * 10;
    item.orderIndex = assignedOrder;
    if (item.isExtra) {
      const target = state.extraShoppingItems.find(i => i.id === item.id || i.name === item.name);
      if (target) {
        target.order = assignedOrder;
        changedExtraItems.push(target);
      }
    } else {
      if (state.currentPlan && state.currentPlan.days && state.currentPlan.days[item.dayKey]) {
        const dayData = normalizeDayData(state.currentPlan.days[item.dayKey]);
        if (dayData && dayData.dishes) {
          const dish = dayData.dishes.find(d => d.id === item.dishId);
          if (dish && dish.ingredients) {
            const ing = dish.ingredients.find(i => i.id === item.id || i.name === item.name);
            if (ing) {
              ing.order = assignedOrder;
              state.currentPlan.days[item.dayKey] = dayData;
              changedDayKeys.add(item.dayKey);
            }
          }
        }
      }
    }
  });

  state.saveLocal({
    scope: 'reorder',
    weekStartDate: state.selectedWeekStartDate,
    dayKeys: Array.from(changedDayKeys),
    extraItems: changedExtraItems
  });
  renderShoppingPage();
}
window.reorderStoreItems = reorderStoreItems;

function swapShoppingItemsOrder(itemsList, idxA, idxB) {
  const itemA = itemsList[idxA];
  const itemB = itemsList[idxB];
  if (!itemA || !itemB) return;

  const tempOrder = itemA.orderIndex;
  itemA.orderIndex = itemB.orderIndex;
  itemB.orderIndex = tempOrder;

  const changedDayKeys = new Set();
  const changedExtraItems = [];

  // Persist order values into state
  [itemA, itemB].forEach(item => {
    if (item.isExtra) {
      const target = state.extraShoppingItems.find(i => i.id === item.id);
      if (target) {
        target.order = item.orderIndex;
        changedExtraItems.push(target);
      }
    } else {
      const dayData = normalizeDayData(state.currentPlan.days[item.dayKey]);
      const dish = dayData.dishes.find(d => d.id === item.dishId);
      if (dish && dish.ingredients) {
        const ing = dish.ingredients.find(i => i.id === item.id);
        if (ing) {
          ing.order = item.orderIndex;
          state.currentPlan.days[item.dayKey] = dayData;
          changedDayKeys.add(item.dayKey);
        }
      }
    }
  });

  state.saveLocal({
    scope: 'reorder',
    weekStartDate: state.selectedWeekStartDate,
    dayKeys: Array.from(changedDayKeys),
    extraItems: changedExtraItems
  });
  renderShoppingPage();
}

function renderExtraShoppingItems() {
  const storeSelect = document.getElementById('extra-item-store-select');
  const container = document.getElementById('extra-items-list-container');
  if (storeSelect) {
    const sortedStores = getSortedStoresByUsage();
    storeSelect.innerHTML = sortedStores.map(s => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join('');
  }

  if (container) {
    if (!state.extraShoppingItems || state.extraShoppingItems.length === 0) {
      container.innerHTML = `<span style="font-size:0.8rem;color:var(--text-subtle);">日常品メモは登録されていません</span>`;
      return;
    }

    container.innerHTML = state.extraShoppingItems.map((item, idx) => {
      const store = state.stores.find(s => s.id === item.storeId) || { name: 'その他', cssClass: 'tag-other', color: '#64748b' };
      return `
        <div class="ingredient-chip ${item.checked ? 'checked' : ''}" style="padding:6px 12px;display:inline-flex;align-items:center;gap:6px;${item.checked ? 'opacity:0.6;text-decoration:line-through;' : ''}">
          <span>${escapeHtml(item.name)}</span>
          <span class="store-tag ${store.cssClass || 'tag-other'}" style="${store.color ? `background-color: ${store.color};` : ''}">${escapeHtml(store.name)}</span>
          <button type="button" class="delete-extra-btn" data-idx="${idx}" style="background:none;border:none;color:var(--accent-danger);cursor:pointer;padding:2px;" title="削除">
            <i data-lucide="x" style="width:12px;height:12px;"></i>
          </button>
        </div>
      `;
    }).join('');

    if (window.lucide) window.lucide.createIcons();

    container.querySelectorAll('.delete-extra-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.getAttribute('data-idx'));
        const [removed] = state.extraShoppingItems.splice(idx, 1);
        state.saveLocal(removed && removed.id ? { scope: 'extraDelete', itemId: removed.id } : true);
        renderShoppingPage();
        showToast('買い物メモを削除しました');
      });
    });
  }
}

/* ==========================================================================
   3. Dish Analytics (Ranking & Overdue Suggestions) + History Page Render
   ========================================================================== */
function computeDishAnalytics() {
  const byNorm = new Map();
  const seenDateDish = new Set();

  const currentWeekStartKey = formatDateToISO(getWeekStartDate(new Date(), state.startDayOfWeek));
  const currentWeekDishesSet = new Set();

  // Collect dishes already planned in the actual current week (or selected week)
  [currentWeekStartKey, state.selectedWeekStartDate].forEach((wk) => {
    const plan = state.plansByWeek && state.plansByWeek[wk];
    if (!plan || !plan.days) return;
    Object.values(plan.days).forEach((dayRaw) => {
      const dayData = normalizeDayData(dayRaw);
      dayData.dishes.forEach((d) => {
        const norm = normalizeLookupName(d && d.title);
        if (norm) currentWeekDishesSet.add(norm);
      });
    });
  });

  const registerOccurrence = (dish, dayDateStr) => {
    if (!dish || typeof dish.title !== 'string') return;
    const title = dish.title.trim();
    if (!title) return;
    const key = makeCatalogKey(title);
    if (key && state.dishCatalog && state.dishCatalog[key] && state.dishCatalog[key].deleted) return;
    const norm = normalizeLookupName(title);
    if (!norm) return;

    const dedupeKey = `${dayDateStr}::${norm}`;
    if (seenDateDish.has(dedupeKey)) return;
    seenDateDish.add(dedupeKey);

    const rating = typeof dish.rating === 'number' ? dish.rating : 5;
    const cleanIngredients = Array.isArray(dish.ingredients)
      ? dish.ingredients
          .filter((i) => i && typeof i.name === 'string' && i.name.trim() !== '')
          .map((i) => ({ name: i.name.trim(), storeId: i.storeId || 'other' }))
      : [];

    let rec = byNorm.get(norm);
    if (!rec) {
      rec = {
        key: makeCatalogKey(title),
        title,
        normalizedTitle: norm,
        count: 0,
        ratingSum: 0,
        lastDate: dayDateStr,
        lastMemo: dish.memo ? String(dish.memo).trim() : '',
        lastRating: rating,
        lastIngredients: cleanIngredients
      };
      byNorm.set(norm, rec);
    }

    rec.count += 1;
    rec.ratingSum += rating;
    if (!rec.lastDate || dayDateStr >= rec.lastDate) {
      rec.lastDate = dayDateStr;
      rec.title = title;
      if (dish.memo && String(dish.memo).trim()) rec.lastMemo = String(dish.memo).trim();
      rec.lastRating = rating;
      if (cleanIngredients.length > 0) rec.lastIngredients = cleanIngredients;
    }
  };

  // 1. Scan all saved weeks
  Object.keys(state.plansByWeek || {}).forEach((weekKey) => {
    const plan = state.plansByWeek[weekKey];
    if (!plan || !plan.days) return;
    const weekStart = parseISODate(plan.startDate || weekKey);
    Object.keys(plan.days).forEach((dayKey) => {
      const dayDateStr = formatDateToISO(getDayDateInWeek(weekStart, dayKey));
      const dayData = normalizeDayData(plan.days[dayKey]);
      dayData.dishes.forEach((dish) => registerOccurrence(dish, dayDateStr));
    });
  });

  // 2. Scan all history archives (deduplicated by date + dish name)
  (state.history || []).forEach((hist) => {
    if (!hist || !hist.plan || !hist.plan.days) return;
    const startStr = hist.startDate || hist.plan.startDate || formatDateToISO(new Date());
    const weekStart = parseISODate(startStr);
    Object.keys(hist.plan.days).forEach((dayKey) => {
      const dayDateStr = formatDateToISO(getDayDateInWeek(weekStart, dayKey));
      const dayData = normalizeDayData(hist.plan.days[dayKey]);
      dayData.dishes.forEach((dish) => registerOccurrence(dish, dayDateStr));
    });
  });

  // 3. Include catalog-only dishes (e.g. cleared from a week) so they stay discoverable
  Object.values(state.dishCatalog || {}).forEach((cat) => {
    if (!cat || !cat.title || cat.deleted) return;
    const norm = normalizeLookupName(cat.title);
    if (!norm || byNorm.has(norm)) return;
    byNorm.set(norm, {
      key: cat.key || makeCatalogKey(cat.title),
      title: cat.title,
      normalizedTitle: norm,
      count: Math.max(1, cat.count || 1),
      ratingSum: (cat.lastRating || 5) * Math.max(1, cat.count || 1),
      lastDate: cat.lastUsedAt || formatDateToISO(new Date()),
      lastMemo: cat.lastMemo || '',
      lastRating: cat.lastRating || 5,
      lastIngredients: Array.isArray(cat.lastIngredients) ? cat.lastIngredients : []
    });
  });

  const results = Array.from(byNorm.values()).map((rec) => {
    const catOverride = state.dishCatalog && state.dishCatalog[rec.key];
    const useManual = Boolean(catOverride && !catOverride.deleted && catOverride.editedManually);
    const effectiveRating = useManual && typeof catOverride.lastRating === 'number'
      ? catOverride.lastRating
      : (rec.count > 0 ? Math.round((rec.ratingSum / rec.count) * 10) / 10 : 5);
    const effectiveLastDate = (catOverride && !catOverride.deleted && catOverride.lastUsedAt && catOverride.lastUsedAt > rec.lastDate)
      ? catOverride.lastUsedAt
      : rec.lastDate;
    const daysSinceLast = diffDaysFromToday(effectiveLastDate);
    return {
      key: rec.key,
      title: useManual ? catOverride.title : rec.title,
      normalizedTitle: rec.normalizedTitle,
      count: rec.count,
      avgRating: effectiveRating,
      lastDate: effectiveLastDate,
      daysSinceLast,
      inCurrentWeek: currentWeekDishesSet.has(rec.normalizedTitle),
      lastMemo: useManual ? (catOverride.lastMemo || '') : rec.lastMemo,
      lastRating: useManual && typeof catOverride.lastRating === 'number' ? catOverride.lastRating : rec.lastRating,
      lastIngredients: useManual && Array.isArray(catOverride.lastIngredients) ? catOverride.lastIngredients : rec.lastIngredients
    };
  });

  return results;
}
window.computeDishAnalytics = computeDishAnalytics;

function getDishRanking({ sortBy = 'count', query = '' } = {}) {
  const all = computeDishAnalytics();
  const qHira = toHiragana(query);
  const filtered = qHira
    ? all.filter((item) => toHiragana(item.title).includes(qHira))
    : all;

  return filtered.sort((a, b) => {
    if (sortBy === 'recent') {
      if (a.lastDate !== b.lastDate) return String(b.lastDate).localeCompare(String(a.lastDate));
      return b.count - a.count;
    }
    if (sortBy === 'rating') {
      if (b.avgRating !== a.avgRating) return b.avgRating - a.avgRating;
      return b.count - a.count;
    }
    // Default: count desc -> lastDate desc -> avgRating desc
    if (b.count !== a.count) return b.count - a.count;
    if (a.lastDate !== b.lastDate) return String(b.lastDate).localeCompare(String(a.lastDate));
    return b.avgRating - a.avgRating;
  });
}

function getOverdueDishSuggestions({ minDays = 14 } = {}) {
  const all = computeDishAnalytics();
  const candidates = all.filter((item) => !item.inCurrentWeek);

  const scoreItem = (item) => (item.daysSinceLast * 1.5) + (item.count * 6) + (item.avgRating * 4);

  const overdue = candidates
    .filter((item) => item.daysSinceLast >= minDays)
    .sort((a, b) => scoreItem(b) - scoreItem(a));

  if (overdue.length > 0 || minDays === 0) {
    return { items: overdue, isFallback: false };
  }

  // Fallback when user just started and all dishes were made within minDays
  const fallback = [...candidates].sort((a, b) => {
    if (b.daysSinceLast !== a.daysSinceLast) return b.daysSinceLast - a.daysSinceLast;
    return scoreItem(b) - scoreItem(a);
  });
  return { items: fallback, isFallback: true };
}

function renderPlannerSuggestionsCard() {
  const card = document.getElementById('planner-suggestions-card');
  const body = document.getElementById('planner-suggestions-body');
  const listEl = document.getElementById('planner-suggestions-list');
  const badgeEl = document.getElementById('planner-suggestions-badge');
  const toggleBtn = document.getElementById('toggle-suggestions-btn');
  if (!card || !body || !listEl) return;

  const { items, isFallback } = getOverdueDishSuggestions({ minDays: state.suggestionMinDays || 14 });

  card.style.display = 'block';
  body.style.display = state.suggestionsCollapsed ? 'none' : 'block';
  if (toggleBtn) {
    toggleBtn.innerHTML = `<i data-lucide="${state.suggestionsCollapsed ? 'chevron-down' : 'chevron-up'}" style="width:12px;height:12px;"></i>`;
  }
  if (badgeEl) {
    if (items.length === 0) {
      badgeEl.innerText = '季節のおすすめあり';
    } else {
      badgeEl.innerText = isFallback
        ? '今週未登録からおすすめ'
        : `${state.suggestionMinDays}日以上ごぶさた (${items.length}品)`;
    }
  }

  if (items.length === 0) {
    listEl.innerHTML = '';
  } else {
    const startIdx = items.length > 3 ? (state.suggestionShuffleOffset % items.length) : 0;
    const picked = [];
    for (let i = 0; i < Math.min(3, items.length); i++) {
      picked.push(items[(startIdx + i) % items.length]);
    }

    listEl.innerHTML = picked.map((item) => `
      <div class="suggestion-mini-row">
        <div style="min-width:0;flex:1;">
          <div style="font-weight:800;font-size:0.88rem;color:var(--text-main);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
            ${escapeHtml(item.title)}
          </div>
          <div style="font-size:0.74rem;color:var(--text-muted);display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:2px;">
            <span class="overdue-days-pill">${item.daysSinceLast}日ぶり</span>
            <span>採用 ${item.count}回</span>
            <span style="color:#f59e0b;font-weight:700;">★${item.avgRating}</span>
          </div>
        </div>
        <button type="button" class="btn btn-indigo btn-sm add-suggested-dish-btn" data-dish-key="${escapeHtml(item.key)}" style="font-size:0.74rem;padding:5px 10px;white-space:nowrap;">
          <i data-lucide="plus" style="width:12px;height:12px;"></i> 今週に追加
        </button>
      </div>
    `).join('');

    listEl.querySelectorAll('.add-suggested-dish-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const dishKey = btn.getAttribute('data-dish-key');
        const target = computeDishAnalytics().find((d) => d.key === dishKey);
        if (target) openAddCatalogDishModal(target);
      });
    });
  }

  renderGeminiSeasonalSuggestionSlot('planner-gemini-suggestion');
}

function getCurrentSeasonInfo() {
  const month = new Date().getMonth() + 1;
  if (month >= 3 && month <= 5) return { month, season: '春' };
  if (month >= 6 && month <= 8) return { month, season: '夏' };
  if (month >= 9 && month <= 11) return { month, season: '秋' };
  return { month, season: '冬' };
}

function parseGeminiJsonPayload(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;
  const cleaned = rawText
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  return JSON.parse(cleaned);
}

async function resolveAvailableGeminiModels(apiKey, signal) {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`, { signal });
  if (!res.ok) return [];
  const data = await res.json();
  const models = Array.isArray(data && data.models) ? data.models : [];
  const excludedTerms = ['tts', 'image', 'audio', 'robotics', 'computer-use', 'embedding', 'aqa', 'vision'];

  const candidates = models
    .filter((m) => {
      if (!m || typeof m.name !== 'string') return false;
      const shortName = m.name.replace(/^models\//, '');
      const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
      if (!methods.includes('generateContent')) return false;
      if (!shortName.startsWith('gemini-')) return false;
      if (excludedTerms.some((term) => shortName.includes(term))) return false;
      return shortName.includes('flash') || shortName.includes('pro');
    })
    .map((m) => m.name.replace(/^models\//, ''));

  // Prefer non-lite Flash models, newest first
  candidates.sort((a, b) => {
    const score = (name) => {
      let s = 0;
      if (name.includes('flash')) s += 100;
      if (!name.includes('lite')) s += 20;
      if (name.includes('latest')) s += 15;
      if (!name.includes('exp') && !name.includes('preview')) s += 10;
      return s;
    };
    const diff = score(b) - score(a);
    if (diff !== 0) return diff;
    return b.localeCompare(a);
  });

  return candidates;
}

async function callGeminiGenerateContent(apiKey, modelName, prompt, parentSignal, attemptTimeoutMs = 25000) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const attemptController = new AbortController();
  const onParentAbort = () => attemptController.abort(parentSignal.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      attemptController.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  const attemptTimer = setTimeout(() => {
    attemptController.abort(new Error('attempt_timeout'));
  }, attemptTimeoutMs);

  try {
    return await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: attemptController.signal,
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.9
        }
      })
    });
  } finally {
    clearTimeout(attemptTimer);
    if (parentSignal) {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  }
}

function isRetryableGeminiStatus(status) {
  return status === 404 || status === 429 || status === 500 || status === 503 || status === 504;
}

function updateGeminiProgressUI() {
  document.querySelectorAll('.gemini-progress-bar').forEach((bar) => {
    bar.style.width = `${state.geminiProgressPercent}%`;
  });
  document.querySelectorAll('.gemini-progress-percent').forEach((el) => {
    el.innerText = `${state.geminiProgressPercent}%`;
  });
  document.querySelectorAll('.gemini-progress-label').forEach((el) => {
    el.innerText = state.geminiProgressText;
  });
  document.querySelectorAll('.gemini-progress-elapsed').forEach((el) => {
    el.innerText = `${state.geminiElapsedSec}秒経過`;
  });
}

async function fetchGeminiSeasonalDish() {
  const apiKey = (state.geminiApiKey || '').trim();
  if (!apiKey) {
    state.geminiError = 'Gemini APIキーが設定されていません。';
    renderGeminiSuggestionContainers();
    return;
  }

  if (state.geminiAbortController) {
    state.geminiAbortController.abort();
  }
  const abortController = new AbortController();
  state.geminiAbortController = abortController;

  const { month, season } = getCurrentSeasonInfo();
  state.geminiLoading = true;
  state.geminiError = '';
  state.geminiProgressPercent = 12;
  state.geminiProgressText = `Gemini に接続中...`;
  state.geminiElapsedSec = 0;
  renderGeminiSuggestionContainers();

  const startedAt = Date.now();
  const timeoutId = setTimeout(() => {
    abortController.abort(new Error('timeout'));
  }, 90000);

  const progressTimerId = setInterval(() => {
    if (!state.geminiLoading) return;
    state.geminiElapsedSec = Math.floor((Date.now() - startedAt) / 1000);
    if (state.geminiProgressPercent < 35) {
      state.geminiProgressPercent = Math.min(35, state.geminiProgressPercent + 5);
      state.geminiProgressText = `${season}の旬の食材を選定中...`;
    } else if (state.geminiProgressPercent < 65) {
      state.geminiProgressPercent = Math.min(65, state.geminiProgressPercent + 3);
      state.geminiProgressText = `簡単レシピを考案中...`;
    } else if (state.geminiProgressPercent < 88) {
      state.geminiProgressPercent = Math.min(88, state.geminiProgressPercent + 2);
      state.geminiProgressText = `食材リストを整理中...`;
    } else if (state.geminiProgressPercent < 95) {
      state.geminiProgressPercent += 1;
      state.geminiProgressText = `まもなく完了します...`;
    }
    updateGeminiProgressUI();
  }, 1000);

  try {
    const storesList = (state.stores || []).map((s) => `${s.id}:${s.name}`).join(', ');
    const excludeList = (state.geminiRecentTitles || []).slice(-5);
    const excludePrompt = excludeList.length > 0
      ? `なお、次の料理は直近で提案済みなので避けてください: ${excludeList.join('、')}`
      : '';

    const prompt = [
      `現在は${month}月（${season}）です。日本の家庭の夕食向けに、忙しい日でも簡単に作れる${season}の季節の料理を1品だけ提案してください。`,
      excludePrompt,
      `利用可能な購入スーパーID一覧: [${storesList}]`,
      '以下のJSONオブジェクト形式のみで回答してください（説明文やMarkdownは不要）:',
      '{',
      '  "title": "料理名（例: 白菜と豚バラのレンジ蒸し）",',
      '  "memo": "調理のコツや所要時間の短いメモ（30文字以内）",',
      '  "ingredients": [',
      '    { "name": "食材名と分量目安（例: 白菜 1/4玉）", "storeId": "上記スーパーIDのいずれか（不明ならother）" }',
      '  ]',
      '}'
    ].filter(Boolean).join('\n');

    const initialModels = [
      state.geminiResolvedModel,
      'gemini-flash-latest',
      'gemini-flash-lite-latest',
      'gemini-3.5-flash',
      'gemini-2.5-flash'
    ].filter((m, idx, arr) => m && arr.indexOf(m) === idx);

    let res = null;
    let usedModel = '';
    const tried = new Set();

    for (const modelName of initialModels) {
      if (abortController.signal.aborted) break;
      tried.add(modelName);
      try {
        res = await callGeminiGenerateContent(apiKey, modelName, prompt, abortController.signal);
        if (res.ok) {
          usedModel = modelName;
          break;
        }
        if (!isRetryableGeminiStatus(res.status)) break;
        state.geminiProgressText = `混雑中のため別モデルへ切替中...`;
        updateGeminiProgressUI();
      } catch (attemptErr) {
        if (abortController.signal.aborted) throw attemptErr;
        // Single-attempt timeout or transient network error: try next model
        state.geminiProgressText = `応答待ちのため別モデルへ切替中...`;
        updateGeminiProgressUI();
      }
    }

    // If initial candidates failed with retryable status/timeout, query available models and retry
    if ((!res || (!res.ok && isRetryableGeminiStatus(res.status))) && !abortController.signal.aborted) {
      state.geminiProgressText = '利用可能な別モデルを検索中...';
      updateGeminiProgressUI();
      const discovered = await resolveAvailableGeminiModels(apiKey, abortController.signal).catch(() => []);
      for (const modelName of discovered) {
        if (abortController.signal.aborted) break;
        if (tried.has(modelName)) continue;
        tried.add(modelName);
        try {
          res = await callGeminiGenerateContent(apiKey, modelName, prompt, abortController.signal);
          if (res.ok) {
            usedModel = modelName;
            break;
          }
          if (!isRetryableGeminiStatus(res.status)) break;
        } catch (attemptErr) {
          if (abortController.signal.aborted) throw attemptErr;
        }
      }
    }

    if (!res || !res.ok) {
      const status = res ? res.status : 'timeout';
      if (status === 503 || status === 429) {
        throw new Error(`現在 Gemini サーバーが混雑しています (${status})。少し待ってから「再試行」を押してください。`);
      }
      const errBody = res ? await res.text().catch(() => '') : '';
      throw new Error(`Gemini APIエラー (${status})${errBody ? ': ' + errBody.slice(0, 120) : ''}`);
    }

    if (usedModel) {
      state.geminiResolvedModel = usedModel;
      localStorage.setItem('gemini_resolved_model', usedModel);
    }

    state.geminiProgressPercent = 96;
    state.geminiProgressText = '提案を表示しています...';
    updateGeminiProgressUI();

    const data = await res.json();
    const text = data && data.candidates && data.candidates[0] &&
      data.candidates[0].content && data.candidates[0].content.parts &&
      data.candidates[0].content.parts[0] && data.candidates[0].content.parts[0].text;
    const parsed = parseGeminiJsonPayload(text);

    if (!parsed || typeof parsed.title !== 'string' || !parsed.title.trim()) {
      throw new Error('Geminiからの応答データを解析できませんでした。');
    }

    const validStoreIds = new Set((state.stores || []).map((s) => s.id));
    const defaultStoreId = (state.stores && state.stores[0]) ? state.stores[0].id : 'other';
    const cleanIngredients = Array.isArray(parsed.ingredients)
      ? parsed.ingredients
          .filter((i) => i && typeof i.name === 'string' && i.name.trim() !== '')
          .map((i) => ({
            name: i.name.trim(),
            storeId: validStoreIds.has(i.storeId) ? i.storeId : defaultStoreId
          }))
      : [];

    const dishTitle = parsed.title.trim();
    state.geminiSeasonalDish = {
      key: makeCatalogKey(dishTitle),
      title: dishTitle,
      lastMemo: typeof parsed.memo === 'string' ? parsed.memo.trim() : '',
      lastRating: 5,
      lastIngredients: cleanIngredients,
      seasonLabel: `${month}月・${season}の簡単メニュー`
    };
    state.geminiRecentTitles.push(dishTitle);
    if (state.geminiRecentTitles.length > 10) {
      state.geminiRecentTitles = state.geminiRecentTitles.slice(-10);
    }
  } catch (err) {
    if (err && err.name === 'AbortError') {
      const reason = abortController.signal.reason;
      if (reason instanceof Error && reason.message === 'timeout') {
        state.geminiError = '応答がタイムアウトしました（90秒）。もう一度お試しください。';
      } else {
        state.geminiError = '';
      }
    } else {
      console.warn('Gemini seasonal dish fetch error:', err);
      state.geminiError = err && err.message ? err.message : '季節メニューの取得に失敗しました。';
    }
  } finally {
    clearInterval(progressTimerId);
    clearTimeout(timeoutId);
    if (state.geminiAbortController === abortController) {
      state.geminiAbortController = null;
    }
    state.geminiLoading = false;
    state.geminiProgressPercent = 0;
    renderGeminiSuggestionContainers();
  }
}

function renderGeminiSuggestionContainers() {
  renderGeminiSeasonalSuggestionSlot('planner-gemini-suggestion');
  renderGeminiSeasonalSuggestionSlot('history-gemini-suggestion');
  if (window.lucide) window.lucide.createIcons();
}

function renderGeminiSeasonalSuggestionSlot(containerId) {
  const container = document.getElementById(containerId);
  if (!container) return;

  const hasKey = Boolean((state.geminiApiKey || '').trim());
  const { season } = getCurrentSeasonInfo();

  if (!hasKey) {
    container.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
        <div style="min-width:0;flex:1;">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <span class="gemini-badge"><i data-lucide="sparkles" style="width:11px;height:11px;"></i> Gemini ${escapeHtml(season)}の簡単メニュー</span>
          </div>
          <div style="font-size:0.78rem;color:var(--text-muted);margin-top:4px;">
            設定タブで Gemini API キーを登録すると、季節の簡単メニュー（食材付き）をAIが提案します。
          </div>
        </div>
        <button type="button" class="btn btn-secondary btn-sm gemini-open-settings-btn" style="font-size:0.74rem;padding:5px 10px;white-space:nowrap;">
          <i data-lucide="settings" style="width:12px;height:12px;"></i> 設定へ
        </button>
      </div>
    `;
    container.querySelector('.gemini-open-settings-btn')?.addEventListener('click', () => {
      switchTab('settings');
      setTimeout(() => document.getElementById('gemini-api-key-input')?.focus(), 100);
    });
    return;
  }

  if (state.geminiLoading) {
    const pct = state.geminiProgressPercent || 12;
    const label = state.geminiProgressText || `Gemini が${season}の簡単メニューを考案中...`;
    container.innerHTML = `
      <div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
          <div style="display:flex;align-items:center;gap:6px;font-size:0.8rem;font-weight:700;color:#6d28d9;min-width:0;flex:1;">
            <i data-lucide="loader-2" class="spin" style="width:15px;height:15px;flex-shrink:0;"></i>
            <span class="gemini-progress-label" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(label)}</span>
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
            <span class="gemini-progress-elapsed" style="font-size:0.72rem;color:var(--text-muted);font-weight:600;">${state.geminiElapsedSec || 0}秒経過</span>
            <span class="gemini-progress-percent" style="font-size:0.74rem;font-weight:800;color:#6d28d9;">${pct}%</span>
            <button type="button" class="btn btn-secondary btn-sm gemini-cancel-btn" style="font-size:0.7rem;padding:2px 8px;">中止</button>
          </div>
        </div>
        <div class="gemini-progress-track">
          <div class="gemini-progress-bar" style="width:${pct}%;"></div>
        </div>
      </div>
    `;
    container.querySelector('.gemini-cancel-btn')?.addEventListener('click', () => {
      if (state.geminiAbortController) {
        state.geminiAbortController.abort();
      }
    });
    return;
  }

  if (state.geminiError) {
    container.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
        <div style="min-width:0;flex:1;">
          <span class="gemini-badge"><i data-lucide="sparkles" style="width:11px;height:11px;"></i> Gemini ${escapeHtml(season)}の簡単メニュー</span>
          <div style="font-size:0.76rem;color:#e11d48;margin-top:4px;word-break:break-word;">${escapeHtml(state.geminiError)}</div>
        </div>
        <button type="button" class="btn btn-indigo btn-sm gemini-fetch-btn" style="font-size:0.74rem;padding:5px 10px;white-space:nowrap;">
          <i data-lucide="refresh-cw" style="width:12px;height:12px;"></i> 再試行
        </button>
      </div>
    `;
    container.querySelector('.gemini-fetch-btn')?.addEventListener('click', fetchGeminiSeasonalDish);
    return;
  }

  const dish = state.geminiSeasonalDish;
  if (!dish) {
    container.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
        <div style="min-width:0;flex:1;">
          <span class="gemini-badge"><i data-lucide="sparkles" style="width:11px;height:11px;"></i> Gemini ${escapeHtml(season)}の簡単メニュー</span>
          <div style="font-size:0.78rem;color:var(--text-muted);margin-top:4px;">
            今の季節にぴったりの簡単レシピ＆食材をAIが1品提案します。
          </div>
        </div>
        <button type="button" class="btn btn-indigo btn-sm gemini-fetch-btn" style="font-size:0.74rem;padding:5px 10px;white-space:nowrap;">
          <i data-lucide="sparkles" style="width:12px;height:12px;"></i> 季節メニューを提案
        </button>
      </div>
    `;
    container.querySelector('.gemini-fetch-btn')?.addEventListener('click', fetchGeminiSeasonalDish);
    return;
  }

  const ings = Array.isArray(dish.lastIngredients) ? dish.lastIngredients : [];
  container.innerHTML = `
    <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:8px;flex-wrap:wrap;">
      <div style="min-width:0;flex:1;">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:3px;">
          <span class="gemini-badge"><i data-lucide="sparkles" style="width:11px;height:11px;"></i> Gemini ${escapeHtml(dish.seasonLabel || season)}</span>
        </div>
        <div class="gemini-dish-title" style="font-weight:800;font-size:0.92rem;color:var(--text-main);">
          ${escapeHtml(dish.title)}
        </div>
        ${dish.lastMemo ? `
          <div style="font-size:0.75rem;color:var(--text-muted);margin-top:2px;">
            💡 ${escapeHtml(dish.lastMemo)}
          </div>
        ` : ''}
        ${ings.length > 0 ? `
          <div class="gemini-ing-list">
            ${ings.map((ing) => `<span class="gemini-ing-chip">${escapeHtml(ing.name)}</span>`).join('')}
          </div>
        ` : ''}
      </div>
      <div style="display:flex;flex-direction:column;gap:5px;flex-shrink:0;">
        <button type="button" class="btn btn-indigo btn-sm gemini-add-to-week-btn" style="font-size:0.74rem;padding:5px 10px;white-space:nowrap;">
          <i data-lucide="plus" style="width:12px;height:12px;"></i> 今週に追加
        </button>
        <button type="button" class="btn btn-secondary btn-sm gemini-fetch-btn" style="font-size:0.72rem;padding:4px 8px;white-space:nowrap;">
          <i data-lucide="refresh-cw" style="width:11px;height:11px;"></i> 別のを提案
        </button>
      </div>
    </div>
  `;

  container.querySelector('.gemini-add-to-week-btn')?.addEventListener('click', () => {
    openAddCatalogDishModal(dish);
  });
  container.querySelector('.gemini-fetch-btn')?.addEventListener('click', fetchGeminiSeasonalDish);
}

function switchHistorySubtab(subtabId) {
  state.activeHistorySubtab = subtabId || 'archive';
  document.querySelectorAll('.history-subtab').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-history-tab') === state.activeHistorySubtab);
  });
  document.querySelectorAll('.history-subpanel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `history-panel-${state.activeHistorySubtab}`);
  });
  renderHistoryPage();
}

function renderHistoryPage() {
  document.querySelectorAll('.history-subtab').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-history-tab') === state.activeHistorySubtab);
  });
  document.querySelectorAll('.history-subpanel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `history-panel-${state.activeHistorySubtab}`);
  });

  renderHistoryArchiveList();
  renderHistoryRankingList();
  renderHistorySuggestionsList();
  renderHistoryCatalogList();
  if (window.lucide) window.lucide.createIcons();
}

function renderHistoryCatalogList() {
  const container = document.getElementById('history-catalog-container');
  const countLabel = document.getElementById('catalog-count-label');
  if (!container) return;

  const allEntries = Object.values(state.dishCatalog || {})
    .filter((cat) => cat && cat.title && !cat.deleted);

  const query = (state.catalogSearchQuery || '').trim();
  const qHira = toHiragana(query);
  const filtered = qHira
    ? allEntries.filter((cat) => {
        if (toHiragana(cat.title).includes(qHira)) return true;
        if (cat.lastMemo && toHiragana(cat.lastMemo).includes(qHira)) return true;
        return Array.isArray(cat.lastIngredients) &&
          cat.lastIngredients.some((ing) => ing && ing.name && toHiragana(ing.name).includes(qHira));
      })
    : allEntries;

  const sortBy = state.catalogSortBy || 'recent';
  const sorted = [...filtered].sort((a, b) => {
    if (sortBy === 'count') {
      if ((b.count || 1) !== (a.count || 1)) return (b.count || 1) - (a.count || 1);
      return String(b.lastUsedAt || '').localeCompare(String(a.lastUsedAt || ''));
    }
    if (sortBy === 'rating') {
      const rA = typeof a.lastRating === 'number' ? a.lastRating : 5;
      const rB = typeof b.lastRating === 'number' ? b.lastRating : 5;
      if (rB !== rA) return rB - rA;
      return (b.count || 1) - (a.count || 1);
    }
    if (sortBy === 'title') {
      return toHiragana(a.title).localeCompare(toHiragana(b.title), 'ja');
    }
    // Default: recent
    const dateCmp = String(b.lastUsedAt || '').localeCompare(String(a.lastUsedAt || ''));
    if (dateCmp !== 0) return dateCmp;
    return (b.count || 1) - (a.count || 1);
  });

  if (countLabel) {
    countLabel.innerText = qHira
      ? `検索結果: ${sorted.length}品 (全${allEntries.length}品)`
      : `登録料理: ${allEntries.length}品`;
  }

  if (sorted.length === 0) {
    container.innerHTML = `
      <div class="history-card" style="text-align:center;padding:28px 16px;color:var(--text-muted);">
        <i data-lucide="book-open" style="width:28px;height:28px;opacity:0.45;margin-bottom:8px;"></i>
        <div style="font-weight:700;font-size:0.9rem;">
          ${qHira ? '該当する料理がデータベースに見つかりません' : '料理データベースがまだ空です'}
        </div>
        <div style="font-size:0.8rem;margin-top:4px;">
          「＋ 新しい料理を登録」または献立の入力で自動登録されます。
        </div>
      </div>
    `;
    return;
  }

  const storeMap = new Map((state.stores || []).map((s) => [s.id, s.name]));

  container.innerHTML = sorted.map((cat) => {
    const ings = Array.isArray(cat.lastIngredients) ? cat.lastIngredients : [];
    const ratingVal = typeof cat.lastRating === 'number' ? cat.lastRating : 5;
    const lastDateStr = cat.lastUsedAt || '-';
    return `
      <div class="catalog-dish-card" data-catalog-key="${escapeHtml(cat.key)}">
        <div class="catalog-dish-header">
          <div style="min-width:0;flex:1;">
            <div style="font-weight:800;font-size:0.96rem;color:var(--text-main);word-break:break-word;">
              ${escapeHtml(cat.title)}
            </div>
            <div style="font-size:0.75rem;color:var(--text-muted);display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:3px;">
              <span style="color:#f59e0b;font-weight:700;">★${ratingVal}</span>
              <span>採用 ${cat.count || 1}回</span>
              <span>最終: ${escapeHtml(lastDateStr)}</span>
            </div>
          </div>
          <div class="catalog-dish-actions">
            <button type="button" class="btn btn-secondary btn-sm edit-catalog-dish-btn" data-dish-key="${escapeHtml(cat.key)}" style="font-size:0.75rem;padding:5px 9px;">
              <i data-lucide="edit-3" style="width:12px;height:12px;"></i> 編集
            </button>
            <button type="button" class="btn btn-indigo btn-sm add-catalog-to-week-btn" data-dish-key="${escapeHtml(cat.key)}" style="font-size:0.75rem;padding:5px 9px;">
              <i data-lucide="plus" style="width:12px;height:12px;"></i> 今週へ
            </button>
            <button type="button" class="btn btn-secondary btn-sm delete-catalog-dish-btn" data-dish-key="${escapeHtml(cat.key)}" title="削除" aria-label="料理を削除" style="color:var(--accent-danger);border-color:var(--accent-danger-border);padding:5px 8px;">
              <i data-lucide="trash-2" style="width:13px;height:13px;"></i>
            </button>
          </div>
        </div>
        ${cat.lastMemo ? `
          <div style="font-size:0.78rem;color:var(--text-muted);margin-top:6px;background:#fff8f9;padding:5px 8px;border-radius:6px;">
            📝 ${escapeHtml(cat.lastMemo)}
          </div>
        ` : ''}
        ${ings.length > 0 ? `
          <div class="catalog-ing-list">
            ${ings.map((ing) => `
              <span class="catalog-ing-chip">
                ${escapeHtml(ing.name)}
                <span style="color:var(--text-muted);font-weight:500;">(${escapeHtml(storeMap.get(ing.storeId) || 'その他')})</span>
              </span>
            `).join('')}
          </div>
        ` : ''}
      </div>
    `;
  }).join('');

  container.querySelectorAll('.edit-catalog-dish-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      openCatalogDishModal(btn.getAttribute('data-dish-key'));
    });
  });

  container.querySelectorAll('.add-catalog-to-week-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-dish-key');
      const cat = state.dishCatalog[key];
      if (!cat || cat.deleted) return;
      openAddCatalogDishModal({
        key: cat.key,
        title: cat.title,
        lastMemo: cat.lastMemo || '',
        lastRating: typeof cat.lastRating === 'number' ? cat.lastRating : 5,
        lastIngredients: Array.isArray(cat.lastIngredients) ? cat.lastIngredients : []
      });
    });
  });

  container.querySelectorAll('.delete-catalog-dish-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-dish-key');
      const cat = state.dishCatalog[key];
      if (!cat) return;
      if (!confirm(`料理データベースから「${cat.title}」を削除しますか？\n（過去の週アーカイブ記録自体は残ります）`)) return;
      if (state.deleteCatalogDish(key)) {
        renderApp();
        showToast(`「${cat.title}」を料理DBから削除しました`);
      }
    });
  });
}

function updateCatalogModalStarUI(rating) {
  state.editingCatalogRating = rating;
  const starWrap = document.getElementById('catalog-dish-star-rating');
  if (!starWrap) return;
  starWrap.querySelectorAll('.star').forEach((el) => {
    const val = parseInt(el.getAttribute('data-rating'), 10);
    el.classList.toggle('filled', val <= rating);
  });
}

function renderCatalogModalIngredients() {
  const container = document.getElementById('catalog-dish-ings-container');
  if (!container) return;

  const sortedStores = getSortedStoresByUsage();
  const defaultStoreId = sortedStores[0] ? sortedStores[0].id : 'other';

  if (state.editingCatalogIngredients.length === 0) {
    container.innerHTML = `<div style="font-size:0.78rem;color:var(--text-muted);padding:6px 0;">登録されている食材はありません。「＋」で追加できます。</div>`;
    return;
  }

  container.innerHTML = state.editingCatalogIngredients.map((ing, idx) => `
    <div class="form-group" style="display:flex;gap:6px;align-items:center;margin-bottom:6px;">
      <input type="text" class="form-input catalog-ing-name-input" value="${escapeHtml(ing.name || '')}" placeholder="食材名 (例: 豚コマ 200g)" data-ing-idx="${idx}" style="padding:6px 10px;font-size:0.85rem;">
      <select class="form-select catalog-ing-store-select" data-ing-idx="${idx}" style="width:120px;padding:6px 10px;font-size:0.85rem;">
        ${sortedStores.map((s) => `
          <option value="${s.id}" ${(ing.storeId || defaultStoreId) === s.id ? 'selected' : ''}>${escapeHtml(s.name)}</option>
        `).join('')}
      </select>
      <button type="button" class="btn btn-secondary btn-sm remove-catalog-ing-btn" data-ing-idx="${idx}" title="食材を削除" aria-label="食材を削除" style="color:var(--accent-danger);padding:6px 8px;flex-shrink:0;">
        <i data-lucide="trash-2" style="width:14px;height:14px;"></i>
      </button>
    </div>
  `).join('');

  if (window.lucide) window.lucide.createIcons();

  container.querySelectorAll('.catalog-ing-name-input').forEach((input) => {
    const idx = parseInt(input.getAttribute('data-ing-idx'), 10);
    input.addEventListener('input', (e) => {
      if (state.editingCatalogIngredients[idx]) {
        state.editingCatalogIngredients[idx].name = e.target.value;
      }
    });
    attachAutocomplete(input, {
      getCandidates: (query) => getItemAutocompleteCandidates(query, 'ingredient'),
      onSelect: (candidate) => {
        if (!state.editingCatalogIngredients[idx]) return;
        state.editingCatalogIngredients[idx].name = candidate.name;
        input.value = candidate.name;
        if (candidate.lastStoreId && state.stores.some((s) => s.id === candidate.lastStoreId)) {
          state.editingCatalogIngredients[idx].storeId = candidate.lastStoreId;
          const rowSelect = container.querySelector(`.catalog-ing-store-select[data-ing-idx="${idx}"]`);
          if (rowSelect) rowSelect.value = candidate.lastStoreId;
        }
      }
    });
  });

  container.querySelectorAll('.catalog-ing-store-select').forEach((select) => {
    const idx = parseInt(select.getAttribute('data-ing-idx'), 10);
    select.addEventListener('change', (e) => {
      if (state.editingCatalogIngredients[idx]) {
        state.editingCatalogIngredients[idx].storeId = e.target.value;
      }
    });
  });

  container.querySelectorAll('.remove-catalog-ing-btn').forEach((btn) => {
    const idx = parseInt(btn.getAttribute('data-ing-idx'), 10);
    btn.addEventListener('click', () => {
      state.editingCatalogIngredients.splice(idx, 1);
      renderCatalogModalIngredients();
    });
  });
}

function openCatalogDishModal(dishKey = null) {
  const modal = document.getElementById('catalog-dish-modal');
  const titleLabel = document.getElementById('catalog-modal-title');
  const titleInput = document.getElementById('catalog-dish-title-input');
  const memoInput = document.getElementById('catalog-dish-memo-input');
  const deleteBtn = document.getElementById('delete-catalog-dish-btn');
  if (!modal || !titleInput || !memoInput) return;

  const existing = dishKey ? state.dishCatalog[dishKey] : null;
  state.editingCatalogKey = existing && !existing.deleted ? existing.key : null;

  if (titleLabel) {
    titleLabel.innerText = state.editingCatalogKey ? '料理データベースの編集' : '新しい料理をDBに登録';
  }
  titleInput.value = existing && !existing.deleted ? (existing.title || '') : '';
  memoInput.value = existing && !existing.deleted ? (existing.lastMemo || '') : '';
  updateCatalogModalStarUI(existing && !existing.deleted && typeof existing.lastRating === 'number' ? existing.lastRating : 5);

  const sortedStores = getSortedStoresByUsage();
  const defaultStoreId = sortedStores[0] ? sortedStores[0].id : 'other';
  state.editingCatalogIngredients = existing && !existing.deleted && Array.isArray(existing.lastIngredients)
    ? existing.lastIngredients.map((i) => ({ name: i.name || '', storeId: i.storeId || defaultStoreId }))
    : [];

  if (deleteBtn) {
    deleteBtn.style.display = state.editingCatalogKey ? 'flex' : 'none';
  }

  renderCatalogModalIngredients();
  modal.classList.add('active');
  if (window.lucide) window.lucide.createIcons();
  setTimeout(() => titleInput.focus(), 50);
}

function closeCatalogDishModal() {
  const modal = document.getElementById('catalog-dish-modal');
  if (modal) modal.classList.remove('active');
  if (typeof hideAutocomplete === 'function') hideAutocomplete();
}

function renderHistoryRankingList() {
  const container = document.getElementById('history-ranking-container');
  if (!container) return;

  const ranking = getDishRanking({
    sortBy: state.rankingSortBy || 'count',
    query: state.rankingSearchQuery || ''
  });

  if (ranking.length === 0) {
    container.innerHTML = `
      <div style="text-align:center;padding:36px 16px;color:var(--text-muted);">
        <i data-lucide="trophy" style="width:44px;height:44px;margin-bottom:10px;opacity:0.45;"></i>
        <p>${state.rankingSearchQuery ? '該当するメニューが見つかりませんでした。' : '献立を登録すると採用回数ランキングが自動で集計されます。'}</p>
      </div>
    `;
    return;
  }

  container.innerHTML = ranking.map((item, idx) => {
    const rankNum = idx + 1;
    const rankClass = rankNum <= 3 ? `rank-${rankNum}` : '';
    const ingPreview = (item.lastIngredients || []).slice(0, 3).map((i) => i.name).join('、');
    return `
      <div class="ranking-card" data-dish-key="${escapeHtml(item.key)}">
        <div class="ranking-left">
          <div class="rank-badge ${rankClass}">${rankNum}</div>
          <div style="min-width:0;flex:1;">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <span class="ranking-dish-title" style="font-weight:800;font-size:0.95rem;color:var(--text-main);">${escapeHtml(item.title)}</span>
              <span class="ranking-count-pill">${item.count}回</span>
            </div>
            <div style="font-size:0.76rem;color:var(--text-muted);margin-top:3px;display:flex;gap:8px;flex-wrap:wrap;">
              <span style="color:#f59e0b;font-weight:700;">★${item.avgRating}</span>
              <span>前回: ${escapeHtml(item.lastDate)} (${item.daysSinceLast}日前)</span>
            </div>
            ${ingPreview ? `<div style="font-size:0.72rem;color:var(--text-subtle);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">主な食材: ${escapeHtml(ingPreview)}</div>` : ''}
          </div>
        </div>
        <button type="button" class="btn btn-indigo btn-sm add-ranked-dish-btn" data-dish-key="${escapeHtml(item.key)}" style="font-size:0.74rem;padding:6px 10px;white-space:nowrap;">
          <i data-lucide="plus" style="width:12px;height:12px;"></i> 今週に追加
        </button>
      </div>
    `;
  }).join('');

  container.querySelectorAll('.add-ranked-dish-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const dishKey = btn.getAttribute('data-dish-key');
      const target = ranking.find((d) => d.key === dishKey);
      if (target) openAddCatalogDishModal(target);
    });
  });
}

function renderHistorySuggestionsList() {
  const container = document.getElementById('history-suggestions-container');
  if (!container) return;

  document.querySelectorAll('.suggestion-days-chip').forEach((chip) => {
    chip.classList.toggle('active', parseInt(chip.getAttribute('data-days'), 10) === (state.suggestionMinDays || 0));
  });

  const { items, isFallback } = getOverdueDishSuggestions({ minDays: state.suggestionMinDays || 0 });
  renderGeminiSeasonalSuggestionSlot('history-gemini-suggestion');

  if (items.length === 0) {
    container.innerHTML = `
      <div style="text-align:center;padding:36px 16px;color:var(--text-muted);">
        <i data-lucide="sparkles" style="width:44px;height:44px;margin-bottom:10px;opacity:0.45;"></i>
        <p>提案できる未登録メニューがありません（すべての過去メニューが今週の献立に入っています）。</p>
      </div>
    `;
    return;
  }

  const noticeHtml = isFallback
    ? `<div style="font-size:0.8rem;color:#b45309;background:#fffbeb;border:1px solid #fde68a;border-radius:var(--radius-sm);padding:8px 12px;margin-bottom:12px;">${state.suggestionMinDays}日以上ごぶさたのメニューがまだないため、今週まだ入っていない過去メニューから提案しています。</div>`
    : '';

  container.innerHTML = noticeHtml + items.map((item) => `
    <div class="ranking-card suggestion-card" data-dish-key="${escapeHtml(item.key)}">
      <div style="min-width:0;flex:1;">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <span class="suggestion-dish-title" style="font-weight:800;font-size:0.95rem;color:var(--text-main);">${escapeHtml(item.title)}</span>
          <span class="overdue-days-pill">${item.daysSinceLast}日ぶり</span>
        </div>
        <div style="font-size:0.76rem;color:var(--text-muted);margin-top:3px;display:flex;gap:8px;flex-wrap:wrap;">
          <span>これまで ${item.count}回採用</span>
          <span style="color:#f59e0b;font-weight:700;">★${item.avgRating}</span>
          <span>最終: ${escapeHtml(item.lastDate)}</span>
        </div>
      </div>
      <button type="button" class="btn btn-indigo btn-sm add-suggested-dish-btn" data-dish-key="${escapeHtml(item.key)}" style="font-size:0.74rem;padding:6px 10px;white-space:nowrap;">
        <i data-lucide="plus" style="width:12px;height:12px;"></i> 今週に追加
      </button>
    </div>
  `).join('');

  container.querySelectorAll('.add-suggested-dish-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const dishKey = btn.getAttribute('data-dish-key');
      const target = items.find((d) => d.key === dishKey);
      if (target) openAddCatalogDishModal(target);
    });
  });
}

function renderHistoryArchiveList() {
  const container = document.getElementById('history-list-container');
  if (!container) return;

  if (!state.history || state.history.length === 0) {
    container.innerHTML = `
      <div style="text-align:center;padding:40px 16px;color:var(--text-muted);">
        <i data-lucide="archive" style="width:48px;height:48px;margin-bottom:12px;opacity:0.5;"></i>
        <p>保存された献立の履歴はありません。献立を編集・保存すると自動で記録されます。</p>
      </div>
    `;
    return;
  }

  let html = '';
  state.history.forEach(hist => {
    const dateStr = formatDateRange(hist.startDate || hist.plan.startDate);
    const autoBadge = hist.isAuto ? `<span class="auto-history-badge">自動保存</span>` : '';
    
    html += `
      <div class="history-card">
        <div class="history-header">
          <div>
            <div class="history-date">${escapeHtml(hist.title || '過去のディナー献立')}${autoBadge}</div>
            <div style="font-size:0.8rem;color:var(--text-muted);">${dateStr}</div>
          </div>
          <div style="display:flex;gap:6px;">
            <button class="btn btn-indigo btn-sm restore-hist-btn" data-hist-id="${hist.id}">
              <i data-lucide="copy" style="width:14px;height:14px;"></i> 今週に複製
            </button>
            <button class="btn btn-secondary btn-sm delete-hist-btn" data-hist-id="${hist.id}" style="color:var(--accent-danger);border-color:var(--accent-danger-border);">
              <i data-lucide="trash-2" style="width:14px;height:14px;"></i> 削除
            </button>
          </div>
        </div>

        <div class="history-menu-grid">
          ${getOrderedDaysOfWeek().map(d => {
            const dayRaw = hist.plan && hist.plan.days ? hist.plan.days[d.key] : null;
            const dayData = normalizeDayData(dayRaw);
            const validDishes = dayData.dishes.filter(dish => dish && typeof dish.title === 'string' && dish.title.trim() !== '');
            const dishTitleStr = validDishes.map(dish => dish.title.trim()).join(' / ');
            const mainRating = validDishes.length > 0 && typeof validDishes[0].rating === 'number' ? validDishes[0].rating : 5;
            return `
              <div class="history-menu-item" style="display:flex;flex-direction:column;justify-content:space-between;gap:6px;">
                <div>
                  <div class="history-day" style="display:flex;align-items:center;justify-content:space-between;">
                    <span>${d.short}曜 <span style="color:#ffb703;">${'★'.repeat(mainRating)}</span></span>
                  </div>
                  <div class="history-dish" style="font-weight:700;">${escapeHtml(dishTitleStr || '-')}</div>
                </div>
                ${dishTitleStr ? `
                  <button class="btn btn-secondary btn-sm copy-hist-day-btn" data-hist-id="${hist.id}" data-day-key="${d.key}" style="font-size:0.72rem;padding:3px 8px;align-self:flex-start;color:var(--accent-indigo);border-color:rgba(99,102,241,0.3);margin-top:4px;font-weight:700;">
                    <i data-lucide="copy" style="width:11px;height:11px;"></i> 今週にコピー
                  </button>
                ` : ''}
              </div>
            `;
          }).join('')}
        </div>
      </div>
    `;
  });

  container.innerHTML = html;
  if (window.lucide) window.lucide.createIcons();

  container.querySelectorAll('.copy-hist-day-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const histId = btn.getAttribute('data-hist-id');
      const dayKey = btn.getAttribute('data-day-key');
      openCopyHistoryDayModal(histId, dayKey);
    });
  });

  container.querySelectorAll('.restore-hist-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const histId = btn.getAttribute('data-hist-id');
      const targetHist = state.history.find(h => h.id === histId);
      if (targetHist && confirm('この過去の週の献立を全曜日まるごと現在の「今週の献立」に上書き複製しますか？')) {
        state.currentPlan.days = JSON.parse(JSON.stringify(targetHist.plan.days));
        state.saveLocal({ scope: 'weekFull', weekStartDate: state.selectedWeekStartDate });
        showToast('過去の週の献立を全曜日まるごとコピーしました！');
        switchTab('planner');
      }
    });
  });

  container.querySelectorAll('.delete-hist-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const histId = btn.getAttribute('data-hist-id');
      const targetHist = state.history.find(h => h.id === histId);
      if (targetHist && confirm(`履歴「${targetHist.title || '過去の献立'}」を削除してもよろしいですか？`)) {
        state.history = state.history.filter(h => h.id !== histId);
        state.saveLocal({ scope: 'historyDelete', histId });
        showToast('履歴を削除しました');
        renderHistoryPage();
      }
    });
  });
}

/* ==========================================================================
   4. Google Cloud Shared DB & Settings Page Render
   ========================================================================== */
function renderSettingsPage() {
  const householdInput = document.getElementById('cloud-household-id-input');
  if (householdInput && document.activeElement !== householdInput) {
    householdInput.value = cloudDb.getHouseholdId();
  }

  const configInput = document.getElementById('cloud-firebase-config-input');
  if (configInput && document.activeElement !== configInput) {
    configInput.value = cloudDb.getConfigDisplayString();
  }

  updateCloudSettingsStatusUI();
  
  const startDaySelect = document.getElementById('start-day-select');
  if (startDaySelect) {
    startDaySelect.value = state.startDayOfWeek || 'mon';
  }

  const colorVisionSelect = document.getElementById('color-vision-select');
  if (colorVisionSelect) {
    colorVisionSelect.value = COLOR_VISION_MODES[state.colorVisionMode] ? state.colorVisionMode : 'standard';
  }

  renderStoreTagsManageList();

  const geminiInput = document.getElementById('gemini-api-key-input');
  const geminiStatus = document.getElementById('gemini-key-status');
  if (geminiInput && document.activeElement !== geminiInput) {
    geminiInput.value = state.geminiApiKey || '';
  }
  if (geminiStatus) {
    const hasKey = Boolean((state.geminiApiKey || '').trim());
    geminiStatus.innerText = hasKey ? '設定済み' : '未設定';
    geminiStatus.style.background = hasKey ? '#ecfdf5' : '#fff0f3';
    geminiStatus.style.color = hasKey ? '#059669' : '#be123c';
  }

  const debugToggle = document.getElementById('debug-mode-toggle');
  const debugPanel = document.getElementById('debug-panel');
  if (debugToggle && debugPanel) {
    debugToggle.checked = Boolean(state.debugMode);
    debugPanel.style.display = state.debugMode ? 'block' : 'none';
    if (state.debugMode && state.activeTab === 'settings') {
      fetchAndDisplayDebugJson();
    }
  }
}

async function fetchAndDisplayDebugJson() {
  const container = document.getElementById('debug-json-container');
  const info = document.getElementById('debug-status-info');
  if (!container) return;

  if (!cloudDb.isSignedIn()) {
    if (info) info.innerText = 'ステータス: 未ログイン (認証を行ってください)';
    container.innerText = 'Google Cloud 共有DBに未ログインのためデータを表示できません。「Googleアカウントでログイン」を行ってください。';
    return;
  }

  try {
    if (info) info.innerText = 'ステータス: 取得中...';
    container.innerText = `Cloud Firestore (households/${cloudDb.getHouseholdId()}) からデータを取得しています...`;
    
    const rawData = await cloudDb.fetchAllRemoteSnapshot();
    state.lastDebugData = rawData;
    
    if (info) info.innerText = `ステータス: 取得成功 (${new Date().toLocaleTimeString()} 取得)`;
    container.innerText = JSON.stringify(rawData, null, 2);
  } catch (err) {
    if (info) info.innerText = 'ステータス: 取得失敗';
    container.innerText = `Cloud Firestore からのデータ取得でエラーが発生しました:\n${err.message}`;
  }
}

function renderStoreTagsManageList() {
  const container = document.getElementById('store-tags-manage-list');
  if (!container) return;

  const sortedStores = getSortedStoresByUsage();
  container.innerHTML = sortedStores.map(store => `
    <div class="ingredient-chip" style="padding:6px 12px;display:inline-flex;align-items:center;gap:6px;">
      <span class="store-tag ${store.cssClass || 'tag-other'}" style="${store.color ? `background-color: ${store.color};` : ''}">${escapeHtml(store.name)}</span>
      <button class="delete-store-btn" data-store-id="${store.id}" style="background:none;border:none;color:var(--accent-danger);cursor:pointer;display:inline-flex;align-items:center;padding:2px;" title="店舗タグ「${escapeHtml(store.name)}」を削除">
        <i data-lucide="x" style="width:14px;height:14px;"></i>
      </button>
    </div>
  `).join('');

  if (window.lucide) window.lucide.createIcons();

  container.querySelectorAll('.delete-store-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const storeId = btn.getAttribute('data-store-id');
      const storeObj = state.stores.find(s => s.id === storeId);
      if (!storeObj) return;

      if (state.stores.length <= 1) {
        alert('最低1つの店舗タグを残す必要があります。');
        return;
      }

      if (confirm(`店舗タグ「${storeObj.name}」を削除しますか？`)) {
        state.stores = state.stores.filter(s => s.id !== storeId);
        state.saveLocal({ scope: 'meta' });
        showToast(`店舗タグ「${storeObj.name}」を削除しました`);
        renderApp();
      }
    });
  });
}

/* ==========================================================================
   Modal & Event Handlers
   ========================================================================== */
function setupEventListeners() {
  // Week navigation button handlers
  const prevWeekBtn = document.getElementById('prev-week-btn');
  if (prevWeekBtn) {
    prevWeekBtn.addEventListener('click', (e) => {
      e.preventDefault();
      state.changeSelectedWeek(-7);
    });
  }

  const nextWeekBtn = document.getElementById('next-week-btn');
  if (nextWeekBtn) {
    nextWeekBtn.addEventListener('click', (e) => {
      e.preventDefault();
      state.changeSelectedWeek(7);
    });
  }

  const todayWeekBtn = document.getElementById('today-week-btn');
  if (todayWeekBtn) {
    todayWeekBtn.addEventListener('click', (e) => {
      e.preventDefault();
      state.jumpToCurrentWeek();
    });
  }

  const dateNavEl = document.querySelector('.date-navigator');
  const weekDatePicker = document.getElementById('week-date-picker');

  if (dateNavEl && weekDatePicker) {
    dateNavEl.addEventListener('click', (e) => {
      if (e.target !== weekDatePicker) {
        if (typeof weekDatePicker.showPicker === 'function') {
          try { weekDatePicker.showPicker(); } catch (err) { weekDatePicker.click(); }
        } else {
          weekDatePicker.click();
        }
      }
    });

    weekDatePicker.addEventListener('change', (e) => {
      if (e.target.value) {
        state.selectWeekByDate(e.target.value);
      }
    });

    weekDatePicker.addEventListener('input', (e) => {
      if (e.target.value) {
        state.selectWeekByDate(e.target.value);
      }
    });
  }

  // Start day of week setting handler
  const startDaySelect = document.getElementById('start-day-select');
  if (startDaySelect) {
    startDaySelect.addEventListener('change', (e) => {
      state.startDayOfWeek = e.target.value;
      const aligned = getWeekStartDate(parseISODate(state.selectedWeekStartDate), state.startDayOfWeek);
      state.selectedWeekStartDate = formatDateToISO(aligned);
      state.ensureWeekPlan(state.selectedWeekStartDate);
      localStorage.setItem('week_start_day', state.startDayOfWeek);
      state.saveLocal({ scope: 'meta' });
      renderApp();
      const selectedDayObj = DAYS_OF_WEEK_BASE.find(d => d.key === state.startDayOfWeek);
      showToast(`献立の開始曜日を「${selectedDayObj ? selectedDayObj.label : ''}」に変更しました！`);
    });
  }

  // Color vision mode setting handler (local per device)
  const colorVisionSelect = document.getElementById('color-vision-select');
  if (colorVisionSelect) {
    colorVisionSelect.addEventListener('change', (e) => {
      const nextMode = applyColorVisionMode(e.target.value);
      state.colorVisionMode = nextMode;
      localStorage.setItem('color_vision_mode', nextMode);
      const label = COLOR_VISION_MODES[nextMode]?.label || nextMode;
      showToast(`配色モードを「${label}」に変更しました！`);
    });
  }

  // Global Add Dish Header Button
  const addDishGlobalBtn = document.getElementById('add-dish-global-btn');
  if (addDishGlobalBtn) {
    addDishGlobalBtn.addEventListener('click', () => {
      openEditDayModal('mon');
    });
  }

  // Clear all plan (do not overwrite auto-archive with empty week)
  const clearAllPlanBtn = document.getElementById('clear-all-plan-btn');
  if (clearAllPlanBtn) {
    clearAllPlanBtn.addEventListener('click', () => {
      if (confirm('今週の全曜日の献立と食材をすべて一括クリア（リセット）してもよろしいですか？')) {
        const daysKeys = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
        daysKeys.forEach(k => {
          state.currentPlan.days[k] = {
            dishes: [{
              id: 'dish_' + Date.now() + Math.random().toString(36).substr(2, 4),
              title: '',
              memo: '',
              rating: 5,
              ingredients: []
            }]
          };
        });
        state.saveLocal({ scope: 'weekFull', weekStartDate: state.selectedWeekStartDate, skipAutoArchive: true });
        renderApp();
        showToast('今週の献立と食材を一括クリアしました');
      }
    });
  }

  // Planner Suggestions Card controls
  const shuffleSuggestionsBtn = document.getElementById('shuffle-suggestions-btn');
  if (shuffleSuggestionsBtn) {
    shuffleSuggestionsBtn.addEventListener('click', () => {
      state.suggestionShuffleOffset = (state.suggestionShuffleOffset || 0) + 3;
      renderPlannerSuggestionsCard();
      initIcons();
    });
  }

  const toggleSuggestionsBtn = document.getElementById('toggle-suggestions-btn');
  if (toggleSuggestionsBtn) {
    toggleSuggestionsBtn.addEventListener('click', () => {
      state.suggestionsCollapsed = !state.suggestionsCollapsed;
      localStorage.setItem('suggestions_collapsed', state.suggestionsCollapsed ? 'true' : 'false');
      renderPlannerSuggestionsCard();
      initIcons();
    });
  }

  const openRankingFromPlannerBtn = document.getElementById('open-ranking-from-planner-btn');
  if (openRankingFromPlannerBtn) {
    openRankingFromPlannerBtn.addEventListener('click', () => {
      state.activeHistorySubtab = 'ranking';
      switchTab('history');
    });
  }

  // History subtab controls
  document.querySelectorAll('.history-subtab').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchHistorySubtab(btn.getAttribute('data-history-tab'));
    });
  });

  const rankingSortSelect = document.getElementById('ranking-sort-select');
  if (rankingSortSelect) {
    rankingSortSelect.addEventListener('change', (e) => {
      state.rankingSortBy = e.target.value;
      renderHistoryRankingList();
      initIcons();
    });
  }

  const rankingSearchInput = document.getElementById('ranking-search-input');
  if (rankingSearchInput) {
    rankingSearchInput.addEventListener('input', (e) => {
      state.rankingSearchQuery = e.target.value;
      renderHistoryRankingList();
      initIcons();
    });
  }

  document.querySelectorAll('.suggestion-days-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const days = parseInt(chip.getAttribute('data-days'), 10);
      state.suggestionMinDays = isNaN(days) ? 14 : days;
      renderHistorySuggestionsList();
      renderPlannerSuggestionsCard();
      initIcons();
    });
  });

  // Dish DB (catalog) subtab controls & modal
  const catalogSearchInput = document.getElementById('catalog-search-input');
  if (catalogSearchInput) {
    catalogSearchInput.addEventListener('input', (e) => {
      state.catalogSearchQuery = e.target.value;
      renderHistoryCatalogList();
      initIcons();
    });
  }

  const catalogSortSelect = document.getElementById('catalog-sort-select');
  if (catalogSortSelect) {
    catalogSortSelect.addEventListener('change', (e) => {
      state.catalogSortBy = e.target.value;
      renderHistoryCatalogList();
      initIcons();
    });
  }

  const addCatalogDishBtn = document.getElementById('add-catalog-dish-btn');
  if (addCatalogDishBtn) {
    addCatalogDishBtn.addEventListener('click', () => {
      openCatalogDishModal(null);
    });
  }

  const closeCatalogModalBtn = document.getElementById('close-catalog-modal-btn');
  if (closeCatalogModalBtn) {
    closeCatalogModalBtn.addEventListener('click', closeCatalogDishModal);
  }

  const catalogDishModal = document.getElementById('catalog-dish-modal');
  if (catalogDishModal) {
    catalogDishModal.addEventListener('click', (e) => {
      if (e.target === catalogDishModal) closeCatalogDishModal();
    });
  }

  const catalogStarRating = document.getElementById('catalog-dish-star-rating');
  if (catalogStarRating) {
    catalogStarRating.querySelectorAll('.star').forEach((starEl) => {
      starEl.addEventListener('click', () => {
        const rating = parseInt(starEl.getAttribute('data-rating'), 10);
        if (!isNaN(rating)) updateCatalogModalStarUI(rating);
      });
    });
  }

  const addCatalogIngBtn = document.getElementById('add-catalog-ing-btn');
  if (addCatalogIngBtn) {
    addCatalogIngBtn.addEventListener('click', () => {
      const sortedStores = getSortedStoresByUsage();
      const defaultStoreId = sortedStores[0] ? sortedStores[0].id : 'other';
      state.editingCatalogIngredients.push({ name: '', storeId: defaultStoreId });
      renderCatalogModalIngredients();
    });
  }

  const clearCatalogIngsBtn = document.getElementById('clear-catalog-ings-btn');
  if (clearCatalogIngsBtn) {
    clearCatalogIngsBtn.addEventListener('click', () => {
      state.editingCatalogIngredients = [];
      renderCatalogModalIngredients();
    });
  }

  const saveCatalogDishBtn = document.getElementById('save-catalog-dish-btn');
  if (saveCatalogDishBtn) {
    saveCatalogDishBtn.addEventListener('click', () => {
      const titleInput = document.getElementById('catalog-dish-title-input');
      const memoInput = document.getElementById('catalog-dish-memo-input');
      const title = titleInput ? titleInput.value.trim() : '';
      if (!title) {
        alert('料理名を入力してください。');
        if (titleInput) titleInput.focus();
        return;
      }
      const saved = state.upsertCatalogDishManual({
        originalKey: state.editingCatalogKey,
        title,
        rating: state.editingCatalogRating || 5,
        memo: memoInput ? memoInput.value.trim() : '',
        ingredients: state.editingCatalogIngredients
      });
      if (saved) {
        closeCatalogDishModal();
        renderApp();
        showToast(`「${saved.title}」を料理データベースに保存しました ✨`);
      }
    });
  }

  const deleteCatalogDishBtn = document.getElementById('delete-catalog-dish-btn');
  if (deleteCatalogDishBtn) {
    deleteCatalogDishBtn.addEventListener('click', () => {
      const key = state.editingCatalogKey;
      const cat = key ? state.dishCatalog[key] : null;
      if (!cat) return;
      if (!confirm(`料理データベースから「${cat.title}」を削除しますか？\n（過去の週アーカイブ記録自体は残ります）`)) return;
      if (state.deleteCatalogDish(key)) {
        closeCatalogDishModal();
        renderApp();
        showToast(`「${cat.title}」を料理DBから削除しました`);
      }
    });
  }

  // Attach autocomplete to extra shopping item input
  const extraItemInput = document.getElementById('extra-item-name-input');
  if (extraItemInput) {
    attachAutocomplete(extraItemInput, {
      getCandidates: (query) => getItemAutocompleteCandidates(query, 'extra'),
      onSelect: (candidate) => {
        extraItemInput.value = candidate.name;
        const storeSelect = document.getElementById('extra-item-store-select');
        if (storeSelect && candidate.lastStoreId && state.stores.some((s) => s.id === candidate.lastStoreId)) {
          storeSelect.value = candidate.lastStoreId;
        }
      }
    });
  }

  // Save current plan to history
  const handleSaveToHistory = () => {
    if (!state.currentPlan) return;
    const defaultTitle = `${formatDateRange(state.selectedWeekStartDate)}の献立`;
    const titlePrompt = prompt('保存する履歴のタイトルを入力してください:', defaultTitle);
    if (titlePrompt) {
      const newHist = {
        id: 'hist_' + Date.now() + Math.random().toString(36).substr(2, 4),
        savedAt: new Date().toISOString(),
        startDate: state.selectedWeekStartDate,
        title: titlePrompt,
        plan: JSON.parse(JSON.stringify(state.currentPlan))
      };
      if (!Array.isArray(state.history)) state.history = [];
      state.history.unshift(newHist);
      state.saveLocal({ scope: 'historyUpsert', hist: newHist });
      showToast('履歴にアーカイブ保存しました！');
      switchTab('history');
    }
  };

  const archiveCurrentBtn = document.getElementById('archive-current-plan-btn');
  if (archiveCurrentBtn) archiveCurrentBtn.addEventListener('click', handleSaveToHistory);

  const archiveCurrentHistBtn = document.getElementById('archive-current-plan-hist-btn');
  if (archiveCurrentHistBtn) archiveCurrentHistBtn.addEventListener('click', handleSaveToHistory);

  // Clear checked shopping list items
  const clearCheckedBtn = document.getElementById('clear-checked-items-btn');
  if (clearCheckedBtn) {
    clearCheckedBtn.addEventListener('click', () => {
      const daysKeys = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
      daysKeys.forEach(k => {
        const dayData = normalizeDayData(state.currentPlan.days[k]);
        if (dayData && dayData.dishes) {
          dayData.dishes.forEach(dish => {
            if (Array.isArray(dish.ingredients)) {
              dish.ingredients = dish.ingredients.filter(i => !i.checked);
            }
          });
          state.currentPlan.days[k] = dayData;
        }
      });
      state.saveLocal({ scope: 'weekFull', weekStartDate: state.selectedWeekStartDate });
      renderShoppingPage();
      showToast('チェック済みの食材を整理しました！');
    });
  }

  // Non-menu Extra Shopping Item Form Handler
  const addExtraItemForm = document.getElementById('add-extra-item-form');
  if (addExtraItemForm) {
    addExtraItemForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const nameInput = document.getElementById('extra-item-name-input');
      const storeSelect = document.getElementById('extra-item-store-select');
      const name = nameInput ? nameInput.value.trim() : '';
      const storeId = storeSelect ? storeSelect.value || 'other' : 'other';

      if (!name) return;

      if (!Array.isArray(state.extraShoppingItems)) {
        state.extraShoppingItems = [];
      }

      const newExtraItem = {
        id: 'extra_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
        name: name,
        storeId: storeId,
        checked: false,
        order: (state.extraShoppingItems.length + 1) * 10
      };
      state.extraShoppingItems.push(newExtraItem);

      state.saveLocal({ scope: 'extraUpsert', item: newExtraItem });
      if (nameInput) nameInput.value = '';
      renderShoppingPage();
      showToast(`日常品メモ「${name}」を追加しました！`);
    });
  }

  // Clear all non-menu extra shopping items
  const clearExtraItemsBtn = document.getElementById('clear-extra-items-btn');
  if (clearExtraItemsBtn) {
    clearExtraItemsBtn.addEventListener('click', () => {
      if (!state.extraShoppingItems || state.extraShoppingItems.length === 0) {
        showToast('削除するメモがありません');
        return;
      }
      if (confirm('日常品・その他の買い物メモを一括全削除しますか？')) {
        state.extraShoppingItems = [];
        state.saveLocal({ scope: 'extraClear' });
        renderShoppingPage();
        showToast('日常品メモを一括削除しました');
      }
    });
  }

  // Add new store tag form handler
  const addStoreTagForm = document.getElementById('add-store-tag-form');
  if (addStoreTagForm) {
    addStoreTagForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const nameInput = document.getElementById('new-store-name-input');
      const colorInput = document.getElementById('new-store-color-input');
      const name = nameInput.value.trim();
      const color = colorInput.value || '#ec4899';
      if (!name) return;

      const newId = 'store_' + Date.now();
      state.stores.push({
        id: newId,
        name: name,
        color: color,
        cssClass: 'tag-custom'
      });

      state.saveLocal({ scope: 'meta' });
      nameInput.value = '';
      showToast(`店舗タグ「${name}」を追加しました！`);
      renderApp();
    });
  }

  // Restore default store tags handler
  const restoreDefaultStoresBtn = document.getElementById('restore-default-stores-btn');
  if (restoreDefaultStoresBtn) {
    restoreDefaultStoresBtn.addEventListener('click', () => {
      if (confirm('初期状態の店舗タグセット（イオン、ライフ、業務スーパー等）を追加復元しますか？')) {
        DEFAULT_STORES.forEach(ds => {
          if (!state.stores.some(s => s.id === ds.id)) {
            state.stores.push({ ...ds });
          }
        });
        state.saveLocal({ scope: 'meta' });
        showToast('初期店舗タグを復元しました！');
        renderApp();
      }
    });
  }

  // Google Cloud (Cloud Firestore) Config Save
  const cloudSaveConfigBtn = document.getElementById('cloud-save-config-btn');
  if (cloudSaveConfigBtn) {
    cloudSaveConfigBtn.addEventListener('click', async () => {
      const configInput = document.getElementById('cloud-firebase-config-input');
      const householdInput = document.getElementById('cloud-household-id-input');
      const rawText = configInput ? configInput.value : '';
      const rawHousehold = householdInput ? householdInput.value : '';

      try {
        const saved = cloudDb.saveConfigFromText(rawText, rawHousehold);
        if (householdInput) householdInput.value = saved.householdId;
        if (configInput) configInput.value = cloudDb.getConfigDisplayString();
        updateCloudSettingsStatusUI();
        showToast(`Google Cloud 接続設定を保存しました（家族ID: ${saved.householdId}）`);

        if (cloudDb.isSignedIn()) {
          await startRealtimeCloudSync({ promptInitialUpload: false });
        }
      } catch (err) {
        alert('設定の保存に失敗しました: ' + err.message);
      }
    });
  }

  // Copy Share Config for Partner Device
  const cloudCopyShareBtn = document.getElementById('cloud-copy-share-config-btn');
  if (cloudCopyShareBtn) {
    cloudCopyShareBtn.addEventListener('click', async () => {
      try {
        const shareJson = cloudDb.exportShareConfig();
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(shareJson);
          showToast('パートナー端末用の設定をコピーしました！そのまま相手の「クラウド設定」欄に貼り付けてください。');
        } else {
          prompt('以下をコピーしてパートナー端末の設定欄に貼り付けてください:', shareJson);
        }
      } catch (err) {
        alert(err.message);
      }
    });
  }

  // Google Cloud Login (Firebase Auth with Google)
  const cloudLoginBtn = document.getElementById('cloud-login-btn');
  if (cloudLoginBtn) {
    cloudLoginBtn.addEventListener('click', async () => {
      const configInput = document.getElementById('cloud-firebase-config-input');
      const householdInput = document.getElementById('cloud-household-id-input');

      if (!cloudDb.isConfigured() && configInput && configInput.value.trim()) {
        try {
          cloudDb.saveConfigFromText(configInput.value, householdInput ? householdInput.value : '');
        } catch (parseErr) {
          alert('Firebase設定の形式エラー: ' + parseErr.message);
          return;
        }
      }

      if (!cloudDb.isConfigured()) {
        alert('先に「Firebase / Google Cloud 設定」を入力して保存してください。');
        return;
      }

      try {
        updateSyncStatusUI('syncing', 'Googleログイン中...');
        const user = await cloudDb.signInWithGoogle();
        if (user) {
          const warningBanner = document.getElementById('drive-unsynced-warning');
          if (warningBanner) warningBanner.style.display = 'none';
          updateCloudSettingsStatusUI();
          showToast(`${user.displayName} としてログインしました！共有DBへ接続します...`);
          await startRealtimeCloudSync({ promptInitialUpload: true });
        }
      } catch (err) {
        updateSyncStatusUI('offline', 'ローカル保存');
        alert('Googleログインエラー: ' + err.message);
      }
    });
  }

  // Google Cloud Logout
  const cloudLogoutBtn = document.getElementById('cloud-logout-btn');
  if (cloudLogoutBtn) {
    cloudLogoutBtn.addEventListener('click', async () => {
      if (!confirm('Google Cloud 共有データベースからログアウトしますか？（端末内のローカルデータは残ります）')) {
        return;
      }
      try {
        await cloudDb.signOut();
        updateSyncStatusUI('offline', 'ローカル保存');
        const warningBanner = document.getElementById('drive-unsynced-warning');
        if (warningBanner) warningBanner.style.display = 'flex';
        updateCloudSettingsStatusUI();
        showToast('ログアウトしました（ローカル保存モード）');
      } catch (err) {
        alert('ログアウト失敗: ' + err.message);
      }
    });
  }

  // Bulk Upload Local Data to Cloud Firestore (Initial Migration)
  const cloudUploadAllBtn = document.getElementById('cloud-upload-all-btn');
  if (cloudUploadAllBtn) {
    cloudUploadAllBtn.addEventListener('click', async () => {
      if (!cloudDb.isSignedIn()) {
        alert('Google Cloud 共有DBにログインしていません。先に「Googleアカウントでログイン」を行ってください。');
        return;
      }
      if (!confirm('現在の端末にある献立・店舗タグ・日常品メモ・履歴をすべて Google Cloud 共有DB へ送信（上書き同期）しますか？')) {
        return;
      }
      try {
        updateSyncStatusUI('syncing', 'クラウド一括送信中...');
        await cloudDb.uploadAllLocalData(state.exportAllData());
        updateSyncStatusUI('realtime', 'クラウド同期中');
        showToast('ローカルの全データを Google Cloud 共有DB へ正常に送信しました！✨');
      } catch (err) {
        const formatted = cloudDb.formatFirestoreError(err);
        updateSyncStatusUI('error', '同期エラー');
        alert('クラウドへの一括送信に失敗しました: ' + formatted.message);
      }
    });
  }

  // Manual Reload from Cloud Firestore
  const cloudReloadBtn = document.getElementById('cloud-reload-btn');
  if (cloudReloadBtn) {
    cloudReloadBtn.addEventListener('click', async () => {
      if (!cloudDb.isSignedIn()) {
        alert('Google Cloud 共有DBにログインしていません。先に「Googleアカウントでログイン」を行ってください。');
        return;
      }
      try {
        updateSyncStatusUI('syncing', 'クラウド取得中...');
        const snapshot = await cloudDb.fetchAllRemoteSnapshot();
        if (snapshot.startDayOfWeek || (Array.isArray(snapshot.stores) && snapshot.stores.length > 0)) {
          state.applyRemoteMeta({ startDayOfWeek: snapshot.startDayOfWeek, stores: snapshot.stores });
        }
        if (snapshot.plansByWeek && Object.keys(snapshot.plansByWeek).length > 0) {
          state.applyRemoteWeeks(snapshot.plansByWeek);
        }
        state.applyRemoteExtraItems(snapshot.extraShoppingItems || []);
        state.applyRemoteHistory(snapshot.history || []);
        if (snapshot.dishCatalog) state.applyRemoteDishCatalog(snapshot.dishCatalog);
        if (snapshot.itemCatalog) state.applyRemoteItemCatalog(snapshot.itemCatalog);
        updateSyncStatusUI('realtime', 'クラウド同期中');
        showToast('Google Cloud 共有DB から最新データを再取得しました！');
      } catch (err) {
        const formatted = cloudDb.formatFirestoreError(err);
        updateSyncStatusUI('error', '同期エラー');
        alert('クラウドからの取得に失敗しました: ' + formatted.message);
      }
    });
  }

  // Debug Mode Handlers
  const saveGeminiKeyBtn = document.getElementById('save-gemini-key-btn');
  if (saveGeminiKeyBtn) {
    saveGeminiKeyBtn.addEventListener('click', () => {
      const keyInput = document.getElementById('gemini-api-key-input');
      const keyVal = keyInput ? keyInput.value.trim() : '';
      if (!keyVal) {
        alert('Gemini API キーを入力してください。');
        if (keyInput) keyInput.focus();
        return;
      }
      state.geminiApiKey = keyVal;
      state.geminiError = '';
      state.geminiResolvedModel = '';
      localStorage.setItem('gemini_api_key', keyVal);
      localStorage.removeItem('gemini_resolved_model');
      renderApp();
      showToast('Gemini API キーを保存しました ✨');
    });
  }

  const clearGeminiKeyBtn = document.getElementById('clear-gemini-key-btn');
  if (clearGeminiKeyBtn) {
    clearGeminiKeyBtn.addEventListener('click', () => {
      state.geminiApiKey = '';
      state.geminiSeasonalDish = null;
      state.geminiError = '';
      state.geminiResolvedModel = '';
      localStorage.removeItem('gemini_api_key');
      localStorage.removeItem('gemini_resolved_model');
      const keyInput = document.getElementById('gemini-api-key-input');
      if (keyInput) keyInput.value = '';
      renderApp();
      showToast('Gemini API キーを削除しました');
    });
  }

  const debugToggle = document.getElementById('debug-mode-toggle');
  if (debugToggle) {
    debugToggle.addEventListener('change', (e) => {
      state.debugMode = e.target.checked;
      localStorage.setItem('gdrive_debug_mode', state.debugMode ? 'true' : 'false');
      const panel = document.getElementById('debug-panel');
      if (panel) panel.style.display = state.debugMode ? 'block' : 'none';
      if (state.debugMode) {
        fetchAndDisplayDebugJson();
      }
    });
  }

  const debugFetchBtn = document.getElementById('debug-fetch-btn');
  if (debugFetchBtn) {
    debugFetchBtn.addEventListener('click', () => {
      fetchAndDisplayDebugJson();
    });
  }

  const debugApplyBtn = document.getElementById('debug-apply-btn');
  if (debugApplyBtn) {
    debugApplyBtn.addEventListener('click', () => {
      if (!state.lastDebugData) {
        alert('取得済みのJSONデータがありません');
        return;
      }
      if (confirm('Cloud Firestore から取得したJSONデータをアプリに強制適用しますか？')) {
        state.importAllData(state.lastDebugData, true);
        showToast('JSONデータをアプリに適用しました！');
        renderApp();
      }
    });
  }

  const debugCopyBtn = document.getElementById('debug-copy-btn');
  if (debugCopyBtn) {
    debugCopyBtn.addEventListener('click', () => {
      const container = document.getElementById('debug-json-container');
      if (container && container.innerText) {
        navigator.clipboard.writeText(container.innerText);
        showToast('JSONをクリップボードにコピーしました');
      }
    });
  }

  // Manual File Export / Import Backup
  const exportJsonBtn = document.getElementById('export-json-btn');
  if (exportJsonBtn) {
    exportJsonBtn.addEventListener('click', () => {
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const timestamp = `${now.getFullYear()}${pad(now.getMonth()+1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const filename = `WeeklyDinner_Backup_${timestamp}.json`;

      const dataAll = state.exportAllData();
      const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(dataAll, null, 2));
      const downloadAnchor = document.createElement('a');
      downloadAnchor.setAttribute("href", dataStr);
      downloadAnchor.setAttribute("download", filename);
      document.body.appendChild(downloadAnchor);
      downloadAnchor.click();
      downloadAnchor.remove();

      state.saveBackupHistory(filename, dataAll);

      const displayEl = document.getElementById('export-filename-display');
      const textEl = document.getElementById('export-filename-text');
      if (displayEl && textEl) {
        textEl.innerText = `書き出し完了: ${filename}`;
        displayEl.style.display = 'block';
      }

      showToast(`バックアップファイルを書き出しました: ${filename}`);
    });
  }

  const importJsonInput = document.getElementById('import-json-input');
  if (importJsonInput) {
    importJsonInput.addEventListener('change', async (e) => {
      const files = Array.from(e.target.files);
      if (!files || files.length === 0) return;

      const loadedItems = [];
      for (const file of files) {
        try {
          const text = await file.text();
          const json = JSON.parse(text);
          const item = {
            filename: file.name,
            displayName: formatBackupDisplayName(file.name),
            data: json
          };
          loadedItems.push(item);
          state.saveBackupHistory(file.name, json);
        } catch (err) {
          console.warn('Backup file parse error:', file.name, err);
        }
      }

      if (loadedItems.length > 0) {
        openRestoreSelectorModal(loadedItems);
      } else {
        alert('有効なJSONバックアップファイルを読み込めませんでした。');
      }
      e.target.value = '';
    });
  }

  // Day Editing Modal Logic
  setupModalHandlers();
}

function openEditDayModal(dayKey) {
  state.editingSourceDayKey = dayKey;
  state.editingDayKey = dayKey;
  const days = getOrderedDaysOfWeek();
  const dayInfo = days.find(d => d.key === dayKey) || DAYS_OF_WEEK_BASE.find(d => d.key === dayKey) || { label: dayKey };
  const dayRaw = state.currentPlan.days[dayKey];

  state.editingDayData = JSON.parse(JSON.stringify(normalizeDayData(dayRaw)));
  if (state.editingDayData && state.editingDayData.dishes) {
    state.editingDayData.dishes.forEach(d => {
      if (!d.dayKey) d.dayKey = dayKey;
    });
  }

  const titleEl = document.getElementById('modal-day-title');
  if (titleEl) titleEl.innerText = `${dayInfo.label}の献立・食材編集`;

  const daySelect = document.getElementById('modal-day-key-select');
  if (daySelect) {
    daySelect.value = dayKey;
  }
  
  renderModalDishesList();

  const modal = document.getElementById('edit-day-modal');
  if (modal) modal.classList.add('active');
}

let selectedRestoreData = null;

function openRestoreSelectorModal(customItems = null) {
  const modal = document.getElementById('restore-selector-modal');
  const container = document.getElementById('restore-backups-list');
  const confirmBtn = document.getElementById('confirm-restore-btn');
  if (!modal || !container || !confirmBtn) return;

  let items = customItems;
  if (!items || items.length === 0) {
    const history = state.backupHistory || [];
    items = history.map(h => ({
      filename: h.filename,
      displayName: formatBackupDisplayName(h.filename),
      data: h.data
    }));
  }

  if (items.length === 0) {
    container.innerHTML = '<div style="padding:16px;text-align:center;color:var(--text-muted);">選択できるバックアップデータがありません。</div>';
    confirmBtn.disabled = true;
    modal.classList.add('active');
    return;
  }

  selectedRestoreData = null;
  confirmBtn.disabled = true;

  let html = '';
  items.forEach((item, idx) => {
    html += `
      <label class="restore-item-row" data-idx="${idx}" style="display:flex;align-items:center;gap:12px;padding:10px 14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:var(--radius-md);cursor:pointer;">
        <input type="radio" name="restore-option" value="${idx}" style="width:18px;height:18px;cursor:pointer;">
        <div style="flex:1;">
          <div style="font-weight:700;font-size:0.92rem;color:#1e293b;">
            ${escapeHtml(item.displayName)}
          </div>
          ${item.displayName !== item.filename ? `<div style="font-size:0.75rem;color:var(--text-subtle);margin-top:2px;">(ファイル名: ${escapeHtml(item.filename)})</div>` : ''}
        </div>
      </label>
    `;
  });

  container.innerHTML = html;
  if (window.lucide) window.lucide.createIcons();

  container.querySelectorAll('input[name="restore-option"]').forEach(radio => {
    radio.addEventListener('change', (e) => {
      const idx = parseInt(e.target.value);
      if (items[idx]) {
        selectedRestoreData = items[idx];
        confirmBtn.disabled = false;
      }
    });
  });

  modal.classList.add('active');
}

let currentCopySourceDayKey = null;

function openCopyDayModal(sourceDayKey) {
  currentCopySourceDayKey = sourceDayKey;
  const sourceDayInfo = DAYS_OF_WEEK_BASE.find(d => d.key === sourceDayKey) || { label: sourceDayKey };
  const modal = document.getElementById('copy-day-modal');
  const titleEl = document.getElementById('copy-modal-title');
  if (titleEl) titleEl.innerText = `「${sourceDayInfo.label}」のメニュー＆食材コピー`;

  const select = document.getElementById('target-copy-day-select');
  if (select) {
    const daysKeys = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
    const sIdx = daysKeys.indexOf(sourceDayKey);
    const nextKey = daysKeys[(sIdx + 1) % 7];
    select.value = nextKey;
  }

  if (modal) modal.classList.add('active');
}

function copyDayMenu(sourceDayKey, targetDayKey) {
  if (!sourceDayKey || !targetDayKey) return;
  const sourceRaw = state.currentPlan.days[sourceDayKey];
  if (!sourceRaw) return;

  const normalized = normalizeDayData(sourceRaw);
  const deepCopy = JSON.parse(JSON.stringify(normalized));

  deepCopy.dishes.forEach((d, dIdx) => {
    d.id = 'dish_copy_' + Date.now() + '_' + dIdx + '_' + Math.random().toString(36).substr(2, 4);
    if (d.ingredients && Array.isArray(d.ingredients)) {
      d.ingredients.forEach((ing, iIdx) => {
        ing.id = 'ing_copy_' + Date.now() + '_' + iIdx + '_' + Math.random().toString(36).substr(2, 4);
      });
    }
  });

  state.currentPlan.days[targetDayKey] = deepCopy;
  state.saveLocal({ scope: 'weekDay', weekStartDate: state.selectedWeekStartDate, dayKey: targetDayKey });

  const sourceDayInfo = DAYS_OF_WEEK_BASE.find(d => d.key === sourceDayKey) || { label: sourceDayKey };
  const targetDayInfo = DAYS_OF_WEEK_BASE.find(d => d.key === targetDayKey) || { label: targetDayKey };

  renderApp();
  showToast(`「${sourceDayInfo.label}」のメニューと食材を「${targetDayInfo.label}」にコピーしました！`);
}

let pendingCopyHistId = null;
let pendingCopyHistDayKey = null;
let pendingCatalogDishToAdd = null;

function openCopyHistoryDayModal(histId, dayKey) {
  pendingCatalogDishToAdd = null;
  pendingCopyHistId = histId;
  pendingCopyHistDayKey = dayKey;

  const targetHist = state.history.find(h => h.id === histId);
  if (!targetHist || !targetHist.plan || !targetHist.plan.days) return;

  const dayInfo = DAYS_OF_WEEK_BASE.find(d => d.key === dayKey) || { label: dayKey };
  const dayRaw = targetHist.plan.days[dayKey];
  const dayData = normalizeDayData(dayRaw);
  const validDishes = dayData.dishes.filter(d => d && d.title.trim() !== '');
  const dishTitleStr = validDishes.map(d => d.title.trim()).join(' / ') || '献立なし';

  const modal = document.getElementById('copy-history-day-modal');
  const titleEl = document.getElementById('copy-hist-modal-title');
  const infoEl = document.getElementById('copy-hist-source-info');
  const targetSelect = document.getElementById('target-copy-hist-day-select');

  if (titleEl) titleEl.innerText = '履歴献立を今週にコピー';
  if (infoEl) {
    infoEl.innerText = `コピー元: 履歴「${targetHist.title || '過去の献立'}」の${dayInfo.label} (${dishTitleStr})`;
  }
  if (targetSelect) {
    targetSelect.value = dayKey;
  }
  if (modal) modal.classList.add('active');
}

function openAddCatalogDishModal(dishInfo) {
  if (!dishInfo || !dishInfo.title) return;
  pendingCopyHistId = null;
  pendingCopyHistDayKey = null;
  pendingCatalogDishToAdd = dishInfo;

  const modal = document.getElementById('copy-history-day-modal');
  const titleEl = document.getElementById('copy-hist-modal-title');
  const infoEl = document.getElementById('copy-hist-source-info');
  const targetSelect = document.getElementById('target-copy-hist-day-select');

  const ingCount = Array.isArray(dishInfo.lastIngredients) ? dishInfo.lastIngredients.length : 0;
  if (titleEl) titleEl.innerText = 'メニューを今週の献立に追加';
  if (infoEl) {
    infoEl.innerText = `追加メニュー: ${dishInfo.title}（採用 ${dishInfo.count || 1}回 / 食材 ${ingCount}品）`;
  }
  if (targetSelect) {
    const jsDayToKey = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
    targetSelect.value = jsDayToKey[new Date().getDay()] || 'mon';
  }
  if (modal) modal.classList.add('active');
}

function addCatalogDishToCurrentWeek(dishInfo, targetDayKey, mode = 'append') {
  if (!dishInfo || !dishInfo.title || !targetDayKey) return;

  const newDish = {
    id: 'dish_cat_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
    title: dishInfo.title,
    rating: typeof dishInfo.lastRating === 'number' ? dishInfo.lastRating : 5,
    memo: dishInfo.lastMemo || '',
    dayKey: targetDayKey,
    ingredients: (Array.isArray(dishInfo.lastIngredients) ? dishInfo.lastIngredients : []).map((ing, iIdx) => ({
      id: 'ing_cat_' + Date.now() + '_' + iIdx + '_' + Math.random().toString(36).substr(2, 4),
      name: ing.name || '',
      storeId: ing.storeId || 'other',
      checked: false
    }))
  };

  const existingTargetData = normalizeDayData(state.currentPlan.days[targetDayKey]);
  if (mode === 'replace') {
    existingTargetData.dishes = [newDish];
  } else {
    const existingValid = existingTargetData.dishes.filter(
      (d) => d.title.trim() !== '' || (d.ingredients && d.ingredients.length > 0) || d.memo.trim() !== ''
    );
    existingTargetData.dishes = [...existingValid, newDish];
  }

  state.currentPlan.days[targetDayKey] = existingTargetData;
  state.saveLocal({ scope: 'weekDay', weekStartDate: state.selectedWeekStartDate, dayKey: targetDayKey });

  const targetDayInfo = DAYS_OF_WEEK_BASE.find((d) => d.key === targetDayKey) || { label: targetDayKey };
  renderApp();
  switchTab('planner');
  showToast(`「${dishInfo.title}」を今週の「${targetDayInfo.label}」に追加しました！✨`);
}

function copyHistoryDayMenu(histId, dayKey, targetDayKey, mode = 'append') {
  if (!histId || !dayKey || !targetDayKey) return;
  const targetHist = state.history.find(h => h.id === histId);
  if (!targetHist || !targetHist.plan || !targetHist.plan.days) return;

  const dayRaw = targetHist.plan.days[dayKey];
  if (!dayRaw) return;

  const normalized = normalizeDayData(dayRaw);
  const validDishes = normalized.dishes.filter(d => d && (d.title.trim() !== '' || (d.ingredients && d.ingredients.length > 0) || d.memo.trim() !== ''));

  if (validDishes.length === 0) {
    showToast('コピー対象の献立が空です');
    return;
  }

  const deepCopiedDishes = JSON.parse(JSON.stringify(validDishes));
  deepCopiedDishes.forEach((d, dIdx) => {
    d.id = 'dish_hist_' + Date.now() + '_' + dIdx + '_' + Math.random().toString(36).substr(2, 4);
    d.dayKey = targetDayKey;
    if (d.ingredients && Array.isArray(d.ingredients)) {
      d.ingredients.forEach((ing, iIdx) => {
        ing.id = 'ing_hist_' + Date.now() + '_' + iIdx + '_' + Math.random().toString(36).substr(2, 4);
        ing.checked = false;
      });
    }
  });

  const existingTargetData = normalizeDayData(state.currentPlan.days[targetDayKey]);
  if (mode === 'replace') {
    existingTargetData.dishes = deepCopiedDishes;
  } else {
    // append mode
    const existingValid = existingTargetData.dishes.filter(d => d.title.trim() !== '' || (d.ingredients && d.ingredients.length > 0) || d.memo.trim() !== '');
    existingTargetData.dishes = [...existingValid, ...deepCopiedDishes];
  }

  state.currentPlan.days[targetDayKey] = existingTargetData;
  state.saveLocal({ scope: 'weekDay', weekStartDate: state.selectedWeekStartDate, dayKey: targetDayKey });

  const targetDayInfo = DAYS_OF_WEEK_BASE.find(d => d.key === targetDayKey) || { label: targetDayKey };
  const copiedDishTitles = deepCopiedDishes.map(d => d.title).join(' / ');

  renderApp();
  switchTab('planner');
  showToast(`履歴の献立「${copiedDishTitles}」を今週の「${targetDayInfo.label}」にコピーしました！✨`);
}

function renderModalDishesList() {
  const container = document.getElementById('modal-dishes-container');
  if (!container || !state.editingDayData) return;

  const sortedStores = getSortedStoresByUsage();
  const defaultStoreId = sortedStores[0] ? sortedStores[0].id : 'other';

  if (!state.editingDayData.dishes || state.editingDayData.dishes.length === 0) {
    state.editingDayData.dishes = [{
      id: 'dish_' + Date.now(),
      title: '',
      rating: 5,
      memo: '',
      ingredients: [],
      dayKey: state.editingDayKey || state.editingSourceDayKey || 'mon'
    }];
  }

  let html = '';
  state.editingDayData.dishes.forEach((dish, dIdx) => {
    const curDayKey = dish.dayKey || state.editingDayKey || state.editingSourceDayKey || 'mon';
    html += `
      <div class="dish-edit-block" data-dish-idx="${dIdx}" style="background:var(--bg-primary);border:1px solid var(--border-strong);border-radius:var(--radius-md);padding:14px;">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;flex-wrap:wrap;gap:8px;">
          <div style="font-weight:800;font-size:0.95rem;color:var(--text-main);display:flex;align-items:center;gap:8px;">
            <span>メニュー品目 #${dIdx + 1}</span>
            <div style="display:inline-flex;align-items:center;gap:4px;background:#ffffff;padding:2px 8px;border-radius:12px;border:1px solid #fbcfe8;">
              <span style="font-size:0.75rem;font-weight:700;color:var(--accent-rose);">配置先:</span>
              <select class="form-select dish-day-select" data-dish-idx="${dIdx}" style="font-size:0.75rem;padding:2px 4px;font-weight:800;border:none;background:transparent;color:var(--text-main);cursor:pointer;">
                <option value="mon" ${curDayKey === 'mon' ? 'selected' : ''}>月曜日</option>
                <option value="tue" ${curDayKey === 'tue' ? 'selected' : ''}>火曜日</option>
                <option value="wed" ${curDayKey === 'wed' ? 'selected' : ''}>水曜日</option>
                <option value="thu" ${curDayKey === 'thu' ? 'selected' : ''}>木曜日</option>
                <option value="fri" ${curDayKey === 'fri' ? 'selected' : ''}>金曜日</option>
                <option value="sat" ${curDayKey === 'sat' ? 'selected' : ''}>土曜日</option>
                <option value="sun" ${curDayKey === 'sun' ? 'selected' : ''}>日曜日</option>
              </select>
            </div>
          </div>
          ${state.editingDayData.dishes.length > 1 ? `
            <button type="button" class="btn btn-secondary btn-sm remove-dish-btn" data-dish-idx="${dIdx}" style="color:var(--accent-danger);font-size:0.75rem;padding:3px 8px;border-color:var(--accent-danger-border);">
              <i data-lucide="trash-2" style="width:12px;height:12px;"></i> 品目を削除
            </button>
          ` : ''}
        </div>

        <div class="form-group" style="margin-bottom:10px;">
          <label class="form-label" style="font-size:0.8rem;">料理名・品目名 (例: 特製ハンバーグ, 具だくさん豚汁)</label>
          <input type="text" class="form-input dish-title-input" value="${escapeHtml(dish.title)}" placeholder="例: 特製ハンバーグ" data-dish-idx="${dIdx}">
        </div>

        <div style="display:flex;gap:12px;align-items:center;margin-bottom:10px;flex-wrap:wrap;">
          <div>
            <label class="form-label" style="font-size:0.8rem;margin-bottom:4px;">おすすめ度（星評価）</label>
            <div class="star-rating-input dish-star-rating" data-dish-idx="${dIdx}">
              ${[1, 2, 3, 4, 5].map(star => `
                <span class="star ${star <= (dish.rating || 5) ? 'filled' : ''}" data-dish-idx="${dIdx}" data-rating="${star}">★</span>
              `).join('')}
            </div>
          </div>
        </div>

        <div class="form-group" style="margin-bottom:10px;">
          <label class="form-label" style="font-size:0.8rem;">メモ・レシピ案</label>
          <input type="text" class="form-input dish-memo-input" value="${escapeHtml(dish.memo || '')}" placeholder="例: 和風おろしソースで召し上がる" data-dish-idx="${dIdx}">
        </div>

        <!-- Ingredients list for this dish -->
        <div style="display:flex;align-items:center;justify-content:space-between;margin-top:12px;margin-bottom:6px;">
          <span style="font-size:0.82rem;font-weight:700;color:var(--text-muted);">必要食材と購入スーパー</span>
          <div style="display:flex;gap:6px;align-items:center;">
            <button type="button" class="btn btn-secondary btn-sm clear-dish-ings-btn" data-dish-idx="${dIdx}" style="color:var(--accent-danger);font-size:0.72rem;padding:2px 6px;">
              一括全削除
            </button>
            <button type="button" class="btn btn-secondary btn-sm add-dish-ing-btn" data-dish-idx="${dIdx}" title="食材を追加" aria-label="食材を追加" style="color:var(--accent-rose);padding:4px 8px;min-width:28px;height:26px;">
              <i data-lucide="plus" style="width:14px;height:14px;"></i>
            </button>
          </div>
        </div>

        <div class="dish-ingredients-container" data-dish-idx="${dIdx}">
          ${(dish.ingredients || []).map((ing, iIdx) => `
            <div class="form-group" style="display:flex;gap:6px;align-items:center;margin-bottom:6px;">
              <input type="text" class="form-input ing-name-input" value="${escapeHtml(ing.name)}" placeholder="食材名 (例: 豚コマ 200g)" data-dish-idx="${dIdx}" data-ing-idx="${iIdx}" style="padding:6px 10px;font-size:0.85rem;">
              <select class="form-select ing-store-select" data-dish-idx="${dIdx}" data-ing-idx="${iIdx}" style="width:120px;padding:6px 10px;font-size:0.85rem;">
                ${sortedStores.map(s => `
                  <option value="${s.id}" ${ing.storeId === s.id ? 'selected' : ''}>${escapeHtml(s.name)}</option>
                `).join('')}
              </select>
              <button type="button" class="btn btn-secondary btn-sm remove-ing-btn" data-dish-idx="${dIdx}" data-ing-idx="${iIdx}" title="食材を削除" aria-label="食材を削除" style="color:var(--accent-danger);padding:6px 8px;flex-shrink:0;">
                <i data-lucide="trash-2" style="width:14px;height:14px;"></i>
              </button>
            </div>
          `).join('')}
        </div>
      </div>
    `;
  });

  container.innerHTML = html;
  if (window.lucide) window.lucide.createIcons();

  // Attach event handlers for multi-dish modal elements
  container.querySelectorAll('.dish-day-select').forEach(select => {
    select.addEventListener('change', (e) => {
      const dIdx = parseInt(select.getAttribute('data-dish-idx'));
      if (state.editingDayData.dishes[dIdx]) {
        state.editingDayData.dishes[dIdx].dayKey = e.target.value;
      }
    });
  });

  container.querySelectorAll('.dish-title-input').forEach(input => {
    input.addEventListener('input', (e) => {
      const dIdx = parseInt(input.getAttribute('data-dish-idx'));
      if (state.editingDayData.dishes[dIdx]) {
        state.editingDayData.dishes[dIdx].title = e.target.value;
      }
    });

    attachAutocomplete(input, {
      getCandidates: (query) => getDishAutocompleteCandidates(query),
      onSelect: (candidate) => {
        const dIdx = parseInt(input.getAttribute('data-dish-idx'));
        const targetDish = state.editingDayData && state.editingDayData.dishes[dIdx];
        if (!targetDish) return;
        targetDish.title = candidate.title;
        input.value = candidate.title;

        // Auto-fill ingredients, memo & rating only if ingredients are currently empty
        const hasExistingIngs = Array.isArray(targetDish.ingredients) &&
          targetDish.ingredients.some((i) => i && i.name && i.name.trim() !== '');
        if (!hasExistingIngs && Array.isArray(candidate.lastIngredients) && candidate.lastIngredients.length > 0) {
          targetDish.ingredients = candidate.lastIngredients.map((ing, iIdx) => ({
            id: 'ing_ac_' + Date.now() + '_' + iIdx + '_' + Math.random().toString(36).substr(2, 4),
            name: ing.name,
            storeId: state.stores.some((s) => s.id === ing.storeId) ? ing.storeId : defaultStoreId,
            checked: false
          }));
          if (!targetDish.memo && candidate.lastMemo) {
            targetDish.memo = candidate.lastMemo;
          }
          if (typeof candidate.lastRating === 'number') {
            targetDish.rating = candidate.lastRating;
          }
          renderModalDishesList();
          showToast(`「${candidate.title}」の前回食材（${targetDish.ingredients.length}品）も自動入力しました ✨`);
        }
      }
    });
  });

  container.querySelectorAll('.dish-memo-input').forEach(input => {
    input.addEventListener('input', (e) => {
      const dIdx = parseInt(input.getAttribute('data-dish-idx'));
      if (state.editingDayData.dishes[dIdx]) {
        state.editingDayData.dishes[dIdx].memo = e.target.value;
      }
    });
  });

  container.querySelectorAll('.dish-star-rating .star').forEach(star => {
    star.addEventListener('click', () => {
      const dIdx = parseInt(star.getAttribute('data-dish-idx'));
      const rating = parseInt(star.getAttribute('data-rating'));
      if (state.editingDayData.dishes[dIdx]) {
        state.editingDayData.dishes[dIdx].rating = rating;
        renderModalDishesList();
      }
    });
  });

  container.querySelectorAll('.ing-name-input').forEach(input => {
    input.addEventListener('input', (e) => {
      const dIdx = parseInt(input.getAttribute('data-dish-idx'));
      const iIdx = parseInt(input.getAttribute('data-ing-idx'));
      if (state.editingDayData.dishes[dIdx] && state.editingDayData.dishes[dIdx].ingredients[iIdx]) {
        state.editingDayData.dishes[dIdx].ingredients[iIdx].name = e.target.value;
      }
    });

    attachAutocomplete(input, {
      getCandidates: (query) => getItemAutocompleteCandidates(query, 'ingredient'),
      onSelect: (candidate) => {
        const dIdx = parseInt(input.getAttribute('data-dish-idx'));
        const iIdx = parseInt(input.getAttribute('data-ing-idx'));
        if (state.editingDayData.dishes[dIdx] && state.editingDayData.dishes[dIdx].ingredients[iIdx]) {
          state.editingDayData.dishes[dIdx].ingredients[iIdx].name = candidate.name;
          input.value = candidate.name;
          if (candidate.lastStoreId && state.stores.some((s) => s.id === candidate.lastStoreId)) {
            state.editingDayData.dishes[dIdx].ingredients[iIdx].storeId = candidate.lastStoreId;
            const row = input.closest('.form-group');
            const storeSelect = row ? row.querySelector('.ing-store-select') : null;
            if (storeSelect) storeSelect.value = candidate.lastStoreId;
          }
        }
      }
    });
  });

  container.querySelectorAll('.ing-store-select').forEach(select => {
    select.addEventListener('change', (e) => {
      const dIdx = parseInt(select.getAttribute('data-dish-idx'));
      const iIdx = parseInt(select.getAttribute('data-ing-idx'));
      if (state.editingDayData.dishes[dIdx] && state.editingDayData.dishes[dIdx].ingredients[iIdx]) {
        state.editingDayData.dishes[dIdx].ingredients[iIdx].storeId = e.target.value;
      }
    });
  });

  container.querySelectorAll('.remove-ing-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const dIdx = parseInt(btn.getAttribute('data-dish-idx'));
      const iIdx = parseInt(btn.getAttribute('data-ing-idx'));
      if (state.editingDayData.dishes[dIdx] && state.editingDayData.dishes[dIdx].ingredients) {
        state.editingDayData.dishes[dIdx].ingredients.splice(iIdx, 1);
        renderModalDishesList();
      }
    });
  });

  container.querySelectorAll('.clear-dish-ings-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const dIdx = parseInt(btn.getAttribute('data-dish-idx'));
      if (state.editingDayData.dishes[dIdx]) {
        state.editingDayData.dishes[dIdx].ingredients = [];
        renderModalDishesList();
      }
    });
  });

  container.querySelectorAll('.add-dish-ing-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const dIdx = parseInt(btn.getAttribute('data-dish-idx'));
      if (state.editingDayData.dishes[dIdx]) {
        if (!state.editingDayData.dishes[dIdx].ingredients) {
          state.editingDayData.dishes[dIdx].ingredients = [];
        }
        state.editingDayData.dishes[dIdx].ingredients.push({
          id: 'ing_' + Date.now() + Math.random().toString(36).substr(2, 4),
          name: '',
          storeId: defaultStoreId,
          checked: false
        });
        renderModalDishesList();
      }
    });
  });

  container.querySelectorAll('.remove-dish-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const dIdx = parseInt(btn.getAttribute('data-dish-idx'));
      if (state.editingDayData.dishes.length > 1) {
        state.editingDayData.dishes.splice(dIdx, 1);
        renderModalDishesList();
      }
    });
  });
}

function setupModalHandlers() {
  const modal = document.getElementById('edit-day-modal');
  const closeBtn = document.getElementById('close-modal-btn');
  const saveBtn = document.getElementById('save-modal-btn');
  const addDishBlockBtn = document.getElementById('add-dish-block-btn');
  const dayKeySelect = document.getElementById('modal-day-key-select');
  const copyModalBtn = document.getElementById('copy-day-menu-modal-btn');

  if (dayKeySelect) {
    dayKeySelect.addEventListener('change', (e) => {
      const newDayKey = e.target.value;
      state.editingDayKey = newDayKey;
      if (state.editingDayData && state.editingDayData.dishes) {
        state.editingDayData.dishes.forEach(d => {
          d.dayKey = newDayKey;
        });
      }
      const dayInfo = DAYS_OF_WEEK_BASE.find(d => d.key === newDayKey) || { label: newDayKey };
      const titleEl = document.getElementById('modal-day-title');
      if (titleEl) titleEl.innerText = `${dayInfo.label}の献立・食材編集`;
      renderModalDishesList();
    });
  }

  if (copyModalBtn) {
    copyModalBtn.addEventListener('click', () => {
      if (state.editingDayKey) {
        openCopyDayModal(state.editingDayKey);
      }
    });
  }

  if (closeBtn) {
    closeBtn.addEventListener('click', () => modal.classList.remove('active'));
  }

  if (addDishBlockBtn) {
    addDishBlockBtn.addEventListener('click', () => {
      if (!state.editingDayData) return;
      state.editingDayData.dishes.push({
        id: 'dish_' + Date.now(),
        title: '',
        rating: 5,
        memo: '',
        ingredients: [],
        dayKey: state.editingDayKey || state.editingSourceDayKey || 'mon'
      });
      renderModalDishesList();
    });
  }

  if (saveBtn) {
    saveBtn.addEventListener('click', () => {
      if (!state.editingSourceDayKey || !state.editingDayData) return;

      const sourceDayKey = state.editingSourceDayKey;

      // Filter empty ingredients
      state.editingDayData.dishes.forEach(d => {
        if (d.ingredients) {
          d.ingredients = d.ingredients.filter(ing => ing.name.trim() !== '');
        }
      });

      // Filter out completely empty dishes unless it's the only one
      const validDishes = state.editingDayData.dishes.filter(d => 
        d.title.trim() !== '' || (d.ingredients && d.ingredients.length > 0) || d.memo.trim() !== ''
      );

      // Group dishes by target day (dish.dayKey || state.editingDayKey || sourceDayKey)
      const dishesByTargetDay = {};
      const targetDayNames = [];

      const changedDayKeys = new Set([sourceDayKey]);

      if (validDishes.length === 0) {
        state.currentPlan.days[sourceDayKey] = {
          dishes: [{ id: 'dish_' + Date.now(), title: '', rating: 5, memo: '', ingredients: [] }]
        };
      } else {
        validDishes.forEach(dish => {
          const targetKey = dish.dayKey || state.editingDayKey || sourceDayKey;
          if (!dishesByTargetDay[targetKey]) dishesByTargetDay[targetKey] = [];
          dishesByTargetDay[targetKey].push(dish);
        });

        // 1. Reset source day if no dishes remain assigned to sourceDayKey
        if (!dishesByTargetDay[sourceDayKey]) {
          state.currentPlan.days[sourceDayKey] = {
            dishes: [{ id: 'dish_' + Date.now(), title: '', rating: 5, memo: '', ingredients: [] }]
          };
        } else {
          state.currentPlan.days[sourceDayKey] = { dishes: dishesByTargetDay[sourceDayKey] };
        }

        // 2. Append moved dishes to each target day
        Object.keys(dishesByTargetDay).forEach(targetKey => {
          if (targetKey === sourceDayKey) return; // Already handled above

          changedDayKeys.add(targetKey);
          const targetDayInfo = DAYS_OF_WEEK_BASE.find(d => d.key === targetKey) || { label: targetKey };
          targetDayNames.push(targetDayInfo.label);

          const existingTargetData = normalizeDayData(state.currentPlan.days[targetKey]);
          const existingTargetDishes = existingTargetData.dishes.filter(d => 
            d.title.trim() !== '' || (d.ingredients && d.ingredients.length > 0) || d.memo.trim() !== ''
          );

          const newMovedDishes = dishesByTargetDay[targetKey];

          // Combine existing target dishes + newly moved dishes!
          existingTargetData.dishes = [...existingTargetDishes, ...newMovedDishes];
          state.currentPlan.days[targetKey] = existingTargetData;
        });
      }

      state.saveLocal({
        scope: 'weekDays',
        weekStartDate: state.selectedWeekStartDate,
        dayKeys: Array.from(changedDayKeys)
      });
      modal.classList.remove('active');
      renderApp();

      if (targetDayNames.length > 0) {
        showToast(`献立を「${targetDayNames.join(', ')}」へ移動しました！`);
      } else {
        showToast('献立と食材を保存しました！');
      }
    });
  }

  // Restore Modal Handlers
  const restoreModal = document.getElementById('restore-selector-modal');
  const closeRestoreModalBtn = document.getElementById('close-restore-modal-btn');
  const cancelRestoreBtn = document.getElementById('cancel-restore-btn');
  const confirmRestoreBtn = document.getElementById('confirm-restore-btn');

  const closeRestoreModal = () => {
    if (restoreModal) restoreModal.classList.remove('active');
  };
  if (closeRestoreModalBtn) closeRestoreModalBtn.addEventListener('click', closeRestoreModal);
  if (cancelRestoreBtn) cancelRestoreBtn.addEventListener('click', closeRestoreModal);

  if (confirmRestoreBtn) {
    confirmRestoreBtn.addEventListener('click', () => {
      if (!selectedRestoreData) return;
      if (confirm(`選択したバックアップデータ「${selectedRestoreData.displayName}」でアプリのデータを復元しますか？（現在のデータが入れ替わります）`)) {
        state.importAllData(selectedRestoreData.data);
        closeRestoreModal();
        renderApp();
        showToast(`バックアップ「${selectedRestoreData.displayName}」から正常に復元しました！`);
      }
    });
  }

  // Copy Day Modal Handlers
  const copyModal = document.getElementById('copy-day-modal');
  const closeCopyModalBtn = document.getElementById('close-copy-modal-btn');
  const cancelCopyBtn = document.getElementById('cancel-copy-btn');
  const confirmCopyBtn = document.getElementById('confirm-copy-btn');

  const closeCopyModal = () => {
    if (copyModal) copyModal.classList.remove('active');
  };
  if (closeCopyModalBtn) closeCopyModalBtn.addEventListener('click', closeCopyModal);
  if (cancelCopyBtn) cancelCopyBtn.addEventListener('click', closeCopyModal);

  if (confirmCopyBtn) {
    confirmCopyBtn.addEventListener('click', () => {
      const targetSelect = document.getElementById('target-copy-day-select');
      if (!targetSelect || !currentCopySourceDayKey) return;
      const targetDayKey = targetSelect.value;
      copyDayMenu(currentCopySourceDayKey, targetDayKey);
      closeCopyModal();
    });
  }

  // Copy History Day Item Modal Handlers
  const copyHistModal = document.getElementById('copy-history-day-modal');
  const closeCopyHistBtn = document.getElementById('close-copy-hist-modal-btn');
  const cancelCopyHistBtn = document.getElementById('cancel-copy-hist-btn');
  const confirmCopyHistBtn = document.getElementById('confirm-copy-hist-btn');

  const closeCopyHistModal = () => {
    if (copyHistModal) copyHistModal.classList.remove('active');
  };
  if (closeCopyHistBtn) closeCopyHistBtn.addEventListener('click', closeCopyHistModal);
  if (cancelCopyHistBtn) cancelCopyHistBtn.addEventListener('click', closeCopyHistModal);

  if (confirmCopyHistBtn) {
    confirmCopyHistBtn.addEventListener('click', () => {
      const targetSelect = document.getElementById('target-copy-hist-day-select');
      const modeSelect = document.getElementById('copy-hist-mode-select');
      const targetDayKey = targetSelect ? targetSelect.value : 'mon';
      const mode = modeSelect ? modeSelect.value : 'append';

      if (pendingCatalogDishToAdd) {
        addCatalogDishToCurrentWeek(pendingCatalogDishToAdd, targetDayKey, mode);
        pendingCatalogDishToAdd = null;
        closeCopyHistModal();
      } else if (pendingCopyHistId && pendingCopyHistDayKey) {
        copyHistoryDayMenu(pendingCopyHistId, pendingCopyHistDayKey, targetDayKey, mode);
        closeCopyHistModal();
      }
    });
  }
}

/* ==========================================================================
   5. Custom Autocomplete Engine (Dish Names & Item/Ingredient Names)
   ========================================================================== */
let activeAutocompleteState = null;

function getDishAutocompleteCandidates(query) {
  const analytics = computeDishAnalytics();
  const qHira = toHiragana(query);

  const scored = [];
  analytics.forEach((item) => {
    const hira = toHiragana(item.title);
    let matchRank = 0;
    if (!qHira) {
      matchRank = 1;
    } else if (hira.startsWith(qHira)) {
      matchRank = 3;
    } else if (hira.includes(qHira)) {
      matchRank = 2;
    }
    if (matchRank > 0) {
      scored.push({
        type: 'dish',
        matchRank,
        title: item.title,
        subtitle: `採用 ${item.count}回・前回 ${item.lastDate} (${item.daysSinceLast}日前)${item.lastIngredients.length > 0 ? `・食材${item.lastIngredients.length}品` : ''}`,
        badgeText: `★${item.avgRating}`,
        badgeColor: '#f59e0b',
        count: item.count,
        lastDate: item.lastDate,
        lastMemo: item.lastMemo,
        lastRating: item.lastRating,
        lastIngredients: item.lastIngredients
      });
    }
  });

  scored.sort((a, b) => {
    if (b.matchRank !== a.matchRank) return b.matchRank - a.matchRank;
    if (b.count !== a.count) return b.count - a.count;
    return String(b.lastDate || '').localeCompare(String(a.lastDate || ''));
  });

  return scored.slice(0, 8);
}

function getItemAutocompleteCandidates(query, preferredKind = 'ingredient') {
  const entries = Object.values(state.itemCatalog || {});
  const qHira = toHiragana(query);

  const scored = [];
  entries.forEach((item) => {
    if (!item || !item.name) return;
    const hira = toHiragana(item.name);
    let matchRank = 0;
    if (!qHira) {
      matchRank = 1;
    } else if (hira.startsWith(qHira)) {
      matchRank = 3;
    } else if (hira.includes(qHira)) {
      matchRank = 2;
    }
    if (matchRank > 0) {
      const store = (state.stores || []).find((s) => s.id === item.lastStoreId) || { name: 'その他', color: '#64748b' };
      const kindBonus = (item.kind === preferredKind || item.kind === 'both') ? 1 : 0;
      scored.push({
        type: 'item',
        matchRank,
        kindBonus,
        name: item.name,
        title: item.name,
        subtitle: `使用 ${item.count || 1}回`,
        badgeText: store.name,
        badgeColor: store.color || '#64748b',
        lastStoreId: item.lastStoreId || 'other',
        count: item.count || 1,
        lastUsedAt: item.lastUsedAt || ''
      });
    }
  });

  scored.sort((a, b) => {
    if (b.matchRank !== a.matchRank) return b.matchRank - a.matchRank;
    if (b.kindBonus !== a.kindBonus) return b.kindBonus - a.kindBonus;
    if (b.count !== a.count) return b.count - a.count;
    return String(b.lastUsedAt).localeCompare(String(a.lastUsedAt));
  });

  return scored.slice(0, 8);
}

function hideAutocompleteDropdown() {
  const dd = document.getElementById('autocomplete-dropdown');
  if (dd) {
    dd.classList.remove('open');
    dd.innerHTML = '';
  }
  activeAutocompleteState = null;
}

function positionAutocompleteDropdown(inputEl) {
  const dd = document.getElementById('autocomplete-dropdown');
  if (!dd || !inputEl) return;
  const rect = inputEl.getBoundingClientRect();
  const viewportH = window.innerHeight || 700;
  const spaceBelow = viewportH - rect.bottom;
  const maxHeight = Math.min(260, Math.max(120, spaceBelow - 16));

  dd.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - Math.max(rect.width, 220) - 8))}px`;
  dd.style.width = `${Math.max(rect.width, 220)}px`;

  if (spaceBelow < 150 && rect.top > 180) {
    dd.style.top = 'auto';
    dd.style.bottom = `${viewportH - rect.top + 4}px`;
    dd.style.maxHeight = `${Math.min(240, rect.top - 16)}px`;
  } else {
    dd.style.bottom = 'auto';
    dd.style.top = `${rect.bottom + 4}px`;
    dd.style.maxHeight = `${maxHeight}px`;
  }
}

function showAutocompleteDropdown(inputEl, candidates, onSelect) {
  const dd = document.getElementById('autocomplete-dropdown');
  if (!dd) return;

  if (!Array.isArray(candidates) || candidates.length === 0) {
    hideAutocompleteDropdown();
    return;
  }

  activeAutocompleteState = {
    inputEl,
    candidates,
    onSelect,
    activeIndex: -1
  };

  dd.innerHTML = candidates.map((c, idx) => `
    <div class="autocomplete-item" role="option" data-ac-idx="${idx}">
      <div class="autocomplete-item-main">
        <div class="autocomplete-item-title">${escapeHtml(c.title)}</div>
        ${c.subtitle ? `<div class="autocomplete-item-sub">${escapeHtml(c.subtitle)}</div>` : ''}
      </div>
      ${c.badgeText ? `<div class="autocomplete-item-meta"><span class="store-tag" style="background-color:${escapeHtml(c.badgeColor || '#64748b')};">${escapeHtml(c.badgeText)}</span></div>` : ''}
    </div>
  `).join('');

  dd.querySelectorAll('.autocomplete-item').forEach((row) => {
    const selectHandler = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const idx = parseInt(row.getAttribute('data-ac-idx'), 10);
      const chosen = candidates[idx];
      if (chosen && typeof onSelect === 'function') {
        hideAutocompleteDropdown();
        onSelect(chosen);
      }
    };
    row.addEventListener('pointerdown', selectHandler);
  });

  positionAutocompleteDropdown(inputEl);
  dd.classList.add('open');
}

function attachAutocomplete(inputEl, { getCandidates, onSelect }) {
  if (!inputEl || inputEl.dataset.acAttached === 'true') return;
  inputEl.dataset.acAttached = 'true';
  inputEl.setAttribute('autocomplete', 'off');

  let isComposing = false;

  const refresh = () => {
    if (isComposing) return;
    const candidates = getCandidates(inputEl.value || '');
    showAutocompleteDropdown(inputEl, candidates, onSelect);
  };

  inputEl.addEventListener('compositionstart', () => { isComposing = true; });
  inputEl.addEventListener('compositionend', () => {
    isComposing = false;
    refresh();
  });

  inputEl.addEventListener('focus', refresh);
  inputEl.addEventListener('input', refresh);

  inputEl.addEventListener('keydown', (e) => {
    if (!activeAutocompleteState || activeAutocompleteState.inputEl !== inputEl) return;
    const dd = document.getElementById('autocomplete-dropdown');
    if (!dd || !dd.classList.contains('open')) return;

    const { candidates } = activeAutocompleteState;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      activeAutocompleteState.activeIndex = (activeAutocompleteState.activeIndex + 1) % candidates.length;
      dd.querySelectorAll('.autocomplete-item').forEach((el, i) => {
        el.classList.toggle('active', i === activeAutocompleteState.activeIndex);
      });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      activeAutocompleteState.activeIndex = (activeAutocompleteState.activeIndex - 1 + candidates.length) % candidates.length;
      dd.querySelectorAll('.autocomplete-item').forEach((el, i) => {
        el.classList.toggle('active', i === activeAutocompleteState.activeIndex);
      });
    } else if (e.key === 'Enter' && activeAutocompleteState.activeIndex >= 0) {
      e.preventDefault();
      const chosen = candidates[activeAutocompleteState.activeIndex];
      if (chosen) {
        hideAutocompleteDropdown();
        onSelect(chosen);
      }
    } else if (e.key === 'Escape') {
      hideAutocompleteDropdown();
    }
  });

  inputEl.addEventListener('blur', () => {
    setTimeout(() => {
      if (activeAutocompleteState && activeAutocompleteState.inputEl === inputEl) {
        hideAutocompleteDropdown();
      }
    }, 180);
  });
}

window.addEventListener('scroll', () => {
  if (activeAutocompleteState && activeAutocompleteState.inputEl) {
    positionAutocompleteDropdown(activeAutocompleteState.inputEl);
  }
}, true);

window.addEventListener('resize', () => {
  if (activeAutocompleteState && activeAutocompleteState.inputEl) {
    positionAutocompleteDropdown(activeAutocompleteState.inputEl);
  }
});

function escapeHtml(str) {
  if (!str) return '';
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
}
