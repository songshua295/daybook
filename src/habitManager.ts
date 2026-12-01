/**
 * habitManager.ts — 习惯打卡模块（每习惯一个 md 文件）
 *
 * 数据存储：<diaryFolder>/habits/<文件名>.md
 * - frontmatter 存习惯定义，键一律中文、单冒号（名称/图标/颜色/每日次数/有效期.开始日期/已归档/
 *   执行日/上下班打卡/快捷时刻；除日志外全部可选，缺省值见 parseHabitFile）；旧英文键（name 等）只读兼容
 * - 正文按 `### YYYY-MM-DD` 分组记录打卡：`- [x] HH:mm - 备注`
 * - `- [-]` = 当日跳过；`- [ ]` = 忽略；尾部 ` +1` 金币后缀读时忽略
 * - 显示名以 frontmatter 名称 为准，文件名只是 sanitize 后的存储句柄
 * - 内部 id = 文件名 stem（改名不丢记录）
 *
 * 格式参考：文档/习惯md文档数据记录格式案例.md
 */

import { App, Notice, TFile, normalizePath, parseYaml, stringifyYaml, moment } from "obsidian";
import type { DaybookSettings } from "./settings";

/* ── 数据模型 ── */

export interface HabitConfig {
  id: string;           // = 文件名 stem，稳定不变
  name: string;         // 显示名（frontmatter name 优先）
  icon: string;         // emoji
  color: string;        // hex
  timesPerDay: number;  // 执行日当天的目标次数（= frequency_value）
  startDate: string;    // YYYY-MM-DD
  archived?: boolean;
  filePath: string;     // habits/<文件名>.md
  executeDays?: number[]; // 1=周一…7=周日；空/缺省 = 每天执行
  /** 上下班打卡型：点打卡时弹出时间选择（默认当前时间），常用时间可一键打卡 */
  attendance?: boolean;
  /** 常用打卡时间（HH:mm，升序去重），仅 attendance 时有意义 */
  quickTimes?: string[];
  /** 最近手动设置过的打卡时间（HH:mm，最多 2 个，新的在前），仅 attendance；独立于设置页的快捷时刻 */
  recentTimes?: string[];
}

/** 旧 data.json 中的习惯定义（无 filePath），仅供迁移读取 */
export type LegacyHabitDef = Omit<HabitConfig, "filePath"> & { filePath?: string };

/** 一次打卡记录（同一天可有多条） */
export interface CheckinRow {
  habitId: string;
  date: string;       // YYYY-MM-DD
  time?: string;      // HH:mm
  note?: string;
  skipped: boolean;
  /** 班次角色（仅上下班型）：默认按时间顺序两两配对推导，只在打卡时手动指定且与推导不一致时落盘（+上班/+下班） */
  role?: "in" | "out";
}

/** 一个习惯文件的完整解析结果 */
export interface HabitData {
  config: HabitConfig;
  rows: CheckinRow[];
  /** frontmatter 原始对象（写回时保留插件不消费的键） */
  rawFrontmatter: Record<string, unknown>;
}

export interface HabitStats {
  todayCount: number;
  currentStreak: number;
  bestStreak: number;
  totalCheckins: number;
}

/* ── 常量与工具 ── */

const HABITS_FILE_LEGACY_NAME = "_habits.md";
const PRESET_COLORS = ["#4caf50", "#ff9800", "#9c27b0", "#2196f3", "#e91e63", "#607d8b", "#f44336", "#3f51b5"];
const LOG_HEADING = "## 📝 打卡日志";

/** 去掉文件系统非法字符，作为存储句柄 */
export function sanitizeHabitName(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|#^\[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  return cleaned.slice(0, 60);
}

function hashColor(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return PRESET_COLORS[h % PRESET_COLORS.length];
}

/** 归一化日期为 YYYY-MM-DD（补前导零；Date 对象取本地日期） */
function normalizeDate(raw: unknown): string | null {
  if (raw instanceof Date && !isNaN(raw.getTime())) {
    return `${raw.getFullYear()}-${String(raw.getMonth() + 1).padStart(2, "0")}-${String(raw.getDate()).padStart(2, "0")}`;
  }
  if (typeof raw !== "string") return null;
  const m = raw.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!m) return null;
  return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
}

/** 宽松解析 execute_days：仅保留 1~7，去重升序；全选 = 每天（空数组） */
function normalizeExecuteDays(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const set = new Set<number>();
  for (const v of raw) {
    const n = typeof v === "number" ? v : parseInt(String(v), 10);
    if (Number.isInteger(n) && n >= 1 && n <= 7) set.add(n);
  }
  const list = [...set].sort((a, b) => a - b);
  if (list.length === 0 || list.length === 7) return undefined;
  return list;
}

/** 校验 HH:mm */
export function isValidHHmm(s: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
}

/** 归一化常用时间列表：仅保留合法 HH:mm，去重升序，最多 8 个 */
export function normalizeQuickTimes(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const set = new Set<string>();
  for (const v of raw) {
    const s = String(v).trim();
    if (isValidHHmm(s)) set.add(s);
  }
  const list = [...set].sort();
  return list.length > 0 ? list.slice(0, 8) : undefined;
}

/** 归一化「最近常用」：仅保留合法 HH:mm，去重，保持先后（新在前），最多 2 个 */
function normalizeRecentTimes(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const list: string[] = [];
  for (const v of raw) {
    const s = String(v).trim();
    if (isValidHHmm(s) && !list.includes(s)) list.push(s);
  }
  return list.length > 0 ? list.slice(0, 2) : undefined;
}

/** 是否执行日（非执行日 = 休息，不打卡不断连） */
export function isExecuteDay(habit: Pick<HabitConfig, "executeDays">, dateStr: string): boolean {
  const list = habit.executeDays;
  if (!list || list.length === 0) return true;
  return list.includes(moment(dateStr, "YYYY-MM-DD").isoWeekday());
}

/* ── 文件路径 ── */

export function habitsFolderPath(settings: DaybookSettings): string {
  const custom = (settings.habitsFolder ?? "").trim().replace(/\/+$/, "");
  if (custom) return normalizePath(custom);
  const folder = settings.diaryFolder.trim().replace(/\/$/, "");
  return normalizePath(folder ? `${folder}/habits` : "habits");
}

function fileStem(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return base.endsWith(".md") ? base.slice(0, -3) : base;
}

