/**
 * aiActions.ts — AI 把一句话变成「待写入动作」，人确认后才落盘
 *
 * 流程：系统提示词（各类型源文件的真实格式 + 现有数据清单）
 *   → 模型返回 { reply, ops }
 *   → prepareOps 逐条校验并生成预览（目标文件 + 将写入的内容）
 *   → 用户点「确认写入」→ executeOps 事务化执行：取基线快照 → 各 op 暂存新内容（同一文件
 *     多条 op 在内存里合并）→ 落盘前检测外部改动 → 每个文件恰好写一次 → 失败整体回滚，
 *     前后全文快照进撤销历史（可一键撤销）
 *
 * 只开放这几类动作：闪念、待办、习惯打卡、记一笔、追剧新增/加一集/更新。
 * 不开放任意文件改写——所有写入都走插件自己的存储 API，格式与手动录入完全一致。
 */
import { App, moment, normalizePath, TFile } from "obsidian";
import type { DaybookSettings, SectionConfig, SectionType } from "./settings";
import { DEFAULT_LEDGER_FOLDER, getVisibleSections } from "./settings";
import { appendToSectionContent, resolveSectionPath } from "./fileManager";
import { readJournalEntriesForDates, type JournalEntry } from "./fileReader";
import {
  isValidHHmm, loadHabits, parseHabitFile, serializeHabitFile,
  type HabitData, type CheckinRow,
} from "./habitManager";
import {
  LedgerStore, defaultLedgerConfig, defaultLedgerBudget, normalizeBudget, makeRecordId,
  baseAmount, actualAmount, fmtMoney, writeAtomicFile, round2,
  accountBalances, categoryStats, reimbTotal, summarize,
  type LedgerCategory, type LedgerConfig, type LedgerRecord, type LedgerKind,
  type LedgerAccount, type LedgerBudget, type CategoryBudget,
} from "./ledgerStore";
import { parseYearJournal, serializeYearJournal, makeNameResolver } from "./ledgerJournal";
import {
  DramaStore, STATUS_INFO, STATUS_ORDER, newDramaShow,
  type DramaShow, type DramaStatus,
} from "./dramaStore";
import type { AiWriteFile } from "./aiStore";

/* ══ 模型返回的动作 ══ */

/** 只读查询：结果会回传给模型，再由它组织成中文回答 */
export type AiQueryOp =
  | { op: "query-diary"; from?: string; to?: string; days?: number; keyword?: string }
  | {
    op: "query-ledger"; from?: string; to?: string; days?: number;
    kind?: LedgerKind; category?: string; account?: string;
    keyword?: string; tag?: string; limit?: number;
  }
  | { op: "query-habits"; from?: string; to?: string; days?: number; habit?: string }
  | { op: "query-accounts"; account?: string; includeArchived?: boolean }
  | { op: "query-budget"; month?: string }
  | { op: "query-assets" }
  | { op: "query-report"; months?: number; kind?: "expense" | "income" };

export type AiOp =
  | AiQueryOp
  | { op: "memo"; text: string; section?: string }
  | { op: "plan"; text: string; priority?: string; due?: string; section?: string }
  | { op: "checkin"; habit: string; date?: string; time?: string }
  | {
    op: "ledger";
    kind: LedgerKind;
    amount: number;
    category?: string;
    sub?: string;
    account: string;
    toAccount?: string;
    note?: string;
    date?: string;
    tags?: string[];
    currency?: string;
    rate?: number;
    refund?: number;
    discount?: number;
  }
  | { op: "budget-set"; amount: number; month?: string; category?: string; once?: boolean }
  | { op: "budget-remove"; month?: string; category?: string }
  | { op: "account-add"; name: string; currency?: string; opening?: number; icon?: string }
  | { op: "account-update"; name: string; newName?: string; currency?: string; opening?: number; icon?: string }
  | { op: "account-archive"; name: string; archived: boolean }
  | {
    op: "record-update";
    id: string;
    kind?: LedgerKind;
    amount?: number;
    category?: string;
    sub?: string;
    account?: string;
    toAccount?: string;
    date?: string;
    note?: string;
    tags?: string[];
    currency?: string;
    rate?: number;
    refund?: number;
    discount?: number;
  }
  | { op: "record-delete"; id: string }
  | {
    op: "drama-add";
    title: string;
    category?: string;
    totalEpisodes?: number;
    status?: DramaStatus;
    tags?: string[];
    originalName?: string;
  }
  | { op: "drama-bump"; title: string; count?: number }
  | {
    op: "drama-update";
    title: string;
    episodes?: number;
    totalEpisodes?: number;
    status?: DramaStatus;
    finishedAt?: string;
  };

export interface ParsedAiReply {
  reply: string;
  ops: AiOp[];
}

/* ══ 页面打开 / 每次发送时读取的上下文 ══ */

