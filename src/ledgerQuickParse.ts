/**
 * ledgerQuickParse.ts — 「一句话记账」智能识别（纯函数，不依赖 Obsidian）
 *
 * parseQuickEntry("午饭 15 wx", cfg) → 备注「午饭」、金额 15、账户「微信」、
 * 分类命中词表「餐饮 · 午餐」……结果由 ledgerPage 填进「记一笔」表单，用户仍可手改。
 *
 * 识别思路：每一步只「占用」命中的文本区间，后续步骤跳过已占用区间——
 * 「早饭15wx」里 金额 15 与别名 wx 紧贴、互不重叠，交叉文本不会重复计数。
 * 识别顺序：#标签 → 日期词 → 金额 → 支付方式 → 账本名 → 分类 → 剩余文本全部进备注。
 * 备注只删「机器缩写」：金额数字、支付方式别名（wx / zfb…）与 #标签会从文本里移除；
 * 分类词、日期词、账本名是人话描述，识别后仍保留在备注里（「中午吃饭15wx」→ 备注「中午吃饭」）。
 * 金额（¥15 / 15元 / 15块 / 15w=万 / 裸数字）、支付方式（wx / zfb / xj / yhk / xyk / hb
 * 等别名 + 账户名）、分类（分类名 / 二级名 / 常见消费词表）。
 * 全部匹配在小写副本上定位：ASCII 小写不改变长度，区间可直接映射回原文提取备注。
 * 分类 / 账户 / 账本都按配置里的名字解析：词表只是对默认分类名的补充，
 * 自定义分类写自己的名字总能命中，解析不到的词静默忽略（不猜）。
 * 账本不写就落第一个账本（表单默认值），无需识别。
 */
import type { LedgerConfig, LedgerKind } from "./ledgerStore";

export interface QuickParseResult {
  /** 去掉已识别内容后的剩余文本（整体进备注） */
  note: string;
  /** 金额（15w → "30000"，其余保持用户写法） */
  amount?: string;
  /** 金额带币种符号且配置里有该币种时切换 */
  currency?: string;
  /** 命中收入分类时顺带切收入页签 */
  kind?: LedgerKind;
  categoryId?: string;
  subId?: string;
  /** 支付方式（wx / zfb / 账户名…） */
  accountId?: string;
  /** 写了账本名才切换；不写落第一个账本 */
  ledgerId?: string;
  /** #标签（不含 #） */
  tags: string[];
  /** 昨天 / 前天 / 明天 → YYYY-MM-DD */
  date?: string;
}

/** 支付方式别名组：账户名包含组名（「微信零钱」含「微信」）或任一别名时，该组别名挂到这个账户 */
const ACCOUNT_ALIAS_GROUPS: { key: string; aliases: string[] }[] = [
  { key: "微信", aliases: ["wx", "wxpay", "weixin", "wechat", "vx"] },
  { key: "支付宝", aliases: ["zfb", "alipay", "ali"] },
  { key: "现金", aliases: ["xj", "cash"] },
  { key: "银行卡", aliases: ["yhk", "bank"] },
  { key: "信用卡", aliases: ["xyk", "credit"] },
  { key: "花呗", aliases: ["hb", "huabei"] },
];

/** 金额符号 → 币种代码（配置里没有该币种时只取金额不切币种） */
const SYMBOL_CURRENCY: Record<string, string> = { "¥": "CNY", "￥": "CNY", "$": "USD", "€": "EUR", "£": "GBP" };