/* ── 解析 / 序列化 ── */

function extractFrontmatter(content: string): { fm: Record<string, unknown>; body: string } {
  const m = content.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/);
  if (!m) return { fm: {}, body: content };
  try {
    const parsed = parseYaml(m[1]);
    const fm = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
    return { fm, body: content.slice(m[0].length) };
  } catch {
    return { fm: {}, body: content };
  }
}

/* ── frontmatter 键名（中文键写盘；旧英文键只读兼容） ── */

/** 中文键 → 内部英文键（validity.start_date 对应 有效期.开始日期） */
const FM_CN_TO_EN: Record<string, string> = {
  "名称": "name", "图标": "icon", "颜色": "color",
  "频率类型": "frequency_type", "每日次数": "frequency_value",
  "已归档": "is_archived", "执行日": "execute_days",
  "上下班打卡": "attendance", "快捷时刻": "quick_times", "有效期": "validity",
  "最近常用": "recent_times",
};
const FM_VALIDITY_CN_TO_EN: Record<string, string> = { "开始日期": "start_date" };

/**
 * 磁盘 frontmatter → 内部英文键空间：中文键翻译成英文键（中文优先），英文键原样保留。
 * 解析与序列化都在这个空间里工作，写盘前再用 translateFrontmatterOut 翻回中文键。
 */
function translateFrontmatterIn(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!FM_CN_TO_EN[k]) out[k] = v; // 先铺英文/未知键
  }
  for (const [k, v] of Object.entries(raw)) {
    const en = FM_CN_TO_EN[k];
    if (!en) continue; // 中文键后铺，覆盖同名英文键
    if (en === "validity" && v && typeof v === "object" && !Array.isArray(v)) {
      const base = out.validity && typeof out.validity === "object" && !Array.isArray(out.validity)
        ? { ...(out.validity as Record<string, unknown>) }
        : {};
      for (const [vk, vv] of Object.entries(v as Record<string, unknown>)) {
        base[FM_VALIDITY_CN_TO_EN[vk] ?? vk] = vv;
      }
      out.validity = base;
    } else {
      out[en] = v;
    }
  }
  return out;
}

/** 内部英文键空间 → 写盘 frontmatter：消费过的英文键翻成中文键，未知键原样保留 */
function translateFrontmatterOut(fm: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fm)) {
    const cn = Object.entries(FM_CN_TO_EN).find(([, en]) => en === k)?.[0];
    if (!cn) { out[k] = v; continue; }
    if (k === "validity" && v && typeof v === "object" && !Array.isArray(v)) {
      const cnV: Record<string, unknown> = {};
      for (const [vk, vv] of Object.entries(v as Record<string, unknown>)) {
        cnV[vk === "start_date" ? "开始日期" : vk] = vv;
      }
      out[cn] = cnV;
    } else {
      out[cn] = v;
    }
  }
  return out;
}