export interface AiDataContext {
  today: string;
  weekday: string;
  habits: HabitData[];
  ledgerConfig: LedgerConfig;
  ledgerBudget: LedgerBudget;
  dramas: DramaShow[];
  /** 可见章节清单：注入提示词，供 memo / plan 的 section 字段选择 */
  sections: { id: string; type: SectionType; label: string; emoji: string; path?: string }[];
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;

function asDateOpt(v: unknown): string | undefined {
  const s = asText(v);
  return DATE_RE.test(s) ? s : undefined;
}

/** days 只接受 1~366；用于「最近 N 天」这类问法 */
function asDays(v: unknown): number | undefined {
  const n = Math.round(asNum(v));
  return n > 0 ? Math.min(n, 366) : undefined;
}

/** 记账目录（与 LedgerStore 同口径） */
function ledgerDir(settings: DaybookSettings): string {
  const folder = (settings.ledgerFolder ?? "").trim().replace(/\/+$/, "");
  return normalizePath(folder || DEFAULT_LEDGER_FOLDER);
}

function ledgerConfigPath(settings: DaybookSettings): string {
  return normalizePath(`${ledgerDir(settings)}/config.json`);
}

function ledgerBudgetPath(settings: DaybookSettings): string {
  return normalizePath(`${ledgerDir(settings)}/budget.json`);
}

/** JSON 文本 → 记账配置（缺省字段用默认值兜底，与读盘逻辑一致） */
function configFromRaw(raw: unknown): LedgerConfig {
  const base = defaultLedgerConfig();
  if (!raw || typeof raw !== "object") return base;
  const data = raw as Partial<LedgerConfig>;
  return {
    ...base,
    ...data,
    ledgers: Array.isArray(data.ledgers) && data.ledgers.length ? data.ledgers : base.ledgers,
    accounts: Array.isArray(data.accounts) ? data.accounts : [],
    categories: Array.isArray(data.categories) ? data.categories : [],
    currencies: Array.isArray(data.currencies) && data.currencies.length ? data.currencies : base.currencies,
  };
}

function configFromText(text: string | null): LedgerConfig {
  if (text === null) return defaultLedgerConfig();
  try {
    return configFromRaw(JSON.parse(text));
  } catch (e) {
    console.error("Daybook AI: 记账配置解析失败", e);
    return defaultLedgerConfig();
  }
}

function budgetFromText(text: string | null): LedgerBudget {
  if (text === null) return defaultLedgerBudget();
  try {
    return normalizeBudget(JSON.parse(text));
  } catch (e) {
    console.error("Daybook AI: 预算解析失败", e);
    return defaultLedgerBudget();
  }
}

async function readLedgerConfig(app: App, settings: DaybookSettings): Promise<LedgerConfig> {
  try {
    const path = ledgerConfigPath(settings);
    const adapter = app.vault.adapter;
    if (await adapter.exists(path)) return configFromText(await adapter.read(path));
  } catch (e) {
    console.error("Daybook AI: 读取记账配置失败", e);
  }
  return defaultLedgerConfig();
}

async function readLedgerBudget(app: App, settings: DaybookSettings): Promise<LedgerBudget> {
  try {
    const path = ledgerBudgetPath(settings);
    const adapter = app.vault.adapter;
    if (await adapter.exists(path)) return budgetFromText(await adapter.read(path));
  } catch (e) {
    console.error("Daybook AI: 读取预算失败", e);
  }
  return defaultLedgerBudget();
}

/** 某月生效的预算（总预算沿用起始月；分类预算区分「仅当月 / 每月沿用」） */
function budgetForMonth(
  budget: LedgerBudget,
  ym: string,
  categories: LedgerCategory[],
): { total: number; categories: CategoryBudget[] } {
  const total = budget.total && ym >= budget.total.from ? budget.total.amount : 0;
  const cats = budget.categories.filter(b => {
    if (!categories.some(c => c.id === b.categoryId)) return false;
    return b.once ? b.month === ym : ym >= b.month;
  });
  return { total, categories: cats };
}

export async function loadAiDataContext(app: App, settings: DaybookSettings): Promise<AiDataContext> {
  const habits = await loadHabits(app, settings);
  const drama = new DramaStore(app, settings);
  await drama.load();
  return {
    today: moment().format("YYYY-MM-DD"),
    weekday: "周" + "日一二三四五六".charAt(moment().day()),
    habits,
    ledgerConfig: await readLedgerConfig(app, settings),
    ledgerBudget: await readLedgerBudget(app, settings),
    dramas: drama.shows,
    sections: getVisibleSections(settings).map(s => ({
      id: s.id, type: s.type, label: s.label, emoji: s.emoji,
      path: s.filePath?.trim() || undefined,
    })),
  };
}

/* ══ 系统提示词 ══ */

function describeHabits(ctx: AiDataContext): string {
  if (!ctx.habits.length) return "（还没有习惯）";
  return ctx.habits
    .map(h => {
      const c = h.config;
      const days = c.executeDays?.length ? `每周${c.executeDays.map(d => "一二三四五六日".charAt(d - 1)).join("/")}` : "每天";
      return `- ${c.name}（${days}，目标 ${c.timesPerDay} 次/天）`;
    })
    .join("\n");
}

function describeLedger(ctx: AiDataContext): string {
  const cfg = ctx.ledgerConfig;
  const cats = cfg.categories
    .map(c => {
      const subs = c.subs?.length ? `（${c.subs.map(s => s.name).join("、")}）` : "";
      return `${c.name}${subs}[${c.kind === "income" ? "收入" : "支出"}]`;
    })
    .join("；");
  const accounts = cfg.accounts.map(a => {
    const bits = [`${a.currency || cfg.baseCurrency}`, `期初 ${fmtMoney(a.opening || 0)}`];
    if (a.archived) bits.push("已归档");
    return `- ${a.name}（${bits.join("，")}）`;
  }).join("\n");
  const currencies = cfg.currencies
    .map(c => `${c.code}${c.code === cfg.baseCurrency ? "（基准）" : ` 1:${c.rate}`}`)
    .join("、");
  const ledgers = cfg.ledgers.map(l => l.name).join("、") || "（空）";
  const ym = ctx.today.slice(0, 7);
  const bm = budgetForMonth(ctx.ledgerBudget, ym, cfg.categories);
  const budgetBits = [
    bm.total > 0 ? `总预算 ${fmtMoney(bm.total)} ${cfg.baseCurrency}（from ${ctx.ledgerBudget.total?.from ?? ym}）` : "总预算未设置",
  ];
  if (bm.categories.length) {
    budgetBits.push(`分类预算：${bm.categories.map(b => {
      const cat = cfg.categories.find(c => c.id === b.categoryId)?.name ?? "已删除分类";
      return `${cat} ${fmtMoney(b.amount)}${b.once ? `（${b.month} 仅当月）` : `（${b.month} 起每月沿用）`}`;
    }).join("、")}`);
  }
  return [
    `基准币种：${cfg.baseCurrency}；币种：${currencies}`,
    `账本：${ledgers}`,
    `账户：\n${accounts || "（空）"}`,
    `类别：${cats || "（空）"}`,
    `本月（${ym}）预算：${budgetBits.join("；")}`,
  ].join("\n");
}

function describeDramas(ctx: AiDataContext): string {
  if (!ctx.dramas.length) return "（空）";
  return ctx.dramas
    .slice(0, 40)
    .map(s => `- ${s.title}（${STATUS_INFO[s.status]?.label ?? "追更中"} ${s.episodes}/${s.totalEpisodes || "?"}）`)
    .join("\n");
}

/** 闪念/待办章节清单：同名类型可能有多个章节（不同 label / 自定义路径） */
function describeSections(ctx: AiDataContext): string {
  const secs = ctx.sections.filter(s => s.type === "memos" || s.type === "plans");
  if (!secs.length) return "（闪念/待办章节都已关闭，不能写闪念和待办）";
  return secs
    .map(s => {
      const typeLabel = s.type === "memos" ? "闪念" : "待办";
      return `- ${s.label}（${typeLabel}）${s.path ? `→ ${s.path}` : ""}`;
    })
    .join("\n");
}

export function buildSystemPrompt(ctx: AiDataContext): string {
  return `你是 Daybook 的写作助手。Daybook 是一个 Obsidian 插件，用户用一句话描述想记录、查询或修改的内容，你把它整理成动作。
今天是 ${ctx.today}（${ctx.weekday}）。

【输出格式】必须是一个严格的 JSON 对象，不要输出 JSON 之外的任何文字，不要用代码块围栏：
{"reply":"给用户看的中文说明（简短）","ops":[]}

【写入动作】用户确认后才执行：
1. 闪念：{"op":"memo","text":"内容","section":"章节名可选"} —— 追加到今天的闪念。text 支持 **加粗**、[[双链]]、#标签。section 从【章节清单】里选；只有一个闪念章节时省略。
2. 待办：{"op":"plan","text":"任务标题","priority":2,"due":"YYYY-MM-DD","section":"章节名可选"} —— 追加到今天的待办。priority：1=紧急 2=普通 3=重要 4=低，缺省 2；due 可省略；text 里不要再重复日期。section 同闪念。
3. 习惯打卡：{"op":"checkin","habit":"习惯名","date":"YYYY-MM-DD","time":"HH:mm"} —— 给已有习惯补打卡。date 缺省今天，time 缺省当前时间。
4. 记一笔 / 转账：{"op":"ledger","kind":"expense|income|transfer","amount":32.5,"category":"餐饮","sub":"午餐","account":"微信","toAccount":"银行卡","currency":"CNY","rate":7.1,"refund":0,"discount":0,"note":"备注","date":"YYYY-MM-DD","tags":["工作"]}
   - expense / income 必须给 category；transfer 必须给 account（转出）与 toAccount（转入），可省略 category。
   - category / sub / account / toAccount 必须从下面清单里选；sub 尽量选类别括号里最贴切的一个。
   - 金额缺省按基准币；转账默认按转出账户币种，可用 currency / rate 指定。
   - 退款 / 优惠只用于支出：支出实付 = amount − refund − discount，二者不能达到或超过 amount。
5. 设置预算：{"op":"budget-set","amount":3000,"month":"YYYY-MM","category":"餐饮","once":true}
   - 不给 category = 设置/修改总预算（amount 为 0 表示清除；改金额不改变起始月）。
   - 给 category = 设置该支出分类预算；已有就改金额，没有就新建；once=true 仅当月，缺省每月沿用。
6. 删除预算：{"op":"budget-remove","month":"YYYY-MM","category":"餐饮"} —— 不给 category 就清除总预算。
7. 新增账户：{"op":"account-add","name":"招商银行卡","currency":"CNY","opening":1000}
8. 修改账户：{"op":"account-update","name":"招商银行卡","newName":"招行","currency":"CNY","opening":1200}
   - 只有没有任何流水的账户才能改名 / 改币种；期初可随时改（余额随之平移）。
9. 归档 / 恢复账户：{"op":"account-archive","name":"招行","archived":true} —— 归档后不计入净资产、不出现在记账选择里，流水保留。
10. 修改记录：{"op":"record-update","id":"记录编号","amount":38,"category":"餐饮","sub":"晚餐","account":"微信","kind":"expense","date":"YYYY-MM-DD","refund":0,"discount":0,"note":"","tags":[]} —— 只传要改的字段。
11. 删除记录：{"op":"record-delete","id":"记录编号"}
    - id 必须先通过查询拿到，禁止编造；改 / 删前先查目标记录。
12. 新增追剧：{"op":"drama-add","title":"剧名","category":"电视剧","totalEpisodes":24,"status":"following","tags":[]} —— status：following=追更中 done=已完结 paused=暂停 dropped=弃剧。
13. 加一集：{"op":"drama-bump","title":"剧名","count":1}
14. 更新追剧：{"op":"drama-update","title":"剧名","episodes":5,"totalEpisodes":24,"status":"done"}

【查询动作】只读、立即执行，不需要用户确认；结果会发回给你，你可以继续查，再给出最终回答：
15. 查闪念/待办：{"op":"query-diary","days":7,"keyword":"可选"} —— days 或 from/to（YYYY-MM-DD）二选一，缺省今天；最多回溯 366 天。
16. 查记账：{"op":"query-ledger","days":30,"kind":"expense|income|transfer","category":"餐饮","account":"微信","tag":"标签","keyword":"可选","limit":20} —— 返回合计、类别小计与明细；明细末尾带记录编号，改 / 删记录时用它。
17. 查账户：{"op":"query-accounts","account":"微信","includeArchived":false} —— 各账户余额（原币 + 折合基准）、币种、期初、是否归档，以及净资产合计。
18. 查预算：{"op":"query-budget","month":"YYYY-MM"} —— 总预算、已支出、剩余、剩余日均、分类预算用量；缺省本月。
19. 查资产：{"op":"query-assets"} —— 账户余额合计、按币种分布、待报销、本月收支。
20. 查报表：{"op":"query-report","months":6,"kind":"expense"} —— 近 N 个月收支趋势、本月分类占比与环比。
21. 查习惯：{"op":"query-habits","days":7,"habit":"阅读"} —— 返回打卡次数、打卡天数与今日进度。

【章节清单】memo / plan 可用 "section":"章节名" 指定写入哪个章节（填下面括号前的名字）；同一类型有多个章节时按内容选最合适的，只有一个时不用传：
${describeSections(ctx)}

【规则】
- 不能编造数据。涉及余额、预算执行、资产、报表、历史记录、习惯、追剧进度等真实数据时，先返回查询动作；查询结果回来后再回答。
- 一次可以返回多个查询；能合并成一个查询就别拆。查询最多进行几轮，尽量在一两轮内拿到所需数据。
- 修改 / 删除记录前必须先查（拿到 id），禁止猜 id；找不到就告诉用户，不要硬改。
- 不要编造习惯名、记账类别、账户、币种、账本、剧名、章节名；清单里没有就在 reply 里说明，不要猜。
- 用户既要查询又要写入时，可以在同一次 ops 里同时给查询和写入动作；写入仍需用户确认。
- 信息不足或无法理解时 ops 为空，并在 reply 里问清楚。
- amount 只写数字；日期用 YYYY-MM-DD；月份用 YYYY-MM；时间用 HH:mm。
- reply 用中文，不要提到 JSON、ops、动作、查询这些实现细节。

【现有习惯】
${describeHabits(ctx)}

【记账配置】
${describeLedger(ctx)}

【追剧清单】
${describeDramas(ctx)}`;
}

/* ══ 解析模型回复 ══ */

function asText(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** 去掉模型偶尔带上的列表符号 / 复选框，写入时由插件自己加 */
function asEntryText(v: unknown): string {
  return asText(v).replace(/^-\s*(\[[ xX]\]\s*)?/, "").trim();
}

function asNum(v: unknown): number {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? ""));
  return isFinite(n) ? n : 0;
}

function asStatus(v: unknown): DramaStatus | undefined {
  const s = asText(v).toLowerCase();
  if (STATUS_ORDER.indexOf(s as DramaStatus) >= 0) return s as DramaStatus;
  const map: Record<string, DramaStatus> = {
    "追更中": "following", "连载中": "following",
    "已完结": "done", "完结": "done", "看完": "done",
    "暂停": "paused",
    "弃剧": "dropped", "弃坑": "dropped",
  };
  return map[s];
}

function asKind(v: unknown): LedgerKind | null {
  const s = asText(v).toLowerCase();
  if (s === "expense" || s === "支出" || s === "消费" || s === "花销") return "expense";
  if (s === "income" || s === "收入" || s === "进账") return "income";
  if (s === "transfer" || s === "转账" || s === "转帐" || s === "转") return "transfer";
  return null;
}

function asMonthOpt(v: unknown): string | undefined {
  const s = asText(v);
  return MONTH_RE.test(s) ? s : undefined;
}

function asRate(v: unknown): number | undefined {
  const n = asNum(v);
  return n > 0 ? Math.round(n * 10000) / 10000 : undefined;
}