/** 常见消费词 → 分类名（可选二级名）；按名称在配置里解析，解析不到就忽略 */
const CATEGORY_ALIASES: { kw: string; cat: string; sub?: string }[] = [
  { kw: "早饭", cat: "餐饮", sub: "早餐" }, { kw: "早餐", cat: "餐饮", sub: "早餐" }, { kw: "早点", cat: "餐饮", sub: "早餐" },
  { kw: "午饭", cat: "餐饮", sub: "午餐" }, { kw: "午餐", cat: "餐饮", sub: "午餐" },
  { kw: "晚饭", cat: "餐饮", sub: "晚餐" }, { kw: "晚餐", cat: "餐饮", sub: "晚餐" },
  { kw: "夜宵", cat: "餐饮" }, { kw: "宵夜", cat: "餐饮" }, { kw: "外卖", cat: "餐饮" },
  { kw: "食堂", cat: "餐饮" }, { kw: "吃饭", cat: "餐饮" },
  { kw: "奶茶", cat: "餐饮", sub: "饮品" }, { kw: "咖啡", cat: "餐饮", sub: "饮品" }, { kw: "饮料", cat: "餐饮", sub: "饮品" },
  { kw: "吃", cat: "餐饮" }, { kw: "喝", cat: "餐饮" },
  { kw: "打车", cat: "交通", sub: "打车" }, { kw: "滴滴", cat: "交通", sub: "打车" }, { kw: "出租", cat: "交通", sub: "打车" },
  { kw: "地铁", cat: "交通", sub: "通勤" }, { kw: "公交", cat: "交通", sub: "通勤" }, { kw: "通勤", cat: "交通", sub: "通勤" },
  { kw: "加油", cat: "交通" }, { kw: "油费", cat: "交通" }, { kw: "停车", cat: "交通" }, { kw: "过路费", cat: "交通" },
  { kw: "火车", cat: "交通" }, { kw: "高铁", cat: "交通" }, { kw: "机票", cat: "交通" }, { kw: "飞机", cat: "交通" },
  { kw: "衣服", cat: "购物", sub: "服饰" }, { kw: "裤子", cat: "购物", sub: "服饰" }, { kw: "鞋", cat: "购物", sub: "服饰" },
  { kw: "日用品", cat: "购物", sub: "日用" }, { kw: "纸巾", cat: "购物", sub: "日用" }, { kw: "日用", cat: "购物", sub: "日用" },
  { kw: "淘宝", cat: "购物" }, { kw: "京东", cat: "购物" }, { kw: "拼多多", cat: "购物" },
  { kw: "房租", cat: "居住", sub: "房租" }, { kw: "水电", cat: "居住", sub: "水电" }, { kw: "电费", cat: "居住", sub: "水电" },
  { kw: "水费", cat: "居住", sub: "水电" }, { kw: "燃气", cat: "居住", sub: "水电" }, { kw: "物业", cat: "居住", sub: "水电" },
  { kw: "电影", cat: "娱乐" }, { kw: "游戏", cat: "娱乐" }, { kw: "旅游", cat: "娱乐" }, { kw: "唱歌", cat: "娱乐" }, { kw: "健身", cat: "娱乐" },
  { kw: "药", cat: "医疗" }, { kw: "看病", cat: "医疗" }, { kw: "挂号", cat: "医疗" }, { kw: "门诊", cat: "医疗" },
  { kw: "工资", cat: "工资" }, { kw: "薪水", cat: "工资" }, { kw: "薪资", cat: "工资" },
  { kw: "奖金", cat: "奖金" }, { kw: "年终奖", cat: "奖金" },
  { kw: "兼职", cat: "副业" }, { kw: "副业", cat: "副业" }, { kw: "外快", cat: "副业" },
  { kw: "报销", cat: "报销" },
];

/**
 * 金额识别，按优先级依次尝试（命中即止）：
 *   1. 币种符号前缀（¥15 / $ 15.5）——顺带识别币种；
 *   2. 数字 + 单位后缀（15元 / 15块 / 15rmb）；
 *   3. 裸数字——15w / 15万 按万折算；后面紧跟 号日点时分年月个次人层楼折半 的不算
 *      （「15号」「11点半」这类日期时间不走金额）。
 */
const AMOUNT_PATTERNS: RegExp[] = [
  /[¥￥$€£]\s*(\d+(?:\.\d{1,2})?)/g,
  /(\d+(?:\.\d{1,2})?)\s*(?:块钱|块|元|rmb)/g,
  /(\d+(?:\.\d{1,2})?)(万|w(?![a-z0-9]))?(?![\d.号日点时分年月个次人层楼折半])/g,
];

/** 日期词 → 相对今天的天数偏移 */
const DATE_WORDS: { kw: string; off: number }[] = [
  { kw: "前天", off: -2 }, { kw: "昨天", off: -1 }, { kw: "昨日", off: -1 },
  { kw: "明天", off: 1 }, { kw: "今天", off: 0 }, { kw: "今日", off: 0 },
];

const DAY_MS = 86400000;
const pad2 = (n: number) => (n < 10 ? "0" : "") + n;
const parseDay = (s: string): number => {
  const [y, m, d] = s.split("-").map(Number);
  return Date.UTC(y || 1970, (m || 1) - 1, d || 1);
};
const fmtDay = (ts: number): string => {
  const t = new Date(ts);
  return `${t.getUTCFullYear()}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}`;
};

/** 命中区间里挑一个：更长的优先（「早饭」压过单字「吃」），同长取更靠前的 */
interface KwHit<T> { s: number; e: number; data: T; }
function pickHit<T>(hits: KwHit<T>[]): KwHit<T> | null {
  if (!hits.length) return null;
  let best = hits[0];
  for (const h of hits) {
    const longer = h.e - h.s > best.e - best.s;
    if (longer || (h.e - h.s === best.e - best.s && h.s < best.s)) best = h;
  }
  return best;
}