/** 解析日志正文：`### 日期` 分组 + `- [x] HH:mm - 备注` / `- [-]` 跳过 */
function parseHabitRows(habitId: string, body: string): CheckinRow[] {
  const rows: CheckinRow[] = [];
  let currentDate: string | null = null;
  let dayHasSkip = false;
  for (const rawLine of body.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const dayMatch = line.match(/^#{2,3}\s+(\d{4}-\d{1,2}-\d{1,2})\b/);
    if (dayMatch) {
      currentDate = normalizeDate(dayMatch[1]);
      dayHasSkip = false;
      continue;
    }
    if (!currentDate) continue;
    const itemMatch = line.match(/^-\s*\[([xX-])\]\s*(.*)$/);
    if (!itemMatch) continue; // 含 `- [ ]` 未勾选行
    let rest = itemMatch[2].trim();
    let time: string | undefined;
    const t = rest.match(/^(\d{1,2}:\d{2})(?::\d{2})?\b/);
    if (t) {
      time = /\d{2}:\d{2}/.test(t[1]) ? t[1] : `0${t[1]}`;
      rest = rest.slice(t[0].length).replace(/^\s*[-–—]\s*/, "").trim();
    }
    // 去掉金币后缀（如 " +1"），写回时不再产生
    rest = rest.replace(/\s*\+\d+\s*$/, "").trim();
    // 手动指定的班次角色后缀（+上班 / +下班），读出后剥掉
    let role: CheckinRow["role"] | undefined;
    const roleM = rest.match(/\s*\+(上班|下班)\s*$/);
    if (roleM) {
      role = roleM[1] === "上班" ? "in" : "out";
      rest = rest.slice(0, roleM.index).trim();
    }
    const skipped = itemMatch[1] === "-";
    if (skipped && dayHasSkip) continue; // 跳过每日至多一条，取首条
    if (skipped) dayHasSkip = true;
    rows.push({ habitId, date: currentDate, time, note: rest || undefined, skipped, role });
  }
  return rows;
}

/** 解析单个习惯文件（无 frontmatter 的纯日志文件也可解析） */
export function parseHabitFile(path: string, content: string): HabitData | null {
  const id = fileStem(path);
  if (!id) return null;
  const { fm: rawFm, body } = extractFrontmatter(content);
  const fm = translateFrontmatterIn(rawFm); // 中文键翻回英文内部键（中文优先）
  const rows = parseHabitRows(id, body);

  const name = typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : id;
  const icon = typeof fm.icon === "string" && fm.icon.trim() ? fm.icon.trim() : "✅";
  const color = typeof fm.color === "string" && /^#[0-9a-fA-F]{3,8}$/.test(fm.color.trim())
    ? fm.color.trim()
    : hashColor(name);
  const fv = typeof fm.frequency_value === "number" ? fm.frequency_value : parseInt(String(fm.frequency_value ?? ""), 10);
  const timesPerDay = Number.isFinite(fv) && fv >= 1 ? Math.min(20, Math.floor(fv)) : 1;
  const validity = fm.validity && typeof fm.validity === "object" ? (fm.validity as Record<string, unknown>) : {};
  const startDate = normalizeDate(validity.start_date)
    ?? (rows.length > 0 ? [...rows.map(r => r.date)].sort()[0] : moment().format("YYYY-MM-DD"));

  const config: HabitConfig = {
    id,
    name,
    icon,
    color,
    timesPerDay,
    startDate,
    archived: fm.is_archived === true,
    filePath: path,
    executeDays: normalizeExecuteDays(fm.execute_days),
    attendance: fm.attendance === true,
    quickTimes: normalizeQuickTimes(fm.quick_times),
    recentTimes: normalizeRecentTimes(fm.recent_times),
  };
  return { config, rows, rawFrontmatter: fm };
}

function timeKey(t?: string): string {
  return t ?? "99:99";
}

/**
 * 序列化为习惯 md 文件。
 * 只写"写入策略"命中的键 + 原样保留 rawFrontmatter 中插件不消费的键；
 * 新建文件时传 full=true 写入全部消费键。
 */
export function serializeHabitFile(
  config: HabitConfig,
  rows: CheckinRow[],
  rawFrontmatter: Record<string, unknown> = {},
  full = false
): string {
  const stem = fileStem(config.filePath);
  // 中文键翻回英文内部键再处理（writeHabitFile 直接喂磁盘原文，键可能是中文；已翻译的输入幂等）
  const fm: Record<string, unknown> = translateFrontmatterIn({ ...rawFrontmatter });

  if (full || config.name !== stem || fm.name !== undefined) fm.name = config.name;
  else delete fm.name;

  if (full || config.icon !== "✅" || fm.icon !== undefined) fm.icon = config.icon;
  else delete fm.icon;

  if (full || fm.color !== undefined) fm.color = config.color;
  else delete fm.color;

  // 频率类型：只在插件新建时写「每天」；用户手写的其他值（weekly 等）原样保留
  if (full && fm.frequency_type === undefined) fm.frequency_type = "每天";

  // 每日次数：非「每天」的文件不改写用户的数值语义（旧值 daily 与 每天 等价）
  const rawType = typeof fm.frequency_type === "string" ? fm.frequency_type.trim().toLowerCase() : "";
  const nonDailyType = typeof fm.frequency_type === "string" && rawType !== "daily" && rawType !== "每天";
  if (config.timesPerDay > 1) fm.frequency_value = config.timesPerDay;
  else if (!nonDailyType) delete fm.frequency_value;

  if (config.archived || fm.is_archived !== undefined) fm.is_archived = !!config.archived;
  else delete fm.is_archived;

  if (config.executeDays && config.executeDays.length > 0) fm.execute_days = [...config.executeDays].sort((a, b) => a - b);
  else delete fm.execute_days;

  if (config.attendance || fm.attendance !== undefined) fm.attendance = !!config.attendance;
  else delete fm.attendance;

  if (config.attendance && config.quickTimes && config.quickTimes.length > 0) fm.quick_times = [...config.quickTimes];
  else delete fm.quick_times;

  if (config.attendance && config.recentTimes && config.recentTimes.length > 0) fm.recent_times = [...config.recentTimes];
  else delete fm.recent_times;

  const validity = fm.validity && typeof fm.validity === "object" && !Array.isArray(fm.validity)
    ? { ...(fm.validity as Record<string, unknown>) }
    : undefined;
  if (full || validity) {
    fm.validity = { ...(validity ?? {}), start_date: config.startDate };
  } else {
    delete fm.validity;
  }

  const out: string[] = ["---", stringifyYaml(translateFrontmatterOut(fm)).trimEnd(), "---", "", LOG_HEADING, ""];

  const byDate = new Map<string, CheckinRow[]>();
  for (const r of rows) {
    if (!byDate.has(r.date)) byDate.set(r.date, []);
    byDate.get(r.date)!.push(r);
  }
  const dates = [...byDate.keys()].sort((a, b) => b.localeCompare(a));
  for (const d of dates) {
    out.push(`### ${d}`);
    const group = [...byDate.get(d)!].sort((a, b) => timeKey(a.time).localeCompare(timeKey(b.time)));
    for (const r of group) {
      const note = r.note?.replace(/[\r\n]+/g, " ").trim();
      let line = r.skipped ? "- [-]" : "- [x]";
      if (r.time) line += ` ${r.time}`;
      if (note) line += line.length > 5 ? ` - ${note}` : ` ${note}`;
      if (r.role === "in") line += " +上班";
      else if (r.role === "out") line += " +下班";
      out.push(line);
    }
    out.push("");
  }
  return out.join("\n").replace(/\s+$/, "") + "\n";
}

/* ── 加载 ── */

function habitFiles(app: App, settings: DaybookSettings): TFile[] {
  const prefix = habitsFolderPath(settings) + "/";
  return app.vault
    .getMarkdownFiles()
    .filter(f => f.path.startsWith(prefix) && !f.path.slice(prefix.length).includes("/"))
    .sort((a, b) => a.basename.localeCompare(b.basename));
}

/** 扫描 habits 目录，解析全部习惯（定义 + 记录） */
export async function loadHabits(app: App, settings: DaybookSettings): Promise<HabitData[]> {
  const out: HabitData[] = [];
  for (const file of habitFiles(app, settings)) {
    try {
      const content = await app.vault.read(file);
      const data = parseHabitFile(file.path, content);
      if (data) out.push(data);
    } catch (e) {
      console.warn("[Daybook] 习惯文件解析失败：", file.path, e);
    }
  }
  return out;
}

/** 重新读取单个习惯文件（读-改-写的"读"） */
export async function readHabitFile(app: App, habit: HabitConfig): Promise<HabitData> {
  const file = app.vault.getAbstractFileByPath(habit.filePath) as TFile | null;
  if (!file) {
    // 文件被外部删除：以内存配置重建空数据
    return { config: { ...habit }, rows: [], rawFrontmatter: {} };
  }
  const content = await app.vault.read(file);
  const data = parseHabitFile(file.path, content);
  if (!data) throw new Error("无法解析习惯文件: " + file.path);
  data.config = { ...data.config, ...{ executeDays: data.config.executeDays ?? habit.executeDays } };
  return data;
}

async function ensureFolder(app: App, folderPath: string): Promise<void> {
  if (!folderPath) return;
  if (!app.vault.getAbstractFileByPath(folderPath)) {
    await app.vault.createFolder(folderPath);
  }
}

/** 写回单个习惯文件（写时重读磁盘内容，保留手动编辑与扩展键） */
async function writeHabitFile(app: App, habit: HabitConfig, rows: CheckinRow[]): Promise<void> {
  let rawFm: Record<string, unknown> = {};
  const file = app.vault.getAbstractFileByPath(habit.filePath) as TFile | null;
  if (file) {
    try {
      rawFm = extractFrontmatter(await app.vault.read(file)).fm;
    } catch {
      // ignore, 用内存值兜底
    }
  }
  const content = serializeHabitFile(habit, rows, rawFm);
  if (file) {
    await app.vault.modify(file, content);
  } else {
    const folder = habit.filePath.slice(0, habit.filePath.lastIndexOf("/"));
    await ensureFolder(app, folder);
    await app.vault.create(habit.filePath, content);
  }
}

/* ── 打卡操作（单文件读-改-写） ── */

function nowHHmm(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** 打卡一次（新增记录；time 省略 = 当前时间，非法格式一律回退当前时间），返回记录的时间。
 *  role：上下班型手动指定的班次角色（上班/下班）；缺省或与顺序推断一致时不落盘。 */
export async function checkinHabit(
  app: App,
  habit: HabitConfig,
  date: string,
  time?: string,
  role?: "in" | "out"
): Promise<string> {
  const data = await readHabitFile(app, habit);
  const t = time && isValidHHmm(time) ? time : nowHHmm();
  const inferred = lastOpenShift(data.rows, habit.id) ? "out" : "in";
  data.rows.push({
    habitId: habit.id, date, time: t, skipped: false,
    role: role && role !== inferred ? role : undefined,
  });
  await writeHabitFile(app, habit, data.rows);
  return t;
}

/** 记录一次手动设置的时间到「最近常用」（最多 2 个，新的在前），仅上下班型写盘 */
export async function recordRecentManualTime(app: App, habit: HabitConfig, time: string): Promise<void> {
  if (!habit.attendance || !isValidHHmm(time)) return;
  const data = await readHabitFile(app, habit);
  const next: HabitConfig = {
    ...data.config,
    recentTimes: [time, ...(data.config.recentTimes ?? []).filter(t => t !== time)].slice(0, 2),
  };
  await writeHabitFile(app, next, data.rows);
}

/** 删除指定时间的一次打卡（返回是否删掉） */
export async function deleteCheckinAt(
  app: App,
  habit: HabitConfig,
  date: string,
  time?: string
): Promise<boolean> {
  const data = await readHabitFile(app, habit);
  const idx = data.rows.findIndex(r =>
    !r.skipped && r.date === date && r.time === time
  );
  if (idx < 0) return false;
  data.rows.splice(idx, 1);
  await writeHabitFile(app, habit, data.rows);
  return true;
}

/** 撤销最近一次打卡（时间最晚的一条） */
export async function uncheckLast(app: App, habit: HabitConfig, date: string): Promise<boolean> {
  const data = await readHabitFile(app, habit);
  let idx = -1, best = "";
  data.rows.forEach((r, i) => {
    if (r.skipped || r.date !== date) return;
    const t = r.time ?? "";
    if (idx < 0 || t >= best) { idx = i; best = t; }
  });
  if (idx < 0) return false;
  data.rows.splice(idx, 1);
  await writeHabitFile(app, habit, data.rows);
  return true;
}

/** 清空某天的全部打卡（含跳过标记） */
export async function clearDayCheckins(app: App, habit: HabitConfig, date: string): Promise<void> {
  const data = await readHabitFile(app, habit);
  const next = data.rows.filter(r => !(r.date === date));
  await writeHabitFile(app, habit, next);
}

/** 标记某天为跳过（不算未完成、不中断连续） */
export async function skipDay(app: App, habit: HabitConfig, date: string, note?: string): Promise<void> {
  const data = await readHabitFile(app, habit);
  const idx = data.rows.findIndex(r => r.date === date && r.skipped);
  if (idx >= 0) {
    data.rows[idx].note = note;
  } else {
    data.rows.push({ habitId: habit.id, date, skipped: true, note });
  }
  await writeHabitFile(app, habit, data.rows);
}

/** 取消某天的跳过标记 */
export async function removeSkip(app: App, habit: HabitConfig, date: string): Promise<void> {
  const data = await readHabitFile(app, habit);
  const next = data.rows.filter(r => !(r.date === date && r.skipped));
  await writeHabitFile(app, habit, next);
}

/** 更新某天备注（写在最近一次打卡上；无打卡则挂在跳过记录上；都没有则新建一次带备注的打卡） */
export async function setCheckinNote(
  app: App,
  habit: HabitConfig,
  date: string,
  note: string
): Promise<void> {
  const data = await readHabitFile(app, habit);
  const dayRows = data.rows.filter(r => r.date === date);
  const nonSkip = dayRows.filter(r => !r.skipped);
  const target = nonSkip.length > 0
    ? nonSkip[nonSkip.length - 1]
    : dayRows.length > 0
      ? dayRows[0]
      : null;
  const trimmed = note.trim() || undefined;
  if (target) target.note = trimmed;
  else data.rows.push({ habitId: habit.id, date, time: nowHHmm(), note: trimmed, skipped: false });
  await writeHabitFile(app, habit, data.rows);
}

/* ── 习惯文件增删 ── */

export interface HabitDraft {
  name: string;
  icon: string;
  color: string;
  timesPerDay: number;
  executeDays?: number[];
  archived?: boolean;
  attendance?: boolean;
  quickTimes?: string[];
}

function uniqueHabitPath(app: App, dir: string, stem: string): string {
  let candidate = stem;
  let n = 2;
  while (app.vault.getAbstractFileByPath(normalizePath(`${dir}/${candidate}.md`))) {
    candidate = `${stem}-${n++}`;
  }
  return normalizePath(`${dir}/${candidate}.md`);
}

/** 新建习惯文件（文件名 = sanitize(name)，冲突自动加后缀），返回新配置 */
export async function createHabitFile(
  app: App,
  settings: DaybookSettings,
  draft: HabitDraft,
  startDate?: string
): Promise<HabitConfig> {
  const dir = habitsFolderPath(settings);
  await ensureFolder(app, dir);
  const id = `h-${Date.now().toString(36)}`;
  const stem = sanitizeHabitName(draft.name) || id;
  const filePath = uniqueHabitPath(app, dir, stem);
  const habit: HabitConfig = {
    id: fileStem(filePath),
    name: draft.name.trim() || fileStem(filePath),
    icon: draft.icon.trim() || "🎉",
    color: draft.color,
    timesPerDay: Math.min(20, Math.max(1, draft.timesPerDay || 1)),
    startDate: startDate ?? moment().format("YYYY-MM-DD"),
    filePath,
    executeDays: draft.executeDays && draft.executeDays.length > 0 && draft.executeDays.length < 7
      ? [...draft.executeDays].sort((a, b) => a - b)
      : undefined,
    attendance: draft.attendance || undefined,
    quickTimes: draft.attendance ? normalizeQuickTimes(draft.quickTimes) : undefined,
  };
  await app.vault.create(filePath, serializeHabitFile(habit, [], {}, true));
  return habit;
}

/** 更新习惯定义（只改 frontmatter，不动文件名；未知扩展键原样保留） */
export async function updateHabitConfig(
  app: App,
  habit: HabitConfig,
  draft: Partial<HabitDraft>
): Promise<HabitConfig> {
  const data = await readHabitFile(app, habit);
  const next: HabitConfig = {
    ...data.config,
    name: draft.name?.trim() || data.config.name,
    icon: draft.icon?.trim() || data.config.icon,
    color: draft.color ?? data.config.color,
    timesPerDay: draft.timesPerDay !== undefined
      ? Math.min(20, Math.max(1, draft.timesPerDay || 1))
      : data.config.timesPerDay,
    archived: draft.archived !== undefined ? draft.archived : data.config.archived,
    executeDays: draft.executeDays !== undefined
      ? (draft.executeDays.length > 0 && draft.executeDays.length < 7 ? [...draft.executeDays].sort((a, b) => a - b) : undefined)
      : data.config.executeDays,
    attendance: draft.attendance !== undefined ? (draft.attendance || undefined) : data.config.attendance,
    quickTimes: draft.attendance !== undefined || draft.quickTimes !== undefined
      ? ((draft.attendance ?? data.config.attendance)
        ? normalizeQuickTimes(draft.quickTimes ?? data.config.quickTimes)
        : undefined)
      : data.config.quickTimes,
  };
  await writeHabitFile(app, next, data.rows);
  return next;
}

/** 删除习惯文件（移入回收站） */
export async function deleteHabitFile(app: App, habit: HabitConfig): Promise<void> {
  const file = app.vault.getAbstractFileByPath(habit.filePath) as TFile | null;
  if (file) await app.fileManager.trashFile(file);
}

/* ── 聚合读取（Dashboard/TodayPanel 兼容入口） ── */

/** 汇总全部习惯的打卡记录（同旧签名语义，habitId = 文件 stem） */
export async function readCheckins(app: App, settings: DaybookSettings): Promise<CheckinRow[]> {
  const habits = await loadHabits(app, settings);
  return habits.flatMap(h => h.rows);
}

/* ── 旧数据迁移（一次性） ── */

/** 旧 `_habits.md` 的行格式：`- [habitId] [time:: HH:mm] [note:: x] [skipped:: true]` */
function parseLegacyCheckins(content: string): CheckinRow[] {
  const rows: CheckinRow[] = [];
  let currentDate: string | null = null;
  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const dayMatch = line.match(/^##\s+(\d{4}-\d{1,2}-\d{1,2})/);
    if (dayMatch) {
      currentDate = normalizeDate(dayMatch[1]);
      continue;
    }
    const rowMatch = line.match(/^-\s+\[([^\]]+)\](.*)$/);
    if (!rowMatch || !currentDate) continue;
    const habitId = rowMatch[1].trim();
    const rest = rowMatch[2];
    const timeMatch = rest.match(/\[time::\s*(\d{1,2}:\d{2})\]/i);
    const noteMatch = rest.match(/\[note::([^\]]*)\]/i);
    const skipMatch = rest.match(/\[skipped::\s*(true|false)\]/i);
    rows.push({
      habitId,
      date: currentDate,
      time: timeMatch?.[1],
      note: noteMatch?.[1]?.trim() || undefined,
      skipped: skipMatch?.[1]?.toLowerCase() === "true",
    });
  }
  return rows;
}