function parseOp(raw: unknown): AiOp | null {
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== "object") return null;
  const op = asText(o.op);
  if (op === "query-diary") {
    return {
      op, from: asDateOpt(o.from), to: asDateOpt(o.to), days: asDays(o.days),
      keyword: asText(o.keyword) || undefined,
    };
  }
  if (op === "query-ledger") {
    const kindRaw = o.kind;
    const kind = kindRaw === undefined || kindRaw === null || asText(kindRaw) === ""
      ? undefined
      : asKind(kindRaw);
    if (kind === null) return null;
    return {
      op, from: asDateOpt(o.from), to: asDateOpt(o.to), days: asDays(o.days),
      kind,
      category: asText(o.category) || undefined,
      account: asText(o.account) || undefined,
      keyword: asText(o.keyword) || undefined,
      tag: asText(o.tag) || undefined,
      limit: Math.min(Math.max(Math.round(asNum(o.limit)) || 20, 1), 50),
    };
  }
  if (op === "query-habits") {
    return {
      op, from: asDateOpt(o.from), to: asDateOpt(o.to), days: asDays(o.days),
      habit: asText(o.habit) || undefined,
    };
  }
  if (op === "query-accounts") {
    return {
      op,
      account: asText(o.account) || undefined,
      includeArchived: o.includeArchived === true || asText(o.includeArchived) === "true",
    };
  }
  if (op === "query-budget") {
    return { op, month: asMonthOpt(o.month) };
  }
  if (op === "query-assets") {
    return { op };
  }
  if (op === "query-report") {
    const months = Math.round(asNum(o.months));
    const kind = o.kind === undefined || o.kind === null ? undefined : asKind(o.kind);
    if (kind === null || kind === "transfer") return null;
    return { op, months: months > 0 ? Math.min(months, 24) : undefined, kind };
  }
  if (op === "memo") {
    const text = asEntryText(o.text);
    return text ? { op: "memo", text, section: asText(o.section) || undefined } : null;
  }
  if (op === "plan") {
    const text = asEntryText(o.text);
    if (!text) return null;
    const p = asText(o.priority);
    const due = asText(o.due);
    return {
      op: "plan", text,
      priority: /^[1-4]$/.test(p) ? p : undefined,
      due: DATE_RE.test(due) ? due : undefined,
      section: asText(o.section) || undefined,
    };
  }
  if (op === "checkin") {
    const habit = asText(o.habit);
    if (!habit) return null;
    const date = asText(o.date);
    const time = asText(o.time);
    return {
      op: "checkin", habit,
      date: DATE_RE.test(date) ? date : undefined,
      time: isValidHHmm(time) ? time : undefined,
    };
  }
  if (op === "ledger") {
    const kind = asKind(o.kind);
    if (!kind) return null;
    const amount = asNum(o.amount);
    const account = asText(o.account);
    const category = asText(o.category);
    const toAccount = asText(o.toAccount);
    if (!(amount > 0) || !account) return null;
    if (kind === "transfer" ? !toAccount : !category) return null;
    const date = asText(o.date);
    return {
      op, kind, amount,
      category: category || undefined,
      account,
      toAccount: toAccount || undefined,
      sub: asText(o.sub) || undefined,
      note: asText(o.note) || undefined,
      date: DATE_RE.test(date) ? date : undefined,
      tags: Array.isArray(o.tags) ? o.tags.map(t => asText(t)).filter(Boolean) : undefined,
      currency: asText(o.currency).toUpperCase() || undefined,
      rate: asRate(o.rate),
      refund: asRate(o.refund),
      discount: asRate(o.discount),
    };
  }
  if (op === "budget-set") {
    const amount = asNum(o.amount);
    if (!(amount >= 0)) return null;
    return {
      op, amount,
      month: asMonthOpt(o.month),
      category: asText(o.category) || undefined,
      once: o.once === true || asText(o.once) === "true",
    };
  }
  if (op === "budget-remove") {
    return { op, month: asMonthOpt(o.month), category: asText(o.category) || undefined };
  }
  if (op === "account-add") {
    const name = asText(o.name);
    if (!name) return null;
    const opening = asNum(o.opening);
    return {
      op, name,
      currency: asText(o.currency).toUpperCase() || undefined,
      opening: isFinite(opening) ? opening : undefined,
      icon: asText(o.icon) || undefined,
    };
  }
  if (op === "account-update") {
    const name = asText(o.name);
    if (!name) return null;
    const opening = asNum(o.opening);
    return {
      op, name,
      newName: asText(o.newName) || undefined,
      currency: asText(o.currency).toUpperCase() || undefined,
      opening: asText(o.opening) !== "" && isFinite(opening) ? opening : undefined,
      /* 传空字符串表示清掉图标 */
      icon: typeof o.icon === "string" ? o.icon.trim() : undefined,
    };
  }
  if (op === "account-archive") {
    const name = asText(o.name);
    if (!name) return null;
    return { op, name, archived: o.archived !== false && asText(o.archived) !== "false" };
  }
  if (op === "record-update") {
    const id = asText(o.id);
    if (!id) return null;
    const amount = asNum(o.amount);
    const date = asText(o.date);
    const kind = o.kind === undefined || o.kind === null || asText(o.kind) === "" ? undefined : asKind(o.kind);
    if (kind === null) return null;
    return {
      op, id,
      kind,
      amount: asText(o.amount) !== "" && amount > 0 ? amount : undefined,
      category: asText(o.category) || undefined,
      sub: asText(o.sub) || undefined,
      account: asText(o.account) || undefined,
      toAccount: asText(o.toAccount) || undefined,
      date: DATE_RE.test(date) ? date : undefined,
      note: typeof o.note === "string" ? o.note : undefined,
      tags: Array.isArray(o.tags) ? o.tags.map(t => asText(t)).filter(Boolean) : undefined,
      currency: asText(o.currency).toUpperCase() || undefined,
      rate: asRate(o.rate),
      refund: asRate(o.refund),
      discount: asRate(o.discount),
    };
  }
  if (op === "record-delete") {
    const id = asText(o.id);
    return id ? { op, id } : null;
  }
  if (op === "drama-add") {
    const title = asText(o.title);
    if (!title) return null;
    return {
      op: "drama-add", title,
      category: asText(o.category) || undefined,
      totalEpisodes: Math.max(0, Math.round(asNum(o.totalEpisodes))),
      status: asStatus(o.status),
      tags: Array.isArray(o.tags) ? o.tags.map(t => asText(t)).filter(Boolean) : undefined,
      originalName: asText(o.originalName) || undefined,
    };
  }
  if (op === "drama-bump") {
    const title = asText(o.title);
    if (!title) return null;
    const count = Math.round(asNum(o.count));
    return { op: "drama-bump", title, count: count > 0 ? Math.min(count, 100) : 1 };
  }
  if (op === "drama-update") {
    const title = asText(o.title);
    if (!title) return null;
    const episodes = asNum(o.episodes);
    const total = asNum(o.totalEpisodes);
    const finishedAt = asText(o.finishedAt);
    return {
      op: "drama-update", title,
      episodes: episodes >= 0 ? Math.round(episodes) : undefined,
      totalEpisodes: total >= 0 ? Math.round(total) : undefined,
      status: asStatus(o.status),
      finishedAt: DATE_RE.test(finishedAt) ? finishedAt : undefined,
    };
  }
  return null;
}

export function parseAiResponse(raw: string): ParsedAiReply {
  const text = (raw ?? "").trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const obj = JSON.parse(text.slice(start, end + 1));
      const reply = asText(obj?.reply) || asText(obj?.message);
      const ops = Array.isArray(obj?.ops)
        ? obj.ops.map(parseOp).filter((o: AiOp | null): o is AiOp => o !== null)
        : [];
      if (reply || ops.length) return { reply: reply || "好的。", ops };
    } catch (e) {
      // 非 JSON：整段当普通回复
    }
  }
  return { reply: text || "（AI 没有返回内容）", ops: [] };
}

/* ══ 校验 + 生成预览 ══ */

export interface PreparedOp {
  op: AiOp;
  kind: string;
  summary: string;
  /** 会被改动的文件（第一个是主目标） */
  paths: string[];
  preview: string;
  /** 快照前的准备（如记账先完成旧数据迁移，避免撤销时把迁移结果当成 AI 写入删掉） */
  prepare?: () => Promise<void>;
  /** 事务化写入：基于基线内容计算新全文并暂存，不直接落盘。
   *  base.get(path) 为 null = 文件当前不存在；同批 op 依次执行，
   *  后执行的能看到先执行的暂存结果（同一文件多条 op 自动合并为一次落盘）。 */
  stage: (base: Map<string, string | null>) => Promise<void>;
}

export interface PrepareResult {
  prepared: PreparedOp[];
  invalid: string[];
}

/** 该类型的所有可见章节，按设置顺序 */
function sectionsOfType(settings: DaybookSettings, type: SectionType): SectionConfig[] {
  return getVisibleSections(settings).filter(s => s.type === type);
}

/** 按 AI 给的章节名/ID 定位章节；没给或找不到返回 null（调用方回退第一个） */
function pickSection(secs: SectionConfig[], name: string | undefined): SectionConfig | null {
  const q = (name ?? "").trim();
  if (!q) return null;
  return secs.find(s => s.label === q)
    ?? secs.find(s => s.id === q)
    ?? secs.find(s => s.label.includes(q) || q.includes(s.label))
    ?? null;
}

function matchHabit(habits: HabitData[], name: string): HabitData | null {
  const q = name.trim();
  if (!q) return null;
  return habits.find(h => h.config.name === q)
    ?? habits.find(h => h.config.name.includes(q) || q.includes(h.config.name))
    ?? null;
}

function matchDrama(shows: DramaShow[], title: string): DramaShow | null {
  const q = title.trim();
  if (!q) return null;
  return shows.find(s => s.title === q)
    ?? shows.find(s => s.title.includes(q) || q.includes(s.title))
    ?? null;
}

function planLine(op: Extract<AiOp, { op: "plan" }>): string {
  let line = `- [ ] ${op.text}`;
  const p = op.priority ?? "2";
  if (p !== "2") line += ` [优先级: ${p}]`;
  if (op.due) line += ` [截止: ${op.due}]`;
  line += ` [创建于: ${moment().format("YYYY-MM-DD HH:mm")}]`;
  return line;
}

function money(n: number): string {
  return n.toFixed(2);
}

async function readText(app: App, path: string): Promise<string | null> {
  const adapter = app.vault.adapter;
  return (await adapter.exists(path)) ? adapter.read(path) : null;
}

/* ── 暂存写入用的纯函数工具（不直接落盘，全部基于基线文本计算） ── */

/** 配置里新建条目用的 id（与 LedgerStore 同风格，仅需唯一） */
function makeConfigId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
}

function findAccountIn(
  cfg: LedgerConfig,
  name: string,
  includeArchived = false,
): LedgerAccount | null {
  const k = name.trim();
  if (!k) return null;
  const pool = includeArchived ? cfg.accounts : cfg.accounts.filter(a => !a.archived);
  return pool.find(a => a.name === k)
    ?? pool.find(a => a.name.includes(k) || k.includes(a.name))
    ?? null;
}

function findExpenseCategory(cfg: LedgerConfig, name: string): LedgerCategory | null {
  const k = name.trim();
  if (!k) return null;
  return cfg.categories.find(c => c.kind === "expense" && c.name === k)
    ?? cfg.categories.find(c => c.kind === "expense" && (c.name.includes(k) || k.includes(c.name)))
    ?? null;
}

function findAccountForEdit(
  cfg: LedgerConfig,
  name: string,
  includeArchived = true,
): { account: LedgerAccount | null; ambiguous: boolean } {
  const k = name.trim();
  if (!k) return { account: null, ambiguous: false };
  const pool = includeArchived ? cfg.accounts : cfg.accounts.filter(a => !a.archived);
  const exact = pool.find(a => a.name === k);
  if (exact) return { account: exact, ambiguous: false };
  const hits = pool.filter(a => a.name.includes(k) || k.includes(a.name));
  return { account: hits.length === 1 ? hits[0] : null, ambiguous: hits.length > 1 };
}

function currencyExists(cfg: LedgerConfig, code: string): boolean {
  return code === (cfg.baseCurrency || "CNY") || cfg.currencies.some(c => c.code === code);
}

function serializeConfig(cfg: LedgerConfig): string {
  return JSON.stringify(cfg, null, 2);
}

function serializeBudgetText(b: LedgerBudget): string {
  return JSON.stringify(b, null, 2);
}

/** 从暂存文本解析某年 journal；损坏时直接中止整批写入 */
function recordsFromText(text: string | null, cfg: LedgerConfig): LedgerRecord[] {
  if (text === null) return [];
  try {
    return parseYearJournal(text, cfg, makeNameResolver(cfg)).records;
  } catch (e) {
    console.error("Daybook AI: 记账文件解析失败", e);
    throw new Error("记账文件解析失败，已取消本次写入");
  }
}

function recordYearPath(app: App, settings: DaybookSettings, year: string): string {
  return new LedgerStore(app, settings).recordsFilePath(year);
}

function recordSearchLabel(r: LedgerRecord, cfg: LedgerConfig): string {
  const cat = cfg.categories.find(c => c.id === r.categoryId);
  const acc = cfg.accounts.find(a => a.id === r.accountId);
  const to = cfg.accounts.find(a => a.id === r.toAccountId);
  const kind = r.kind === "income" ? "收入" : r.kind === "transfer" ? "转账" : "支出";
  const catText = r.kind === "transfer"
    ? `${acc?.name ?? "?"} → ${to?.name ?? "?"}`
    : `${cat?.name ?? "未分类"}${r.subId ? `/${cat?.subs.find(s => s.id === r.subId)?.name ?? ""}` : ""} · ${acc?.name ?? "未知账户"}`;
  return `${r.date} ${kind} ${money(baseAmount(r, cfg))} ${cfg.baseCurrency || "CNY"} · ${catText}${r.note ? ` · ${compactText(r.note, 40)}` : ""}`;
}