export function parseQuickEntry(text: string, cfg: LedgerConfig, today: string): QuickParseResult {
  const res: QuickParseResult = { note: "", tags: [] };
  const raw = text.trim();
  if (!raw) return res;
  /* 小写副本只变 ASCII，长度与索引不变，区间可直接映射回 raw */
  const lower = raw.replace(/[A-Z]/g, c => c.toLowerCase());
  /* used = 全部已占用区间（后续步骤跳过）；hidden = 其中要从备注里删掉的机器缩写 */
  const used: [number, number][] = [];
  const hidden: [number, number][] = [];
  const free = (s: number, e: number) => !used.some(([a, b]) => s < b && a < e);
  const take = (s: number, e: number) => used.push([s, e]);
  const hide = (s: number, e: number) => { used.push([s, e]); hidden.push([s, e]); };

  /* 1. #标签 */
  const tagRe = /#([^\s#,，。;；！!？?]+)/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(raw))) {
    if (m[1] && free(m.index, m.index + m[0].length)) {
      res.tags.push(m[1]);
      hide(m.index, m.index + m[0].length);
    }
  }

  /* 2. 日期词（昨天 / 前天 / 明天） */
  for (const w of DATE_WORDS) {
    const i = lower.indexOf(w.kw);
    if (i >= 0 && free(i, i + w.kw.length)) {
      res.date = fmtDay(parseDay(today) + w.off * DAY_MS);
      take(i, i + w.kw.length);
      break;
    }
  }

  /* 3. 金额 */
  for (const re of AMOUNT_PATTERNS) {
    re.lastIndex = 0;
    let am: RegExpExecArray | null;
    while ((am = re.exec(lower))) {
      const s = am.index;
      const e = s + am[0].length;
      if (!free(s, e)) continue;
      let v = parseFloat(am[1]);
      if (!isFinite(v) || v <= 0) continue;
      if (am[2]) v *= 10000;                       // 15w / 15万
      res.amount = String(Math.round(v * 100) / 100);
      const cur = SYMBOL_CURRENCY[am[0].charAt(0)];
      if (cur && cfg.currencies.some(c => c.code === cur)) res.currency = cur;
      hide(s, e);
      break;
    }
    if (res.amount != null) break;
  }

  /* 4. 支付方式：账户名 + 别名（账户名含组名或组内别名时挂上整组） */
  const acctHits: KwHit<string>[] = [];
  for (const a of cfg.accounts) {
    if (a.archived) continue;
    const kws = [a.name.toLowerCase()];
    const lname = a.name.toLowerCase();
    for (const g of ACCOUNT_ALIAS_GROUPS) {
      if (lname.includes(g.key.toLowerCase()) || g.aliases.some(al => lname.includes(al))) {
        kws.push(g.key.toLowerCase(), ...g.aliases);
      }
    }
    for (const kw of kws) {
      const i = kw ? lower.indexOf(kw) : -1;
      if (i >= 0 && free(i, i + kw.length)) acctHits.push({ s: i, e: i + kw.length, data: a.id });
    }
  }
  const acct = pickHit(acctHits);
  if (acct) { res.accountId = acct.data; hide(acct.s, acct.e); }

  /* 5. 账本名（可选） */
  const ledHits: KwHit<string>[] = [];
  for (const l of cfg.ledgers) {
    const kw = l.name.toLowerCase();
    const i = kw ? lower.indexOf(kw) : -1;
    if (i >= 0 && free(i, i + kw.length)) ledHits.push({ s: i, e: i + kw.length, data: l.id });
  }
  const led = pickHit(ledHits);
  if (led) { res.ledgerId = led.data; take(led.s, led.e); }

  /* 6. 分类：配置里的分类名 / 二级分类名 + 常见词表（按名称解析到配置） */
  interface CatKw { catId: string; subId?: string; kind: LedgerKind; }
  const catKws: { kw: string; data: CatKw }[] = [];
  for (const c of cfg.categories) {
    catKws.push({ kw: c.name.toLowerCase(), data: { catId: c.id, kind: c.kind } });
    for (const s of c.subs) {
      catKws.push({ kw: s.name.toLowerCase(), data: { catId: c.id, subId: s.id, kind: c.kind } });
    }
  }
  for (const g of CATEGORY_ALIASES) {
    const cat = cfg.categories.find(c => c.name === g.cat || c.name.includes(g.cat));
    if (!cat) continue;
    const wantSub = g.sub;
    const sub = wantSub ? (cat.subs.find(s => s.name === wantSub) ?? cat.subs.find(s => s.name.includes(wantSub))) : undefined;
    catKws.push({ kw: g.kw, data: { catId: cat.id, subId: sub?.id, kind: cat.kind } });
  }
  const catHits: KwHit<CatKw>[] = [];
  for (const k of catKws) {
    const i = k.kw ? lower.indexOf(k.kw) : -1;
    if (i >= 0 && free(i, i + k.kw.length)) catHits.push({ s: i, e: i + k.kw.length, data: k.data });
  }
  const cat = pickHit(catHits);
  if (cat) {
    res.categoryId = cat.data.catId;
    res.subId = cat.data.subId;
    res.kind = cat.data.kind;
    take(cat.s, cat.e);
  }

  /* 7. 剩余文本全部进备注（只删机器缩写区间，掐掉首尾标点） */
  const ranges = hidden.slice().sort((a, b) => a[0] - b[0]);
  let buf = "";
  let pos = 0;
  for (const [s, e] of ranges) {
    if (s > pos) buf += raw.slice(pos, s);
    pos = Math.max(pos, e);
  }
  buf += raw.slice(pos);
  res.note = buf.replace(/\s+/g, " ").trim()
    .replace(/^[，,。.、;；：:！!？?\-—~]+/, "")
    .replace(/[，,。.、;；：:！!？?\-—~]+$/, "")
    .trim();
  return res;
}