/**
 * 把 settings.habits + 旧 _habits.md 迁移为"每习惯一个文件"。
 * 返回 true 表示有变更（调用方需 saveSettings）。失败抛错由调用方兜底。
 */
export async function migrateLegacyHabits(app: App, settings: DaybookSettings): Promise<boolean> {
  if (settings.habitsMigratedV2) return false;
  const legacyDefs: LegacyHabitDef[] = Array.isArray(settings.habits) ? settings.habits : [];
  const folder = settings.diaryFolder.trim().replace(/\/$/, "");
  const legacyPath = normalizePath(folder ? `${folder}/${HABITS_FILE_LEGACY_NAME}` : HABITS_FILE_LEGACY_NAME);
  const legacyFile = app.vault.getAbstractFileByPath(legacyPath) as TFile | null;

  if (legacyDefs.length === 0 && !legacyFile) {
    settings.habitsMigratedV2 = true;
    return true;
  }

  const legacyRows = legacyFile ? parseLegacyCheckins(await app.vault.read(legacyFile)) : [];
  const defIds = new Set(legacyDefs.map(d => d.id));
  const hasOrphans = legacyRows.some(r => !defIds.has(r.habitId));

  for (const def of legacyDefs) {
    const draft: HabitDraft = {
      name: def.name,
      icon: def.icon,
      color: def.color,
      timesPerDay: def.timesPerDay,
    };
    const rowsForHabit = legacyRows.filter(r => r.habitId === def.id);
    const habit = await createHabitFile(app, settings, draft, normalizeDate(def.startDate) ?? undefined);
    const merged = rowsForHabit.map(r => ({ ...r, habitId: habit.id }));
    await writeHabitFile(app, habit, merged);
  }

  if (legacyFile) {
    if (hasOrphans) {
      // 有无主记录：整个旧文件改名保留（其中已迁移的行在新文件里另有一份）
      const backupPath = normalizePath(folder ? `${folder}/_habits-旧数据备份.md` : "_habits-旧数据备份.md");
      const uniqueBackup = uniqueHabitPath(app, backupPath.slice(0, backupPath.lastIndexOf("/")), "_habits-旧数据备份");
      await app.vault.rename(legacyFile, uniqueBackup);
      new Notice("旧习惯文件中存在未迁移的打卡记录，已备份为 _habits-旧数据备份.md");
    } else {
      await app.fileManager.trashFile(legacyFile);
    }
  }

  settings.habits = [];
  settings.habitsMigratedV2 = true;
  return true;
}