export async function prepareOps(
  app: App,
  settings: DaybookSettings,
  ctx: AiDataContext,
  ops: AiOp[],
): Promise<PrepareResult> {
  const prepared: PreparedOp[] = [];
  const invalid: string[] = [];

  for (const op of ops) {
    if (op.op === "memo") {
      const secs = sectionsOfType(settings, "memos");
      if (!secs.length) { invalid.push("闪念章节已关闭，无法写入闪念"); continue; }
      const sec = pickSection(secs, op.section) ?? secs[0];
      const multi = secs.length > 1;
      const path = resolveSectionPath(settings, sec);
      prepared.push({
        op, kind: "闪念",
        summary: `闪念${multi ? `（${sec.label}）` : ""}：${op.text}`,
        paths: [path],
        preview: `# ${sec.label}\n\n- ${moment().format("HH:mm")} ${op.text}`,
        stage: async (base) => {
          const cur = base.get(path) ?? null;
          base.set(path, appendToSectionContent(cur, sec.label, "memos", op.text));
        },
      });
      continue;
    }

    if (op.op === "plan") {
      const secs = sectionsOfType(settings, "plans");
      if (!secs.length) { invalid.push("待办章节已关闭，无法写入待办"); continue; }
      const sec = pickSection(secs, op.section) ?? secs[0];
      const multi = secs.length > 1;
      const path = resolveSectionPath(settings, sec);
      const line = planLine(op);
      prepared.push({
        op, kind: "待办",
        summary: `待办${multi ? `（${sec.label}）` : ""}：${op.text}${op.due ? `（截止 ${op.due}）` : ""}`,
        paths: [path],
        preview: `# ${sec.label}\n\n${line}`,
        stage: async (base) => {
          const cur = base.get(path) ?? null;
          base.set(path, appendToSectionContent(cur, sec.label, "plans", line));
        },
      });
      continue;
    }

    if (op.op === "checkin") {
      const habit = matchHabit(ctx.habits, op.habit);
      if (!habit) { invalid.push(`没有找到习惯「${op.habit}」`); continue; }
      const date = op.date ?? ctx.today;
      const time = op.time ?? moment().format("HH:mm");
      prepared.push({
        op, kind: "打卡",
        summary: `给「${habit.config.name}」打卡 ${date} ${time}`,
        paths: [habit.config.filePath],
        preview: `### ${date}\n\n- [x] ${time}`,
        stage: async (base) => {
          const path = habit.config.filePath;
          const cur = base.get(path) ?? null;
          let rows: CheckinRow[] = [];
          let rawFm: Record<string, unknown> = {};
          if (cur !== null) {
            const parsed = parseHabitFile(path, cur);
            if (parsed) { rows = parsed.rows; rawFm = parsed.rawFrontmatter; }
          }
          rows.push({ habitId: habit.config.id, date, time, skipped: false });
          base.set(path, serializeHabitFile(habit.config, rows, rawFm));
        },
      });
      continue;
    }

    if (op.op === "ledger") {
      const cfg = ctx.ledgerConfig;
      const isTransfer = op.kind === "transfer";
      const kindLabel = op.kind === "income" ? "收入" : isTransfer ? "转账" : "支出";
      const baseCur = cfg.baseCurrency || "CNY";
      const acc = findAccountIn(cfg, op.account);
      if (!acc) { invalid.push(`记账账户「${op.account}」不存在或已归档`); continue; }
      const toAcc = isTransfer ? findAccountIn(cfg, op.toAccount ?? "") : null;
      if (isTransfer && !toAcc) { invalid.push(`转入账户「${op.toAccount ?? ""}」不存在或已归档`); continue; }
      if (isTransfer && toAcc?.id === acc.id) { invalid.push("转出与转入账户不能是同一个"); continue; }
      const currency = (op.currency || (isTransfer ? acc.currency : baseCur) || baseCur).toUpperCase();
      if (!currencyExists(cfg, currency)) { invalid.push(`币种「${currency}」不在币种表里`); continue; }
      const rate = currency === baseCur ? undefined : op.rate;
      const refund = round2(op.refund ?? 0);
      const discount = round2(op.discount ?? 0);
      if (refund || discount) {
        if (isTransfer || op.kind !== "expense") { invalid.push("退款 / 优惠只能记在支出上"); continue; }
        if (refund + discount >= op.amount) { invalid.push("退款 + 优惠不能达到或超过金额"); continue; }
      }

      let cat: LedgerCategory | null = null;
      let sub: { id: string; name: string } | null = null;
      let rerouted = false;
      if (!isTransfer) {
        const kindCats = cfg.categories.filter(c => c.kind === op.kind);
        const subUnder = (c: LedgerCategory, name: string): { id: string; name: string } | null =>
          c.subs?.find(s => s.name === name)
          ?? c.subs?.find(s => s.name.includes(name) || name.includes(s.name))
          ?? null;
        // 全局找最合适的子类别（先精确后模糊）：把「类别/子类别」组合纠正到真实存在的位置
        const findSubGlobal = (name: string): { cat: LedgerCategory; sub: { id: string; name: string } } | null => {
          for (const c of kindCats) {
            const s = c.subs?.find(x => x.name === name);
            if (s) return { cat: c, sub: s };
          }
          for (const c of kindCats) {
            const s = c.subs?.find(x => x.name.includes(name) || name.includes(x.name));
            if (s) return { cat: c, sub: s };
          }
          return null;
        };
        const catName = op.category ?? "";
        cat = kindCats.find(c => c.name === catName)
          ?? kindCats.find(c => c.name.includes(catName) || catName.includes(c.name))
          ?? null;
        sub = cat && op.sub ? subUnder(cat, op.sub) : null;
        if (cat && op.sub && !sub) {
          // 子类别不在该类别下：全局找更合适的类别/子类别组合（如「餐饮/打车」→「交通/打车」）
          const hit = findSubGlobal(op.sub);
          if (hit) { cat = hit.cat; sub = hit.sub; rerouted = true; }
        } else if (!cat && op.sub) {
          // 类别没匹配上：用子类别定位（如「吃饭/午餐」→「餐饮/午餐」）
          const hit = findSubGlobal(op.sub);
          if (hit) { cat = hit.cat; sub = hit.sub; rerouted = true; }
        }
        if (!cat) { invalid.push(`记账类别「${catName}」不存在或与收支类型不符`); continue; }
        if (op.sub && !sub) { invalid.push(`类别「${cat.name}」下没有「${op.sub}」`); continue; }
      }
      // 固定解析结果：cat/sub 是 let，闭包里拿不到非空收窄
      const finalCat = cat;
      const finalSub = sub;
      const date = op.date ?? ctx.today;
      const year = date.slice(0, 4);
      const store = new LedgerStore(app, settings);
      const buildRecord = (config: LedgerConfig, finalCategory: LedgerCategory | null, finalSubCat: { id: string; name: string } | null): LedgerRecord | null => {
        let c: LedgerCategory | undefined;
        let s: { id: string } | undefined;
        if (!isTransfer) {
          if (!finalCategory) return null;
          c = config.categories.find(x => x.id === finalCategory.id)
            ?? config.categories.find(x => x.name === finalCategory.name && x.kind === op.kind);
          if (!c) return null;
          s = finalSubCat ? (c.subs?.find(x => x.id === finalSubCat.id) ?? c.subs?.find(x => x.name === finalSubCat.name)) : undefined;
        }
        const a = config.accounts.find(x => x.id === acc.id) ?? config.accounts.find(x => x.name === acc.name);
        if (!a) return null;
        const target = isTransfer && toAcc
          ? (config.accounts.find(x => x.id === toAcc.id) ?? config.accounts.find(x => x.name === toAcc.name))
          : undefined;
        if (isTransfer && !target) return null;
        return {
          id: makeRecordId(),
          date,
          kind: op.kind,
          amount: Math.round(op.amount * 100) / 100,
          categoryId: c?.id ?? "",
          subId: s?.id,
          accountId: a.id,
          toAccountId: target?.id,
          ledgerId: config.ledgers[0]?.id ?? "",
          refund,
          discount,
          note: op.note ?? "",
          tags: op.tags ?? [],
          currency,
          rate,
          address: "",
          creator: config.username || "",
          other: "",
          files: [],
          createdAt: Date.now(),
          clock: moment().format("HH:mm"),
        };
      };
      let ledgerStore: LedgerStore | null = null;
      const getStore = async (): Promise<LedgerStore> => {
        if (!ledgerStore) {
          ledgerStore = new LedgerStore(app, settings);
          await ledgerStore.load();
        }
        return ledgerStore;
      };
      const targetPath = store.recordsFilePath(year);
      const title = isTransfer
        ? `转账：${money(op.amount)} ${currency} · ${acc.name} → ${toAcc?.name ?? "?"}`
        : `记一笔：${kindLabel} ${money(op.amount)} · ${cat?.name ?? ""}${sub ? ` / ${sub.name}` : ""} · ${acc.name}`;
      const preview = isTransfer
        ? [
          `${date}  转账  ${op.amount.toFixed(2)} ${currency}`,
          `转出：${acc.name}`,
          `转入：${toAcc?.name ?? "?"}`,
          op.note ? `备注：${op.note}` : "",
          op.tags?.length ? `标签：${op.tags.map(t => "#" + t).join(" ")}` : "",
        ].filter(Boolean).join("\n")
        : [
          `${date}  ${kindLabel}  ${op.amount.toFixed(2)} ${currency}`,
          `类别：${cat?.name ?? ""}${sub ? ` / ${sub.name}` : ""}`,
          `账户：${acc.name}`,
          refund ? `退款：${money(refund)}` : "",
          discount ? `优惠：${money(discount)}` : "",
          op.note ? `备注：${op.note}` : "",
          op.tags?.length ? `标签：${op.tags.map(t => "#" + t).join(" ")}` : "",
          rerouted && cat ? `（已将「${op.category ?? ""}${op.sub ? ` / ${op.sub}` : ""}」匹配到 ${cat.name}${sub ? ` / ${sub.name}` : ""}）` : "",
        ].filter(Boolean).join("\n");
      prepared.push({
        op, kind: "记账",
        summary: title,
        paths: [targetPath],
        prepare: async () => { await getStore(); },
        preview,
        stage: async (base) => {
          const s = await getStore();
          const rec = buildRecord(s.config, finalCat, finalSub);
          if (!rec) throw new Error("记账配置已变化，请重新发送");
          // 基于基线内容追加（同一年多条记账在同一次 stage 链里叠加，最后只落盘一次）
          const cur = base.get(targetPath) ?? null;
          const yearRecords = recordsFromText(cur, s.config);
          yearRecords.unshift(rec);
          yearRecords.sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);
          base.set(targetPath, serializeYearJournal(yearRecords, s.config));
        },
      });
      continue;
    }

    if (op.op === "budget-set") {
      const cfg = ctx.ledgerConfig;
      const month = op.month ?? ctx.today.slice(0, 7);
      const amount = round2(op.amount);
      const cat = op.category ? findExpenseCategory(cfg, op.category) : null;
      if (op.category && !cat) { invalid.push(`分类预算只能设在已有的支出分类上，没有找到「${op.category}」`); continue; }
      if (!cat && amount === 0 && !ctx.ledgerBudget.total) { invalid.push("当前没有设置总预算"); continue; }
      if (cat && amount === 0) {
        const applicable = ctx.ledgerBudget.categories.some(b =>
          b.categoryId === cat.id && (b.once ? b.month === month : month >= b.month));
        if (!applicable) { invalid.push(`「${cat.name}」在 ${month} 没有可清除的分类预算`); continue; }
      }
      const path = ledgerBudgetPath(settings);
      const totalLabel = amount > 0 ? `总预算 ${money(amount)}（从 ${month} 起每月沿用）` : "清除总预算";
      const catLabel = amount > 0
        ? `分类预算 ${cat?.name ?? ""} ${money(amount)}（${month}${op.once ? " 仅当月" : " 起沿用"}）`
        : `清除分类预算 ${cat?.name ?? ""}`;
      prepared.push({
        op, kind: "预算",
        summary: cat ? catLabel : totalLabel,
        paths: [path],
        preview: [
          `月份：${month}`,
          cat ? `分类：${cat.name}` : "范围：总预算",
          `金额：${amount > 0 ? money(amount) : "清除"}`,
          cat && amount > 0 ? `生效：${op.once ? "仅当月" : "每月沿用"}` : "",
          !cat && amount === 0 ? "清除后本月不再显示总预算" : "",
        ].filter(Boolean).join("\n"),
        stage: async (base) => {
          const budget = budgetFromText(base.get(path) ?? null);
          if (!cat) {
            if (amount > 0) budget.total = { amount, from: budget.total?.from || month };
            else budget.total = null;
          } else if (amount > 0) {
            const existing = budget.categories.find(b =>
              b.categoryId === cat.id && (b.once ? b.month === month : month >= b.month));
            if (existing) {
              existing.amount = amount;
            } else {
              budget.categories.push({
                id: makeConfigId("b"),
                categoryId: cat.id,
                amount,
                once: op.once ?? false,
                month,
                createdAt: Date.now(),
              });
            }
          } else {
            budget.categories = budget.categories.filter(b =>
              !(b.categoryId === cat.id && (b.once ? b.month === month : month >= b.month)));
          }
          base.set(path, serializeBudgetText(budget));
        },
      });
      continue;
    }

    if (op.op === "budget-remove") {
      const cfg = ctx.ledgerConfig;
      const month = op.month ?? ctx.today.slice(0, 7);
      const cat = op.category ? findExpenseCategory(cfg, op.category) : null;
      if (op.category && !cat) { invalid.push(`分类预算里没有「${op.category}」`); continue; }
      if (cat) {
        const applicable = ctx.ledgerBudget.categories.some(b =>
          b.categoryId === cat.id && (b.once ? b.month === month : month >= b.month));
        if (!applicable) { invalid.push(`「${cat.name}」在 ${month} 没有可删除的分类预算`); continue; }
      } else if (!ctx.ledgerBudget.total) {
        invalid.push("当前没有设置总预算");
        continue;
      }
      const path = ledgerBudgetPath(settings);
      prepared.push({
        op, kind: "预算",
        summary: cat ? `删除分类预算：${cat.name}` : "清除总预算",
        paths: [path],
        preview: cat ? `删除 ${month} 生效的分类预算：${cat.name}` : `清除总预算（${month} 及以后不再沿用）`,
        stage: async (base) => {
          const budget = budgetFromText(base.get(path) ?? null);
          if (cat) {
            const before = budget.categories.length;
            budget.categories = budget.categories.filter(b =>
              !(b.categoryId === cat.id && (b.once ? b.month === month : month >= b.month)));
            if (budget.categories.length === before) throw new Error(`没有找到「${cat.name}」的预算，请重新查询`);
          } else {
            budget.total = null;
          }
          base.set(path, serializeBudgetText(budget));
        },
      });
      continue;
    }

    if (op.op === "account-add") {
      const cfg = ctx.ledgerConfig;
      const name = op.name.trim();
      if (!name) { invalid.push("账户名不能为空"); continue; }
      if (cfg.accounts.some(a => a.name === name)) { invalid.push(`账户「${name}」已存在`); continue; }
      const currency = (op.currency || cfg.baseCurrency || "CNY").toUpperCase();
      if (!currencyExists(cfg, currency)) { invalid.push(`币种「${currency}」不在币种表里`); continue; }
      const opening = round2(op.opening ?? 0);
      const path = ledgerConfigPath(settings);
      prepared.push({
        op, kind: "账户",
        summary: `新增账户：${name}（${currency}${opening ? `，期初 ${money(opening)}` : ""}）`,
        paths: [path],
        preview: [
          `账户：${name}`,
          `币种：${currency}`,
          `期初余额：${money(opening)}`,
        ].join("\n"),
        stage: async (base) => {
          const next = configFromText(base.get(path) ?? null);
          if (next.accounts.some(a => a.name === name)) throw new Error(`账户「${name}」已存在，请重新发送`);
          next.accounts.push({
            id: makeConfigId("a"),
            name,
            currency,
            opening,
            ...(op.icon ? { icon: op.icon } : {}),
          });
          base.set(path, serializeConfig(next));
        },
      });
      continue;
    }

    if (op.op === "account-update") {
      const store = new LedgerStore(app, settings);
      await store.load();
      const cfg = store.config;
      const hit = findAccountForEdit(cfg, op.name);
      if (hit.ambiguous) { invalid.push(`账户名「${op.name}」匹配到多个账户，请写全名`); continue; }
      const acc = hit.account;
      if (!acc) { invalid.push(`没有找到账户「${op.name}」`); continue; }
      const newName = op.newName?.trim();
      const usedCount = store.records.filter(r => r.accountId === acc.id || r.toAccountId === acc.id).length;
      if (newName && newName !== acc.name) {
        if (cfg.accounts.some(a => a.id !== acc.id && a.name === newName)) {
          invalid.push(`账户「${newName}」已存在`);
          continue;
        }
        if (usedCount > 0) {
          invalid.push(`账户「${acc.name}」还有 ${usedCount} 条流水，改名会让旧记录对不上，暂不支持（可先归档再新建）`);
          continue;
        }
      }
      const currency = op.currency ? op.currency.toUpperCase() : acc.currency;
      if (!currencyExists(cfg, currency)) { invalid.push(`币种「${currency}」不在币种表里`); continue; }
      if (currency !== acc.currency && usedCount > 0) {
        invalid.push(`账户「${acc.name}」还有 ${usedCount} 条流水，改币种会改变旧流水的金额口径，暂不支持`);
        continue;
      }
      const opening = op.opening !== undefined ? round2(op.opening) : acc.opening;
      const path = ledgerConfigPath(settings);
      const changes: string[] = [];
      if (newName && newName !== acc.name) changes.push(`名称：${acc.name} → ${newName}`);
      if (currency !== acc.currency) changes.push(`币种：${acc.currency} → ${currency}`);
      if (opening !== acc.opening) changes.push(`期初：${money(acc.opening || 0)} → ${money(opening)}`);
      const iconNext = op.icon === undefined ? acc.icon : (op.icon || undefined);
      if (iconNext !== acc.icon) changes.push(`图标：${acc.icon || "自动"} → ${iconNext || "自动"}`);
      if (!changes.length) { invalid.push("没有要修改的账户字段"); continue; }
      prepared.push({
        op, kind: "账户",
        summary: `修改账户：${changes.join("；")}`,
        paths: [path],
        preview: changes.join("\n"),
        stage: async (base) => {
          const next = configFromText(base.get(path) ?? null);
          const target = next.accounts.find(a => a.id === acc.id) ?? next.accounts.find(a => a.name === acc.name);
          if (!target) throw new Error("账户已不存在，请重新发送");
          if (newName && newName !== target.name) {
            if (next.accounts.some(a => a.id !== target.id && a.name === newName)) {
              throw new Error(`账户「${newName}」已存在，请重新发送`);
            }
            target.name = newName;
          }
          target.currency = currency;
          target.opening = opening;
          if (op.icon !== undefined) {
            if (op.icon) target.icon = op.icon;
            else delete target.icon;
          }
          base.set(path, serializeConfig(next));
        },
      });
      continue;
    }

    if (op.op === "account-archive") {
      const store = new LedgerStore(app, settings);
      await store.load();
      const cfg = store.config;
      const hit = findAccountForEdit(cfg, op.name);
      if (hit.ambiguous) { invalid.push(`账户名「${op.name}」匹配到多个账户，请写全名`); continue; }
      const acc = hit.account;
      if (!acc) { invalid.push(`没有找到账户「${op.name}」`); continue; }
      if (!!acc.archived === op.archived) {
        invalid.push(`账户「${acc.name}」${op.archived ? "已经是归档状态" : "本来就没有归档"}`);
        continue;
      }
      const { balance, base: inBase } = accountBalanceOf(acc, store.records, cfg);
      const code = acc.currency || cfg.baseCurrency;
      const path = ledgerConfigPath(settings);
      prepared.push({
        op, kind: "账户",
        summary: `${op.archived ? "归档" : "恢复"}账户：${acc.name}`,
        paths: [path],
        preview: [
          `${op.archived ? "归档" : "恢复"}账户：${acc.name}`,
          `当前余额：${money(balance)} ${code}${code !== cfg.baseCurrency ? `（≈ ${money(inBase)} ${cfg.baseCurrency}）` : ""}`,
          op.archived ? "归档后不计入净资产，也不出现在记账 / 筛选的账户列表里；流水保留。" : "恢复后重新计入净资产与账户列表。",
        ].join("\n"),
        stage: async (base) => {
          const next = configFromText(base.get(path) ?? null);
          const target = next.accounts.find(a => a.id === acc.id) ?? next.accounts.find(a => a.name === acc.name);
          if (!target) throw new Error("账户已不存在，请重新发送");
          if (op.archived) target.archived = true;
          else delete target.archived;
          base.set(path, serializeConfig(next));
        },
      });
      continue;
    }

    if (op.op === "record-update" || op.op === "record-delete") {
      const store = new LedgerStore(app, settings);
      await store.load();
      const cfg0 = store.config;
      const rec = store.records.find(r => r.id === op.id);
      if (!rec) { invalid.push(`没有找到编号 ${op.id} 的记录，请先查询再操作`); continue; }
      const oldYear = rec.date.slice(0, 4);
      const oldPath = store.recordsFilePath(oldYear);

      if (op.op === "record-delete") {
        const label = recordSearchLabel(rec, cfg0);
        prepared.push({
          op, kind: "记账",
          summary: `删除记录：${label}`,
          paths: [oldPath],
          preview: `${label}\n编号：${rec.id}\n\n删除后不可恢复（可通过本次写入的「撤销」找回）。`,
          stage: async (base) => {
            const cfg = configFromText(base.get(ledgerConfigPath(settings)) ?? null);
            const records = recordsFromText(base.get(oldPath) ?? null, cfg);
            const idx = records.findIndex(r => r.id === op.id);
            if (idx < 0) throw new Error("记录已不存在，请重新查询");
            records.splice(idx, 1);
            base.set(oldPath, serializeYearJournal(records, cfg));
          },
        });
        continue;
      }

      /* 修改记录：只覆盖用户给了的字段，其余保持原样 */
      const kind = op.kind ?? rec.kind;
      const amount = op.amount !== undefined ? round2(op.amount) : rec.amount;
      if (!(amount > 0)) { invalid.push("记录金额必须大于 0"); continue; }
      const date = op.date ?? rec.date;
      if (!DATE_RE.test(date)) { invalid.push(`日期格式不对：${date}`); continue; }
      const currency = (op.currency || rec.currency || cfg0.baseCurrency || "CNY").toUpperCase();
      if (!currencyExists(cfg0, currency)) { invalid.push(`币种「${currency}」不在币种表里`); continue; }

      const accHit = op.account
        ? findAccountForEdit(cfg0, op.account, false)
        : { account: cfg0.accounts.find(a => a.id === rec.accountId) ?? null, ambiguous: false };
      if (accHit.ambiguous) { invalid.push(`账户名「${op.account}」匹配到多个账户，请写全名`); continue; }
      const acc = accHit.account;
      if (!acc) { invalid.push(`账户「${op.account ?? rec.accountId}」不存在或已归档`); continue; }
      let next = { ...rec, kind, amount, date, currency };
      if (kind === "transfer") {
        if (!op.toAccount && !rec.toAccountId) { invalid.push("改成转账需要指定转入账户"); continue; }
        const toHit = op.toAccount
          ? findAccountForEdit(cfg0, op.toAccount, false)
          : { account: cfg0.accounts.find(a => a.id === rec.toAccountId) ?? null, ambiguous: false };
        if (toHit.ambiguous) { invalid.push(`转入账户「${op.toAccount}」匹配到多个账户，请写全名`); continue; }
        const toAcc = toHit.account;
        if (!toAcc) { invalid.push(`转入账户「${op.toAccount ?? rec.toAccountId ?? ""}」不存在或已归档`); continue; }
        if (toAcc.id === acc.id) { invalid.push("转出与转入账户不能是同一个"); continue; }
        next = { ...next, accountId: acc.id, toAccountId: toAcc.id, categoryId: "", subId: undefined };
      } else {
        const catName = op.category;
        if (!catName && rec.kind === "transfer") { invalid.push("转账改成支出 / 收入需要指定类别"); continue; }
        let cat = catName
          ? cfg0.categories.find(c => c.kind === kind && c.name === catName)
            ?? cfg0.categories.find(c => c.kind === kind && (c.name.includes(catName) || catName.includes(c.name)))
          : cfg0.categories.find(c => c.id === rec.categoryId);
        if (!cat) { invalid.push(`类别「${catName ?? "（原类别）"}」不存在或与收支类型不符`); continue; }
        let sub: { id: string; name: string } | undefined;
        if (op.sub) {
          sub = cat.subs?.find(s => s.name === op.sub)
            ?? cat.subs?.find(s => s.name.includes(op.sub!) || op.sub!.includes(s.name));
          if (!sub) { invalid.push(`类别「${cat.name}」下没有「${op.sub}」`); continue; }
        } else if (rec.subId) {
          sub = cat.subs?.find(s => s.id === rec.subId);
        }
        next = { ...next, accountId: acc.id, toAccountId: undefined, categoryId: cat.id, subId: sub?.id };
      }
      if (op.note !== undefined) next.note = op.note;
      if (op.tags !== undefined) next.tags = op.tags;
      if (op.refund !== undefined) next.refund = round2(op.refund);
      if (op.discount !== undefined) next.discount = round2(op.discount);
      if (next.kind === "expense" && (next.refund || 0) + (next.discount || 0) >= next.amount) {
        invalid.push("退款 + 优惠不能达到或超过金额");
        continue;
      }
      if (next.kind !== "expense" && (next.refund || next.discount)) {
        invalid.push("退款 / 优惠只能记在支出上");
        continue;
      }
      if (op.rate !== undefined) next.rate = op.rate;
      else if (currency === cfg0.baseCurrency) next.rate = undefined;
      else if (currency !== rec.currency) {
        // 换币种必须同时给汇率，否则汇总会按旧汇率算错
        invalid.push(`把币种改成 ${currency} 需要同时给出汇率（rate）`);
        continue;
      }

      const newPath = store.recordsFilePath(date.slice(0, 4));
      const paths = oldPath === newPath ? [oldPath] : [oldPath, newPath];
      const beforeLabel = recordSearchLabel(rec, cfg0);
      const afterLabel = recordSearchLabel(next, cfg0);
      const diff: string[] = [];
      if (rec.date !== next.date) diff.push(`日期：${rec.date} → ${next.date}`);
      if (rec.kind !== next.kind) diff.push(`类型：${rec.kind} → ${next.kind}`);
      if (rec.amount !== next.amount) diff.push(`金额：${money(rec.amount)} → ${money(next.amount)}`);
      if ((rec.refund || 0) !== (next.refund || 0)) diff.push(`退款：${money(rec.refund || 0)} → ${money(next.refund || 0)}`);
      if ((rec.discount || 0) !== (next.discount || 0)) diff.push(`优惠：${money(rec.discount || 0)} → ${money(next.discount || 0)}`);
      if (rec.note !== next.note) diff.push(`备注：${rec.note || "（空）"} → ${next.note || "（空）"}`);
      prepared.push({
        op, kind: "记账",
        summary: `修改记录：${beforeLabel}`,
        paths,
        preview: [
          `编号：${rec.id}`,
          `原：${beforeLabel}`,
          `新：${afterLabel}`,
          ...(diff.length ? ["", ...diff] : []),
        ].join("\n"),
        stage: async (base) => {
          const cfg = configFromText(base.get(ledgerConfigPath(settings)) ?? null);
          const resolveTarget = (r: LedgerRecord): LedgerRecord => {
            const a = cfg.accounts.find(x => x.id === r.accountId) ?? cfg.accounts.find(x => x.name === acc.name);
            if (!a) throw new Error("账户已变化，请重新发送");
            const patch: LedgerRecord = { ...r, accountId: a.id };
            if (r.kind === "transfer") {
              const t = cfg.accounts.find(x => x.id === r.toAccountId)
                ?? cfg.accounts.find(x => x.name === cfg0.accounts.find(y => y.id === rec.toAccountId)?.name ?? "");
              if (!t) throw new Error("转入账户已变化，请重新发送");
              patch.toAccountId = t.id;
            } else {
              const c = cfg.categories.find(x => x.id === r.categoryId)
                ?? cfg.categories.find(x => x.name === cfg0.categories.find(y => y.id === rec.categoryId)?.name ?? "");
              if (!c) throw new Error("类别已变化，请重新发送");
              patch.categoryId = c.id;
              if (r.subId) {
                const s = c.subs.find(x => x.id === r.subId)
                  ?? c.subs.find(x => x.name === cfg0.categories.flatMap(y => y.subs).find(y => y.id === r.subId)?.name ?? "");
                patch.subId = s?.id;
              }
            }
            return patch;
          };
          const target = resolveTarget(next);
          const oldRecords = recordsFromText(base.get(oldPath) ?? null, cfg);
          const idx = oldRecords.findIndex(r => r.id === op.id);
          if (idx < 0) throw new Error("记录已不存在，请重新查询");
          oldRecords.splice(idx, 1);
          if (oldPath === newPath) {
            oldRecords.push(target);
            oldRecords.sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);
            base.set(oldPath, serializeYearJournal(oldRecords, cfg));
          } else {
            oldRecords.sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);
            base.set(oldPath, serializeYearJournal(oldRecords, cfg));
            const newRecords = recordsFromText(base.get(newPath) ?? null, cfg);
            newRecords.push(target);
            newRecords.sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);
            base.set(newPath, serializeYearJournal(newRecords, cfg));
          }
        },
      });
      continue;
    }

    if (op.op === "drama-add") {
      const store = new DramaStore(app, settings);
      if (matchDrama(ctx.dramas, op.title)) { invalid.push(`追剧「${op.title}」已经存在，可以改用「加一集」`); continue; }
      prepared.push({
        op, kind: "追剧",
        summary: `新增追剧：${op.title}${op.totalEpisodes ? `（共 ${op.totalEpisodes} 集）` : ""}`,
        paths: [store.path],
        preview: [
          op.title,
          `状态：${STATUS_INFO[op.status ?? "following"].label}`,
          `已看：0 / ${op.totalEpisodes || "?"}`,
          op.category ? `类型：${op.category}` : "",
          op.tags?.length ? `标签：${op.tags.map(t => "#" + t).join(" ")}` : "",
        ].filter(Boolean).join("\n"),
        stage: async (base) => {
          const s = new DramaStore(app, settings);
          s.beginStaged();
          s.seedFromText(base.get(store.path) ?? null);
          if (matchDrama(s.shows, op.title)) throw new Error("追剧条目已存在，请重新发送");
          const show = newDramaShow();
          show.title = op.title;
          show.category = op.category ?? "";
          show.totalEpisodes = op.totalEpisodes ?? 0;
          show.status = op.status ?? "following";
          show.tags = op.tags ?? [];
          show.originalName = op.originalName ?? "";
          await s.addShow(show);
          base.set(store.path, s.serialize());
        },
      });
      continue;
    }

    if (op.op === "drama-bump") {
      const show = matchDrama(ctx.dramas, op.title);
      if (!show) { invalid.push(`没有找到追剧「${op.title}」`); continue; }
      const count = op.count ?? 1;
      const next = show.totalEpisodes > 0
        ? Math.min(show.totalEpisodes, show.episodes + count)
        : show.episodes + count;
      const actual = Math.max(0, next - show.episodes);
      const dramaPath = new DramaStore(app, settings).path;
      prepared.push({
        op, kind: "追剧",
        summary: `「${show.title}」加 ${actual} 集：${show.episodes} → ${next}`,
        paths: [dramaPath],
        preview: `${show.title}\n已看：${show.episodes} → ${next}${show.totalEpisodes > 0 ? ` / ${show.totalEpisodes}` : ""}`,
        stage: async (base) => {
          const s = new DramaStore(app, settings);
          s.beginStaged();
          s.seedFromText(base.get(dramaPath) ?? null);
          const cur = matchDrama(s.shows, op.title);
          if (!cur) throw new Error("追剧条目已变化，请重新发送");
          for (let i = 0; i < actual; i++) await s.bumpEpisode(cur.id, moment().format("YYYY-MM-DD"));
          base.set(dramaPath, s.serialize());
        },
      });
      continue;
    }

    if (op.op === "drama-update") {
      const show = matchDrama(ctx.dramas, op.title);
      if (!show) { invalid.push(`没有找到追剧「${op.title}」`); continue; }
      const nextEpisodes = op.episodes ?? show.episodes;
      const nextTotal = op.totalEpisodes ?? show.totalEpisodes;
      const nextStatus = op.status ?? show.status;
      const dramaPath = new DramaStore(app, settings).path;
      prepared.push({
        op, kind: "追剧",
        summary: `更新「${show.title}」：${nextEpisodes}/${nextTotal || "?"} · ${STATUS_INFO[nextStatus].label}`,
        paths: [dramaPath],
        preview: [
          show.title,
          `已看：${show.episodes} → ${nextEpisodes}`,
          nextTotal !== show.totalEpisodes ? `总集数：${show.totalEpisodes || "?"} → ${nextTotal || "?"}` : "",
          nextStatus !== show.status ? `状态：${STATUS_INFO[show.status].label} → ${STATUS_INFO[nextStatus].label}` : "",
          op.finishedAt ? `看完于：${op.finishedAt}` : "",
        ].filter(Boolean).join("\n"),
        stage: async (base) => {
          const s = new DramaStore(app, settings);
          s.beginStaged();
          s.seedFromText(base.get(dramaPath) ?? null);
          const cur = matchDrama(s.shows, op.title);
          if (!cur) throw new Error("追剧条目已变化，请重新发送");
          await s.updateShow({
            ...cur,
            episodes: nextEpisodes,
            totalEpisodes: nextTotal,
            status: nextStatus,
            finishedAt: op.finishedAt ?? cur.finishedAt,
          });
          base.set(dramaPath, s.serialize());
        },
      });
      continue;
    }
  }

  return { prepared, invalid };
}

/* ══ 只读查询（结果回传给模型，再由模型回答） ══ */

export function isQueryOp(op: AiOp): op is AiQueryOp {
  return op.op === "query-diary"
    || op.op === "query-ledger"
    || op.op === "query-habits"
    || op.op === "query-accounts"
    || op.op === "query-budget"
    || op.op === "query-assets"
    || op.op === "query-report";
}

/** 写入动作与查询动作分开：查询立即执行，写入仍要用户确认 */
export function splitAiOps(ops: AiOp[]): { queries: AiQueryOp[]; writes: AiOp[] } {
  const queries: AiQueryOp[] = [];
  const writes: AiOp[] = [];
  ops.forEach(o => (isQueryOp(o) ? queries.push(o) : writes.push(o)));
  return { queries, writes };
}

const MAX_QUERY_DAYS = 366;
const MAX_DIARY_DAYS = 92;
const MAX_DIARY_LINES = 150;
const MAX_LEDGER_ROWS = 50;
const MAX_QUERY_CHARS = 7000;

function normalizeRange(
  from: string | undefined,
  to: string | undefined,
  days: number | undefined,
  today: string,
): { from: string; to: string } {
  let f = from ?? "";
  let t = to ?? "";
  if (!f && !t) {
    if (days) {
      t = today;
      f = moment(today).subtract(days - 1, "day").format("YYYY-MM-DD");
    } else {
      f = today;
      t = today;
    }
  } else if (!f) {
    f = t;
  } else if (!t) {
    t = f;
  }
  if (f > t) [f, t] = [t, f];
  // 跨度上限：避免把十年数据一次性塞进提示词
  if (moment(t).diff(moment(f), "days") > MAX_QUERY_DAYS - 1) {
    f = moment(t).subtract(MAX_QUERY_DAYS - 1, "day").format("YYYY-MM-DD");
  }
  return { from: f, to: t };
}