/**
 * 一次性迁移：习惯 frontmatter 英文键（name/icon/…）→ 中文键（名称/图标/…），
 * 顺带把旧日志标题「(Check-in Log)」换掉。逐文件重序列化 → 回读比对 config/rows，
 * 校验通过才写盘（原内容先备份 .bak）；不一致的文件跳过保留原样。
 * 返回 true 表示设置有变化（旗标置位），调用方需 saveSettings。
 */
export async function migrateHabitKeys(app: App, settings: DaybookSettings): Promise<boolean> {
  if (settings.habitKeysMigratedV1) return false;
  settings.habitKeysMigratedV1 = true; // 新安装无旧文件也置旗标，避免每次启动空跑
  const legacyFmKeys = Object.values(FM_CN_TO_EN);
  let changed = 0;
  let failed = 0;
  for (const data of await loadHabits(app, settings)) {
    const file = app.vault.getAbstractFileByPath(data.config.filePath) as TFile | null;
    if (!file) continue;
    const fm = data.rawFrontmatter;
    const hasLegacy = legacyFmKeys.some(k => fm[k] !== undefined)
      || (() => {
        const v = fm.validity;
        return !!(v && typeof v === "object" && !Array.isArray(v) && (v as Record<string, unknown>).start_date !== undefined);
      })();
    let content: string;
    try {
      content = await app.vault.read(file);
    } catch (e) {
      console.warn("[Daybook] 习惯文件读取失败，跳过中文化：", file.path, e);
      continue;
    }
    if (!hasLegacy && !content.includes("(Check-in Log)")) continue;
    try {
      const fresh = serializeHabitFile(data.config, data.rows, fm);
      const back = parseHabitFile(file.path, fresh);
      const ok = !!back
        && JSON.stringify(back.config) === JSON.stringify(data.config)
        && JSON.stringify(back.rows) === JSON.stringify(data.rows);
      if (!ok) {
        failed++;
        console.warn("[Daybook] 习惯属性中文化校验不一致，跳过：", file.path);
        continue;
      }
      await app.vault.adapter.write(`${file.path}.bak`, content);
      await app.vault.modify(file, fresh);
      changed++;
    } catch (e) {
      failed++;
      console.warn("[Daybook] 习惯属性中文化写盘失败，跳过：", file.path, e);
    }
  }
  if (changed) new Notice(`✅ 已把 ${changed} 个习惯文件的属性改为中文键（旧内容备份 .bak）`);
  if (failed) new Notice(`⚠️ ${failed} 个习惯文件中文化校验未通过，已保留原样`);
  return true;
}