/** 生成范围内的日期列表；超过 cap 天时只取最近的 cap 天 */
function datesOfRange(from: string, to: string, cap: number): string[] {
  const out: string[] = [];
  const end = moment(to).startOf("day");
  const start = moment(from).startOf("day");
  const total = end.diff(start, "days") + 1;
  const begin = total > cap ? end.clone().subtract(cap - 1, "day") : start;
  for (let d = begin.clone(); !d.isAfter(end); d.add(1, "day")) {
    out.push(d.format("YYYY-MM-DD"));
  }
  return out;
}

function clipLines(lines: string[], maxLines: number, maxChars = MAX_QUERY_CHARS): string {
  const out: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (out.length >= maxLines || used + line.length > maxChars) {
      out.push(`……（结果过多，已截断，共 ${lines.length} 行）`);
      break;
    }
    out.push(line);
    used += line.length + 1;
  }
  return out.join("\n");
}

function compactText(s: string, max = 160): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

function matchesQuery(haystack: string, keyword: string | undefined): boolean {
  return !keyword || haystack.toLowerCase().includes(keyword.trim().toLowerCase());
}

async function queryDiary(
  app: App,
  settings: DaybookSettings,
  today: string,
  q: Extract<AiQueryOp, { op: "query-diary" }>,
): Promise<string> {
  const { from, to } = normalizeRange(q.from, q.to, q.days, today);
  const dates = datesOfRange(from, to, MAX_DIARY_DAYS);
  const entries = await readJournalEntriesForDates(app, settings, dates);
  entries.sort((a, b) => b.date.localeCompare(a.date) || (b.time ?? "").localeCompare(a.time ?? ""));
  const lines: string[] = [];
  entries.forEach(e => {
    if (e.archived) return;
    if (e.todos?.length) {
      const head = e.todos[0];
      const hit = matchesQuery(`${head.text} ${head.note ?? ""} ${head.desc ?? ""} ${(e.tags ?? []).join(" ")}`, q.keyword);
      if (!hit) return;
      e.todos.forEach(t => {
        const mark = t.done ? "[x]" : "[ ]";
        const indent = t.indent ? " ↳ " : " ";
        const due = t.dueDate ? `（截止 ${t.dueDate}）` : "";
        const done = t.completedAt ? `（完成 ${t.completedAt}）` : "";
        const abandoned = e.abandoned ? "（已放弃）" : "";
        lines.push(`${e.date} ${e.sectionLabel}${indent}${mark} ${compactText(t.text)}${abandoned}${due}${done}`);
      });
    } else {
      const hit = matchesQuery(`${e.text} ${e.sectionLabel} ${(e.tags ?? []).join(" ")}`, q.keyword);
      if (!hit) return;
      const time = e.time ? ` ${e.time}` : "";
      lines.push(`${e.date} ${e.sectionLabel}${time} ${compactText(e.text)}`);
    }
  });
  const spanDays = moment(to).diff(moment(from), "days") + 1;
  const scope = `${from} ~ ${to}`;
  const keyword = q.keyword ? `，关键词「${q.keyword}」` : "";
  const head = `【闪念/待办查询】范围 ${scope}${keyword}${dates.length < spanDays ? `，仅取最近 ${dates.length} 天` : ""}，命中 ${lines.length} 条：`;
  return lines.length ? `${head}\n${clipLines(lines, MAX_DIARY_LINES)}` : `${head}\n（没有记录）`;
}