/* ── 查询辅助（纯函数） ── */

/** 某天某习惯的打卡记录（按时间升序） */
export function dayCheckins(rows: CheckinRow[], habitId: string, date: string): CheckinRow[] {
  return rows
    .filter(r => r.habitId === habitId && r.date === date && !r.skipped)
    .sort((a, b) => timeKey(a.time).localeCompare(timeKey(b.time)));
}

/** 某天打卡次数 */
export function dayCount(rows: CheckinRow[], habitId: string, date: string): number {
  return dayCheckins(rows, habitId, date).length;
}

/** 某天是否存在跳过标记 */
export function daySkipped(rows: CheckinRow[], habitId: string, date: string): boolean {
  return rows.some(r => r.habitId === habitId && r.date === date && r.skipped);
}

/* ── 上下班班次（attendance）与打卡月历 ──
 * 班次按打卡时间顺序两两配对：第 1、3、5…次为上班，第 2、4、6…次为下班。
 * 下班卡允许跨天：凌晨 00:30 的打卡记录在当天的 `### 日期` 下（文件保持真实日历日期），
 * 配对时自动归入前一天开始的未闭合班次，时长按完整日期时间相减。 */

export interface AttendanceShift {
  habitId: string;
  inDate: string;       // 上班日期 YYYY-MM-DD
  inTime: string;       // 上班时间 HH:mm
  outDate?: string;     // 下班日期（跨天时为次日）
  outTime?: string;     // 下班时间 HH:mm
  crossDay: boolean;    // 下班卡落在次日
  minutes?: number;     // 班次时长（下班已打才有）
  open: boolean;        // 尚未打下班卡
  note?: string;        // 上班行备注
  outNote?: string;     // 下班行备注
}

/** 打卡行 → 班次列表（顺序两两配对；行上显式角色（+上班/+下班）优先，跳过行不参与。
 *  强制「上班」时若已有进行中班次，旧班次保持未闭合，本次开始新班次；
 *  强制「下班」时若没有进行中班次，按上班卡处理（班次必须从上班卡开始）。 */
export function attendanceShifts(rows: CheckinRow[], habitId: string): AttendanceShift[] {
  const list = rows
    .filter(r => r.habitId === habitId && !r.skipped)
    .sort((a, b) => `${a.date} ${a.time ?? ""}`.localeCompare(`${b.date} ${b.time ?? ""}`));
  const shifts: AttendanceShift[] = [];
  for (const r of list) {
    const open = shifts.length > 0 ? shifts[shifts.length - 1] : null;
    const role = r.role ?? (open && open.open ? "out" : "in");
    if (role === "out" && open && open.open) {
      open.outDate = r.date;
      open.outTime = r.time ?? "00:00";
      open.outNote = r.note;
      open.crossDay = r.date !== open.inDate;
      open.open = false;
      open.minutes = Math.round((
        moment(`${r.date} ${open.outTime}`, "YYYY-MM-DD HH:mm").valueOf() -
        moment(`${open.inDate} ${open.inTime}`, "YYYY-MM-DD HH:mm").valueOf()
      ) / 60000);
    } else {
      shifts.push({
        habitId,
        inDate: r.date,
        inTime: r.time ?? "00:00",
        crossDay: false,
        open: true,
        note: r.note,
      });
    }
  }
  return shifts;
}

/** 最近一个未闭合的班次（没有则 null） */
export function lastOpenShift(rows: CheckinRow[], habitId: string): AttendanceShift | null {
  const shifts = attendanceShifts(rows, habitId);
  return shifts.length > 0 && shifts[shifts.length - 1].open ? shifts[shifts.length - 1] : null;
}

/** 班次时长 → "11小时30分" / "45分钟" */
export function fmtShiftDuration(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  const h = Math.floor(m / 60);
  const mm = m % 60;
  if (h === 0) return `${mm}分钟`;
  return mm === 0 ? `${h}小时` : `${h}小时${mm}分`;
}