async function queryHabits(
  ctx: AiDataContext,
  today: string,
  q: Extract<AiQueryOp, { op: "query-habits" }>,
): Promise<string> {
  const { from, to } = normalizeRange(q.from, q.to, q.days, today);
  const picked = q.habit ? ctx.habits.filter(h => matchHabit([h], q.habit!)) : ctx.habits;
  const head = `【习惯打卡查询】范围 ${from} ~ ${to}${q.habit ? `，习惯「${q.habit}」` : ""}：`;
  if (!picked.length) return `${head}\n（没有匹配的习惯）`;
  const blocks: string[] = [];
  picked.forEach(h => {
    const rows = h.rows
      .filter(r => !r.skipped && r.date >= from && r.date <= to)
      .sort((a, b) => b.date.localeCompare(a.date) || (b.time ?? "").localeCompare(a.time ?? ""));
    const days = new Map<string, number>();
    rows.forEach(r => days.set(r.date, (days.get(r.date) ?? 0) + 1));
    const recent = rows.slice(0, 8).map(r => `${r.date.slice(5)}${r.time ? " " + r.time : ""}`).join("、");
    blocks.push([
      `习惯「${h.config.name}」：${rows.length} 次，打卡 ${days.size} 天${rows.length ? `；最近：${recent}` : ""}`,
      `  今日 ${days.get(today) ?? 0}/${h.config.timesPerDay} 次（目标）`,
    ].join("\n"));
  });
  return `${head}\n${blocks.join("\n")}`;
}

type StoreGetter = () => Promise<LedgerStore>;

function moneyFmt(n: number): string {
  return fmtMoney(n);
}

function accountBalanceOf(account: LedgerAccount, records: LedgerRecord[], cfg: LedgerConfig): { balance: number; base: number } {
  let bal = account.opening || 0;
  for (const r of records) {
    const v = actualAmount(r);
    if (r.kind === "transfer") {
      if (r.accountId === account.id) bal -= v;
      else if (r.toAccountId === account.id) bal += v;
      continue;
    }
    if (r.accountId !== account.id) continue;
    bal += r.kind === "income" ? v : -v;
  }
  const rate = account.currency === cfg.baseCurrency
    ? 1
    : (cfg.currencies.find(c => c.code === account.currency)?.rate ?? 1);
  return { balance: round2(bal), base: round2(bal * rate) };
}

async function queryLedger(
  ctx: AiDataContext,
  today: string,
  q: Extract<AiQueryOp, { op: "query-ledger" }>,
  getStore: StoreGetter,
): Promise<string> {
  const { from, to } = normalizeRange(q.from, q.to, q.days, today);
  const head = `【记账查询】范围 ${from} ~ ${to}${q.kind ? `，${q.kind === "income" ? "收入" : q.kind === "transfer" ? "转账" : "支出"}` : ""}${q.category ? `，类别「${q.category}」` : ""}${q.account ? `，账户「${q.account}」` : ""}${q.tag ? `，标签「${q.tag}」` : ""}${q.keyword ? `，关键词「${q.keyword}」` : ""}：`;
  let store: LedgerStore;
  try {
    store = await getStore();
  } catch (e) {
    console.error("Daybook AI: 读取记账数据失败", e);
    return `${head}\n（记账数据读取失败）`;
  }
  const cfg = store.config;
  const catOf = (r: LedgerRecord) => cfg.categories.find(c => c.id === r.categoryId);
  const subOf = (r: LedgerRecord) => catOf(r)?.subs.find(s => s.id === r.subId);
  const accOf = (r: LedgerRecord) => cfg.accounts.find(a => a.id === r.accountId);
  const toAccOf = (r: LedgerRecord) => cfg.accounts.find(a => a.id === r.toAccountId);
  let records = store.records.filter(r => r.date >= from && r.date <= to);
  if (q.kind) records = records.filter(r => r.kind === q.kind);
  if (q.category) {
    const k = q.category.trim();
    records = records.filter(r => {
      const cat = catOf(r);
      const sub = subOf(r);
      return [cat?.name ?? "", sub?.name ?? ""].some(n => n && (n.includes(k) || k.includes(n)));
    });
  }
  if (q.account) {
    const k = q.account.trim();
    records = records.filter(r => {
      const names = [accOf(r)?.name ?? "", toAccOf(r)?.name ?? ""];
      return names.some(n => n && (n.includes(k) || k.includes(n)));
    });
  }
  if (q.tag) {
    const k = q.tag.trim().replace(/^#/, "");
    records = records.filter(r => (r.tags ?? []).some(t => t.includes(k) || k.includes(t)));
  }
  if (q.keyword) {
    records = records.filter(r => matchesQuery(
      `${r.note} ${(r.tags ?? []).join(" ")} ${r.address} ${r.other}`,
      q.keyword,
    ));
  }
  records.sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);
  let expense = 0, income = 0, transferSum = 0, transfers = 0;
  const byCat = new Map<string, number>();
  records.forEach(r => {
    const amount = baseAmount(r, cfg);
    if (r.kind === "transfer") { transfers++; transferSum = round2(transferSum + amount); return; }
    if (r.kind === "expense") {
      expense += amount;
      const name = catOf(r)?.name ?? "未分类";
      byCat.set(name, (byCat.get(name) ?? 0) + amount);
    } else {
      income += amount;
    }
  });
  const base = cfg.baseCurrency || "CNY";
  const summary = `共 ${records.length} 笔：支出 ${moneyFmt(expense)} ${base}，收入 ${moneyFmt(income)} ${base}，结余 ${moneyFmt(income - expense)} ${base}${transfers ? `；转账 ${transfers} 笔，合计 ${moneyFmt(transferSum)} ${base}（不计收支）` : ""}`;
  const cats = [...byCat.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)
    .map(([name, n]) => `${name} ${moneyFmt(n)}`).join("、");
  const limit = Math.min(q.limit ?? 20, MAX_LEDGER_ROWS);
  const rows = records.slice(0, limit).map(r => {
    const cat = catOf(r);
    const sub = subOf(r);
    const acc = accOf(r);
    const label = r.kind === "income" ? "收入" : r.kind === "transfer" ? "转账" : "支出";
    const catText = r.kind === "transfer"
      ? `${acc?.name ?? "?"} → ${toAccOf(r)?.name ?? "?"}`
      : `${cat ? `${cat.name}${sub ? `/${sub.name}` : ""}` : "未分类"} · ${acc?.name ?? "未知账户"}`;
    const native = r.currency && r.currency !== base ? `（${r.currency} ${moneyFmt(actualAmount(r))}）` : "";
    const extras: string[] = [];
    if (r.refund) extras.push(`退款 ${moneyFmt(r.refund)}`);
    if (r.discount) extras.push(`优惠 ${moneyFmt(r.discount)}`);
    if (r.reimbAmount) extras.push(`报销 ${moneyFmt(r.reimbAmount)}`);
    if (r.note) extras.push(compactText(r.note, 40));
    if (r.tags?.length) extras.push(r.tags.map(t => `#${t}`).join(" "));
    if (r.address) extras.push(compactText(r.address, 30));
    return `${r.date} ${r.clock ? r.clock + " " : ""}${label} ${moneyFmt(baseAmount(r, cfg))} ${base}${native} · ${catText}${extras.length ? ` · ${extras.join(" · ")}` : ""} · 编号:${r.id}`;
  });
  const lines = [summary];
  if (cats) lines.push(`支出类别：${cats}`);
  if (rows.length) lines.push("明细（按时间倒序；末尾「编号」可用于修改 / 删除记录）：", ...rows);
  if (records.length > rows.length) lines.push(`……仅列出最近 ${rows.length} 笔`);
  return `${head}\n${clipLines(lines, MAX_LEDGER_ROWS + 4)}`;
}

async function queryAccounts(
  q: Extract<AiQueryOp, { op: "query-accounts" }>,
  getStore: StoreGetter,
): Promise<string> {
  const head = `【账户查询】${q.account ? `账户「${q.account}」` : "全部账户"}：`;
  let store: LedgerStore;
  try {
    store = await getStore();
  } catch (e) {
    console.error("Daybook AI: 读取账户失败", e);
    return `${head}\n（记账数据读取失败）`;
  }
  const cfg = store.config;
  const base = cfg.baseCurrency || "CNY";
  let accounts = cfg.accounts;
  if (q.account) {
    const k = q.account.trim();
    accounts = accounts.filter(a => a.name.includes(k) || k.includes(a.name));
  }
  if (!q.includeArchived) accounts = accounts.filter(a => !a.archived);
  if (!accounts.length) return `${head}\n（没有匹配的账户）`;
  const lines = accounts.map(a => {
    const { balance, base: inBase } = accountBalanceOf(a, store.records, cfg);
    const rate = a.currency === base ? null : (cfg.currencies.find(c => c.code === a.currency)?.rate ?? 1);
    const bits = [
      a.currency || base,
      `期初 ${moneyFmt(a.opening || 0)}`,
      `余额 ${moneyFmt(balance)} ${a.currency || base}`,
    ];
    if (rate !== null) bits.push(`≈ ${moneyFmt(inBase)} ${base}（1:${rate}）`);
    if (a.archived) bits.push("已归档");
    return `- ${a.name}（${bits.join("，")}）`;
  });
  const total = accountBalances(store.records, cfg).reduce((s, b) => s + b.balanceBase, 0);
  return `${head}\n${lines.join("\n")}\n净资产（不含归档账户）：${moneyFmt(round2(total))} ${base}`;
}