/** 月历单格 */
export interface HabitMonthCell {
  date: string;
  day: number;
  inMonth: boolean;
  skipped: boolean;
  rest: boolean;        // 非执行日
  future: boolean;
  today: boolean;
  times: { time?: string; note?: string; skipped: boolean }[];  // 当日全部打卡（按时间升序）
  count: number;        // 有效打卡次数
  met: boolean;         // 达标
  shifts: AttendanceShift[];      // attendance：以该日为上班日的班次
  crossDayOuts: string[];         // attendance：落在该日的「昨班下班卡」时间（HH:mm）
  openFromBefore?: { inDate: string; inTime: string }; // attendance：更早开始、进行中的班次（today 提示用）
}

/**
 * 月历数据：覆盖 YYYY-MM 的整周网格（周一开头，含前后月补位）。
 * attendance 习惯附带班次信息；普通习惯只有 times/count。
 */
export function monthCalendarCells(
  rows: CheckinRow[],
  habit: HabitConfig,
  month: string,          // YYYY-MM
  todayStr: string
): HabitMonthCell[] {
  const target = Math.max(1, habit.timesPerDay || 1);
  const byDate = new Map<string, CheckinRow[]>();
  for (const r of rows) {
    if (r.habitId !== habit.id) continue;
    if (!byDate.has(r.date)) byDate.set(r.date, []);
    byDate.get(r.date)!.push(r);
  }
  const shifts = habit.attendance ? attendanceShifts(rows, habit.id) : [];

  const first = moment(`${month}-01`, "YYYY-MM-DD");
  const lead = (first.isoWeekday() + 6) % 7;   // 周一=0 … 周日=6
  const gridStart = first.clone().subtract(lead, "days");
  const total = Math.ceil((lead + first.daysInMonth()) / 7) * 7;

  const cells: HabitMonthCell[] = [];
  for (let i = 0; i < total; i++) {
    const d = gridStart.clone().add(i, "days");
    const date = d.format("YYYY-MM-DD");
    const dayRows = (byDate.get(date) ?? [])
      .slice()
      .sort((a, b) => (a.time ?? "").localeCompare(b.time ?? ""));
    const skipped = dayRows.some(r => r.skipped);
    const count = dayRows.filter(r => !r.skipped).length;
    const rest = !isExecuteDay(habit, date);
    const dayShifts = shifts.filter(s => s.inDate === date);
    const crossDayOuts = shifts
      .filter(s => s.crossDay && s.outDate === date && s.outTime)
      .map(s => s.outTime!);
    const openBefore = shifts.find(s => s.open && s.inDate < date);
    cells.push({
      date,
      day: d.date(),
      inMonth: date.startsWith(month),
      skipped,
      rest,
      future: date > todayStr,
      today: date === todayStr,
      times: dayRows.map(r => ({ time: r.time, note: r.note, skipped: r.skipped })),
      count,
      met: !rest && count >= target,
      shifts: dayShifts,
      crossDayOuts,
      openFromBefore: openBefore ? { inDate: openBefore.inDate, inTime: openBefore.inTime } : undefined,
    });
  }
  return cells;
}

/** 查询某天状态：checked / skipped / rest / none（有任意一次打卡即 checked） */
export function checkinState(
  rows: CheckinRow[],
  habitId: string,
  date: string,
  executeDays?: number[]
): "checked" | "skipped" | "rest" | "none" {
  if (dayCount(rows, habitId, date) > 0) return "checked";
  if (daySkipped(rows, habitId, date)) return "skipped";
  if (executeDays && executeDays.length > 0 && !isExecuteDay({ executeDays }, date)) return "rest";
  return "none";
}

/** 热力图单元格 */
export interface HeatCell {
  date: string;
  count: number;
  skipped: boolean;
  rest: boolean;    // 非执行日
  target: number;
}

/** 聚合 [startDate, endDate] 闭区间内每天的打卡数据，用于热力图 */
export function heatRangeData(
  rows: CheckinRow[],
  habitId: string,
  startDate: string,
  endDate: string,
  opts?: { executeDays?: number[]; timesPerDay?: number }
): HeatCell[] {
  const target = Math.max(1, opts?.timesPerDay ?? 1);
  const counts = new Map<string, number>();
  const skippedSet = new Set<string>();
  for (const r of rows) {
    if (r.habitId !== habitId || r.date < startDate || r.date > endDate) continue;
    if (r.skipped) { skippedSet.add(r.date); continue; }
    counts.set(r.date, (counts.get(r.date) ?? 0) + 1);
  }
  const out: HeatCell[] = [];
  const end = moment(endDate, "YYYY-MM-DD");
  for (let d = moment(startDate, "YYYY-MM-DD"); d.valueOf() <= end.valueOf(); d.add(1, "day")) {
    const ds = d.format("YYYY-MM-DD");
    out.push({
      date: ds,
      count: counts.get(ds) ?? 0,
      skipped: skippedSet.has(ds),
      rest: !isExecuteDay({ executeDays: opts?.executeDays }, ds),
      target,
    });
  }
  return out;
}

/** 最近 weeks 周的热力图窗口：列对齐周一，末列为 endDate 所在周（周末几天为未来格） */
export function weeksHeatData(
  rows: CheckinRow[],
  habitId: string,
  weeks: number,
  endDate: string,
  opts?: { executeDays?: number[]; timesPerDay?: number }
): HeatCell[] {
  const end = moment(endDate, "YYYY-MM-DD");
  const lastColStart = end.clone().subtract((end.isoWeekday() + 6) % 7, "days");
  const start = lastColStart.clone().subtract(Math.max(1, weeks) - 1, "weeks");
  return heatRangeData(rows, habitId, start.format("YYYY-MM-DD"), lastColStart.clone().add(6, "days").format("YYYY-MM-DD"), opts);
}

/* ── 趋势图聚合（纯函数） ── */

export type TrendDimension = "week" | "month" | "year";

export interface TrendBucket {
  label: string;      // 轴标签（日：14…20；月：1…31；年：1~12）
  fullLabel: string;  // tooltip 用（YYYY-MM-DD 或 2026-09）
  count: number;      // 打卡次数
  target: number;     // 目标次数（休息日/年维度可为 0）
  rate: number;       // 完成度 0~1
  met: boolean;
  rest?: boolean;     // 非执行日
}

export interface TrendResult {
  rangeLabel: string; // 如 "2026-11-30 - 2026-12-06" / "2026-11" / "2026"
  buckets: TrendBucket[];
}

const WEEKDAY_CN = ["一", "二", "三", "四", "五", "六", "日"];

/** 按维度切桶生成趋势图数据；anchorStr 为区间内任一日期（周/月）或年内任一日（年） */
export function trendBuckets(
  rows: CheckinRow[],
  habit: HabitConfig,
  dimension: TrendDimension,
  anchorStr: string
): TrendResult {
  const target = Math.max(1, habit.timesPerDay || 1);
  const counts = new Map<string, number>();
  for (const r of rows) {
    if (r.skipped) continue;
    counts.set(r.date, (counts.get(r.date) ?? 0) + 1);
  }
  const dayBucket = (ds: string, label: string, fullLabel: string): TrendBucket => {
    const count = counts.get(ds) ?? 0;
    const rest = !isExecuteDay(habit, ds);
    return {
      label,
      fullLabel,
      count,
      target: rest ? 0 : target,
      rate: rest ? 0 : Math.min(count / target, 1),
      met: !rest && count >= target,
      rest,
    };
  };

  if (dimension === "week") {
    const start = moment(anchorStr, "YYYY-MM-DD").startOf("isoWeek");
    const buckets: TrendBucket[] = [];
    for (let i = 0; i < 7; i++) {
      const d = start.clone().add(i, "days");
      buckets.push(dayBucket(d.format("YYYY-MM-DD"), WEEKDAY_CN[i], d.format("YYYY-MM-DD")));
    }
    const end = start.clone().add(6, "days");
    return {
      rangeLabel: `${start.format("YYYY-MM-DD")} - ${end.format("YYYY-MM-DD")}`,
      buckets,
    };
  }

  if (dimension === "month") {
    const m = moment(anchorStr, "YYYY-MM-DD").startOf("month");
    const days = m.daysInMonth();
    const buckets: TrendBucket[] = [];
    for (let d = 1; d <= days; d++) {
      const day = m.clone().date(d);
      buckets.push(dayBucket(day.format("YYYY-MM-DD"), String(d), day.format("YYYY-MM-DD")));
    }
    return { rangeLabel: m.format("YYYY-MM"), buckets };
  }

  // year：12 个月桶，rate = 达标天数 / 应打卡天数
  const y = moment(anchorStr, "YYYY-MM-DD").startOf("year");
  const buckets: TrendBucket[] = [];
  for (let month = 0; month < 12; month++) {
    const m = y.clone().month(month);
    const ym = m.format("YYYY-MM");
    const daysIn = m.daysInMonth();
    let count = 0, metDays = 0, expected = 0;
    for (let d = 1; d <= daysIn; d++) {
      const ds = `${ym}-${String(d).padStart(2, "0")}`;
      const c = counts.get(ds) ?? 0;
      count += c;
      if (isExecuteDay(habit, ds)) {
        expected++;
        if (c >= target) metDays++;
      }
    }
    buckets.push({
      label: String(month + 1),
      fullLabel: ym,
      count,
      target: expected,
      rate: expected > 0 ? Math.min(metDays / expected, 1) : 0,
      met: expected > 0 && metDays >= expected,
    });
  }
  return { rangeLabel: y.format("YYYY"), buckets };
}

/** 周维度锚点日期平移（dimension 步长翻页） */
export function shiftAnchor(anchorStr: string, dimension: TrendDimension, delta: number): string {
  const unit = dimension === "week" ? "weeks" : dimension === "month" ? "months" : "years";
  return moment(anchorStr, "YYYY-MM-DD").add(delta, unit as "weeks" | "months" | "years").format("YYYY-MM-DD");
}

/* ── 统计计算 ── */

function dateStr(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** 计算单个习惯的统计（连续/最佳/累计），达标 = 当日次数 >= timesPerDay；非执行日豁免 */
export function computeHabitStats(
  rows: CheckinRow[],
  habit: HabitConfig,
  todayStr: string
): HabitStats {
  const target = Math.max(1, habit.timesPerDay || 1);
  const counts = new Map<string, number>();
  let totalCheckins = 0;
  for (const r of rows) {
    if (r.habitId !== habit.id || r.skipped) continue;
    totalCheckins++;
    counts.set(r.date, (counts.get(r.date) ?? 0) + 1);
  }
  const doneSet = new Set([...counts.entries()].filter(([, c]) => c >= target).map(([d]) => d));
  const skippedSet = new Set(rows.filter(r => r.habitId === habit.id && r.skipped).map(r => r.date));
  // 豁免日 = 手动跳过 ∪ 非执行日
  const exempt = (ds: string): boolean =>
    skippedSet.has(ds) || !isExecuteDay(habit, ds);

  let currentStreak = 0;
  {
    const cursor = new Date(todayStr + "T00:00:00");
    if (!doneSet.has(dateStr(cursor)) && !exempt(dateStr(cursor))) {
      cursor.setDate(cursor.getDate() - 1);
    }
    while (true) {
      const ds = dateStr(cursor);
      if (doneSet.has(ds)) {
        currentStreak++;
        cursor.setDate(cursor.getDate() - 1);
      } else if (exempt(ds)) {
        cursor.setDate(cursor.getDate() - 1);
      } else {
        break;
      }
    }
  }

  const sorted = [...doneSet].sort();
  let bestStreak = 0;
  let run = 0;
  let prev: string | null = null;
  for (const ds of sorted) {
    if (prev) {
      const p = new Date(prev + "T00:00:00");
      const cur = new Date(ds + "T00:00:00");
      const gapDays = Math.round((cur.getTime() - p.getTime()) / 86400000);
      const gapAllExempt = gapDays > 1 && [...Array(gapDays - 1)].every((_, i) => {
        const gapDate = new Date(p);
        gapDate.setDate(p.getDate() + i + 1);
        return exempt(dateStr(gapDate));
      });
      if (gapDays === 1 || gapAllExempt) run = run + 1;
      else run = 1;
    } else {
      run = 1;
    }
    if (run > bestStreak) bestStreak = run;
    prev = ds;
  }
  if (currentStreak > bestStreak) bestStreak = currentStreak;

  return {
    todayCount: counts.get(todayStr) ?? 0,
    currentStreak,
    bestStreak,
    totalCheckins,
  };
}