async function queryBudget(
  today: string,
  q: Extract<AiQueryOp, { op: "query-budget" }>,
  getStore: StoreGetter,
): Promise<string> {
  const ym = q.month ?? today.slice(0, 7);
  const head = `【预算查询】${ym}：`;
  let store: LedgerStore;
  try {
    store = await getStore();
  } catch (e) {
    console.error("Daybook AI: 读取预算失败", e);
    return `${head}\n（记账数据读取失败）`;
  }
  const cfg = store.config;
  const base = cfg.baseCurrency || "CNY";
  const budget = store.budgetForMonth(ym);
  if (!budget.total && !budget.categories.length) {
    return `${head}\n（未设置总预算，也没有分类预算）`;
  }
  const recs = store.monthRecords(ym);
  const spent = summarize(recs, cfg).expense;
  const lines: string[] = [];
  if (budget.total > 0) {
    const rest = round2(budget.total - spent);
    const days = moment(`${ym}-01`).daysInMonth();
    const isCurrent = ym === today.slice(0, 7);
    const isFuture = ym > today.slice(0, 7);
    const restDays = isCurrent ? Math.max(1, days - moment().date() + 1) : isFuture ? days : 0;
    const daily = restDays > 0 ? round2(rest / restDays) : null;
    lines.push(`总预算 ${moneyFmt(budget.total)} ${base}；已支出 ${moneyFmt(spent)} ${base}；剩余 ${moneyFmt(rest)} ${base}${rest < 0 ? "（超支）" : ""}`);
    if (daily !== null) lines.push(`剩余日均：${moneyFmt(daily)} ${base}（还剩 ${restDays} 天${isCurrent ? "，含今天" : ""}）`);
  } else {
    lines.push("总预算未设置");
  }
  if (budget.categories.length) {
    const stats = categoryStats(recs, cfg, "expense");
    lines.push("分类预算：");
    budget.categories.forEach(b => {
      const cat = cfg.categories.find(c => c.id === b.categoryId);
      const used = stats.find(s => s.categoryId === b.categoryId)?.total ?? 0;
      const rest = round2(b.amount - used);
      const pct = b.amount > 0 ? Math.round((used / b.amount) * 100) : 0;
      lines.push(`- ${cat?.name ?? "已删除分类"}：预算 ${moneyFmt(b.amount)} ${base}，已用 ${moneyFmt(used)}（${pct}%），剩余 ${moneyFmt(rest)}${b.once ? `，仅 ${b.month}` : `，${b.month} 起沿用`}`);
    });
  }
  return `${head}\n${lines.join("\n")}`;
}

async function queryAssets(getStore: StoreGetter): Promise<string> {
  const head = "【资产查询】：";
  let store: LedgerStore;
  try {
    store = await getStore();
  } catch (e) {
    console.error("Daybook AI: 读取资产失败", e);
    return `${head}\n（记账数据读取失败）`;
  }
  const cfg = store.config;
  const base = cfg.baseCurrency || "CNY";
  const balances = accountBalances(store.records, cfg);
  if (!balances.length) return `${head}\n（还没有账户或账户都已归档）`;
  const total = round2(balances.reduce((s, b) => s + b.balanceBase, 0));
  const byCur = new Map<string, { native: number; inBase: number }>();
  balances.forEach(b => {
    const code = b.account.currency || base;
    const cur = byCur.get(code) ?? { native: 0, inBase: 0 };
    cur.native = round2(cur.native + b.balance);
    cur.inBase = round2(cur.inBase + b.balanceBase);
    byCur.set(code, cur);
  });
  const lines: string[] = [`净资产：${moneyFmt(total)} ${base}（不含归档账户）`];
  lines.push(...balances.map(b => {
    const code = b.account.currency || base;
    const conv = code === base ? "" : ` ≈ ${moneyFmt(b.balanceBase)} ${base}`;
    return `- ${b.account.name}：${moneyFmt(b.balance)} ${code}${conv}`;
  }));
  lines.push(`按币种：${[...byCur.entries()].map(([code, v]) => code === base ? `${code} ${moneyFmt(v.native)}` : `${code} ${moneyFmt(v.native)}（≈ ${moneyFmt(v.inBase)} ${base}）`).join("、")}`);
  const reimb = reimbTotal(store.records, cfg);
  if (reimb > 0) lines.push(`待报销：${moneyFmt(reimb)} ${base}`);
  const ym = moment().format("YYYY-MM");
  const sum = summarize(store.monthRecords(ym), cfg);
  lines.push(`本月（${ym}）：收入 ${moneyFmt(sum.income)}，支出 ${moneyFmt(sum.expense)}，结余 ${moneyFmt(sum.net)} ${base}`);
  return `${head}\n${lines.join("\n")}`;
}

async function queryReport(
  today: string,
  q: Extract<AiQueryOp, { op: "query-report" }>,
  getStore: StoreGetter,
): Promise<string> {
  const months = q.months ?? 6;
  const head = `【报表查询】最近 ${months} 个月：`;
  let store: LedgerStore;
  try {
    store = await getStore();
  } catch (e) {
    console.error("Daybook AI: 读取报表失败", e);
    return `${head}\n（记账数据读取失败）`;
  }
  const cfg = store.config;
  const base = cfg.baseCurrency || "CNY";
  const ymNow = today.slice(0, 7);
  const list: string[] = [];
  for (let i = months - 1; i >= 0; i--) list.push(moment(`${ymNow}-01`).subtract(i, "month").format("YYYY-MM"));
  const lines = list.map(ym => {
    const s = summarize(store.monthRecords(ym), cfg);
    return `${ym}：收入 ${moneyFmt(s.income)}，支出 ${moneyFmt(s.expense)}，结余 ${moneyFmt(s.net)}`;
  });
  const curRecs = store.monthRecords(ymNow);
  const kind = q.kind ?? "expense";
  const stats = categoryStats(curRecs, cfg, kind).slice(0, 8);
  if (stats.length) {
    const totalKind = stats.reduce((s, x) => s + x.total, 0);
    lines.push(`本月${kind === "income" ? "收入" : "支出"}分类：${stats.map(s => `${s.name} ${moneyFmt(s.total)}${totalKind > 0 ? `（${Math.round((s.total / totalKind) * 100)}%）` : ""}`).join("、")}`);
  }
  const prevYm = moment(`${ymNow}-01`).subtract(1, "month").format("YYYY-MM");
  const cur = summarize(curRecs, cfg);
  const prev = summarize(store.monthRecords(prevYm), cfg);
  const pct = (a: number, b: number) => b > 0 ? `${a >= b ? "+" : ""}${Math.round(((a - b) / b) * 100)}%` : "—";
  lines.push(`环比（${prevYm} → ${ymNow}）：支出 ${pct(cur.expense, prev.expense)}，收入 ${pct(cur.income, prev.income)}，结余 ${pct(cur.net, prev.net)}`);
  return `${head}\n${lines.join("\n")}（金额单位 ${base}）`;
}

/** 执行一批只读查询，返回拼接好的中文结果（给模型下一轮使用） */
export async function executeQueries(
  app: App,
  settings: DaybookSettings,
  ctx: AiDataContext,
  queries: AiQueryOp[],
): Promise<string> {
  /* 同一轮多个查询共享一次读盘：几千条记录只解析一遍 */
  let storePromise: Promise<LedgerStore> | null = null;
  const getStore: StoreGetter = () => {
    if (!storePromise) {
      storePromise = (async () => {
        const s = new LedgerStore(app, settings);
        await s.load();
        return s;
      })();
    }
    return storePromise;
  };
  const blocks: string[] = [];
  for (const q of queries) {
    if (q.op === "query-diary") blocks.push(await queryDiary(app, settings, ctx.today, q));
    else if (q.op === "query-ledger") blocks.push(await queryLedger(ctx, ctx.today, q, getStore));
    else if (q.op === "query-habits") blocks.push(await queryHabits(ctx, ctx.today, q));
    else if (q.op === "query-accounts") blocks.push(await queryAccounts(q, getStore));
    else if (q.op === "query-budget") blocks.push(await queryBudget(ctx.today, q, getStore));
    else if (q.op === "query-assets") blocks.push(await queryAssets(getStore));
    else if (q.op === "query-report") blocks.push(await queryReport(ctx.today, q, getStore));
  }
  return clipLines(blocks.join("\n\n").split("\n"), Number.MAX_SAFE_INTEGER, MAX_QUERY_CHARS);
}

/* ══ 执行 + 快照 ══ */

export interface ExecuteResult {
  title: string;
  files: AiWriteFile[];
}

export async function executeOps(
  app: App,
  ops: PreparedOp[],
): Promise<ExecuteResult> {
  // 先做准备（如记账旧数据迁移、创建目录），再取基线：撤销只回滚 AI 真正写入的内容
  for (const p of ops) {
    if (p.prepare) await p.prepare();
  }

  // 1) 基线：每个涉及文件只读一次全文（null = 文件不存在）
  const allPaths = [...new Set(ops.flatMap(p => p.paths))];
  const baseline = new Map<string, string | null>();
  for (const path of allPaths) baseline.set(path, await readText(app, path));

  // 2) 暂存：依次计算各 op 的新内容（同一文件的多个 op 在内存里叠加，最后只落盘一次）
  const staged = new Map(baseline);
  for (const p of ops) await p.stage(staged);

  // 3) 冲突检测：落盘前重读比对基线，期间被外部改动就取消整批（此时还没有写任何东西）
  for (const path of allPaths) {
    const now = await readText(app, path);
    if (now !== (baseline.get(path) ?? null)) {
      throw new Error(`文件在准备期间被外部修改，已取消本次写入：${path}`);
    }
  }

  // 4) 提交：只写内容有变化的文件，每个文件恰好一次
  const written: string[] = [];
  try {
    for (const path of allPaths) {
      const before = baseline.get(path) ?? null;
      const after = staged.get(path) ?? null;
      if (after === before) continue;
      await writeCommit(app, path, after ?? "", before === null);
      written.push(path);
    }
  } catch (e) {
    // 中途失败：把已改的文件还原，避免「写了一半又没记录可撤销」
    for (const path of written) {
      const b = baseline.get(path);
      try {
        if (b === null || b === undefined) {
          if (await app.vault.adapter.exists(path)) await app.vault.adapter.remove(path);
        } else {
          await app.vault.adapter.write(path, b);
        }
      } catch (restoreError) {
        console.error("Daybook AI: 回滚失败", path, restoreError);
      }
    }
    throw e;
  }

  // 5) 记录快照：直接用暂存结果与基线对比，不再重读磁盘
  const files: AiWriteFile[] = [];
  for (const path of allPaths) {
    const b = baseline.get(path) ?? null;
    const a = staged.get(path) ?? null;
    if (a === b) continue;
    files.push({ path, before: b, after: a });
  }
  return {
    title: ops.map(p => p.summary).join("；"),
    files,
  };
}

/** 提交单个文件：md 走 vault API（保证元数据缓存刷新），其余（记账 journal 等）走原子写 */
async function writeCommit(app: App, path: string, text: string, isNew: boolean): Promise<void> {
  if (isNew) {
    const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    if (folder && !app.vault.getAbstractFileByPath(folder)) await app.vault.createFolder(folder);
    if (path.endsWith(".md")) {
      await app.vault.create(path, text);
      return;
    }
    await writeAtomicFile(app.vault.adapter, path, text);
    return;
  }
  const file = app.vault.getAbstractFileByPath(path) as TFile | null;
  if (file) {
    await app.vault.modify(file, text);
    return;
  }
  await writeAtomicFile(app.vault.adapter, path, text);
}
