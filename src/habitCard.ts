/**
 * habitCard.ts — 计划列表顶部的「打卡」组渲染
 *
 * 打卡已并入计划章节（不再是独立章节类型）：习惯数据仍在 habits 文件夹
 * （Daybook/habits/<习惯名>.md），本文件只负责把习惯渲染成任务列表最上面的
 * 一张组卡（组头「打卡」+ 计数 + 新建入口，组内每习惯一行）。
 * 行渲染与交互从原独立习惯章节（JournalView.renderHabitsTab）原样移植：
 * 左区点击开详情（热力图 + 趋势），右侧打卡按钮（单次/多次/上下班），
 * ⋯ 菜单（跳过 / 备注 / 清空 / 归档 / 编辑 / 删除）。
 * 归档习惯不在默认列表展示（打卡组恒只显示调用方按筛选过滤后的习惯）。
 */

import { Menu, Notice, moment, setIcon } from "obsidian";
import type { App } from "obsidian";
import type DaybookPlugin from "./main";
import {
  checkinHabit,
  clearDayCheckins,
  createHabitFile,
  dayCheckins,
  daySkipped,
  deleteHabitFile,
  isExecuteDay,
  lastOpenShift,
  removeSkip,
  setCheckinNote,
  skipDay,
  updateHabitConfig,
  type HabitConfig,
  type HabitData,
} from "./habitManager";
import { CheckinTimeModal, HabitDetailModal, HabitEditModal, HabitNoteModal, makeActivatable } from "./JournalView";

const WEEKDAY_CN = ["一", "二", "三", "四", "五", "六", "日"];
/** 未归档习惯数量上限（与原独立习惯章节一致） */
const MAX_HABITS = 8;

export interface HabitCardContext {
  app: App;
  plugin: DaybookPlugin;
  /** 渲染时刻的今天（动作前由行内过天保护现取，跨天时回调 onRefresh 重绘） */
  today: string;
  /** 全量习惯数据（含已归档；行内取打卡记录用） */
  data: HabitData[];
  /** 要展示的习惯（调用方已按筛选与归档态过滤） */
  habits: HabitConfig[];
  /** 数据变化后重载并重绘整个列表 */
  onRefresh: () => void;
  /** 危险操作确认弹窗（TodayPanel 提供 ConfirmModal，避免循环依赖） */
  confirm: (title: string, message: string, confirmText: string, onConfirm: () => void) => void;
}

/** 「打卡」组卡：组头（标题 + 计数 + 「+」新建）+ 习惯行列表 */
export function renderHabitGroupCard(parent: HTMLElement, ctx: HabitCardContext): void {
  const card = parent.createDiv({ cls: "db-entry db-plan-group-card db-habit-group-card" });
  const head = card.createDiv({ cls: "db-plan-group-head" });
  head.createSpan({ cls: "db-plan-group-label", text: "⏱ 打卡" });
  head.createSpan({ cls: "db-plan-group-count", text: String(ctx.habits.length) });

  const addBtn = makeActivatable(head.createDiv({
    cls: "db-habit-group-add",
    attr: { "aria-label": "新建打卡", title: "新建打卡" },
  }), "新建打卡");
  setIcon(addBtn, "plus");
  addBtn.addEventListener("click", () => {
    if (ctx.data.filter(d => !d.config.archived).length >= MAX_HABITS) {
      new Notice(`最多添加 ${MAX_HABITS} 个打卡`);
      return;
    }
    new HabitEditModal(ctx.app, null, async (draft) => {
      try {
        await createHabitFile(ctx.app, ctx.plugin.settings, draft);
      } catch (e) {
        new Notice("创建打卡失败，请检查日记目录设置");
        return;
      }
      ctx.onRefresh();
    }).open();
  });

  const list = card.createDiv({ cls: "db-entry-todo-list db-habit-group-list" });
  ctx.habits.forEach(habit => renderHabitRow(list, ctx, habit));
}

/** 下个执行日的友好描述（休息日提示用） */
function nextExecuteLabel(habit: HabitConfig): string {
  for (let i = 1; i <= 7; i++) {
    const d = moment().add(i, "days");
    if (isExecuteDay(habit, d.format("YYYY-MM-DD"))) {
      return i === 1 ? "明天（周" + WEEKDAY_CN[d.isoWeekday() - 1] + "）"
        : `周${WEEKDAY_CN[d.isoWeekday() - 1]}`;
    }
  }
  return "下个执行日";
}

/** 单个习惯行：左区信息（点击开详情）+ 打卡按钮 + ⋯ 菜单 */
export function renderHabitRow(list: HTMLElement, ctx: HabitCardContext, habit: HabitConfig): void {
  const { app, plugin } = ctx;
  const todayStr = ctx.today;
  /** 跨天保护：动作发生的那一刻现取"今天"，视图开过夜时避免把打卡写到昨天 */
  const nowToday = () => moment().format("YYYY-MM-DD");

  const rows = ctx.data.find(d => d.config.id === habit.id)?.rows ?? [];
  const target = Math.max(1, habit.timesPerDay || 1);
  const times = dayCheckins(rows, habit.id, todayStr);
  const count = times.length;
  const done = count >= target;
  const skipped = daySkipped(rows, habit.id, todayStr);
  const resting = !isExecuteDay(habit, todayStr);
  const todayRows = rows.filter(r => r.habitId === habit.id && r.date === todayStr);
  const note = todayRows[todayRows.length - 1]?.note;
  // 上下班型：当前班次状态（进行中 / 未打上班卡 / 已下班），跨天班次特别标注
  const openShift = habit.attendance ? lastOpenShift(rows, habit.id) : null;
  const attendanceStatus = openShift
    ? (openShift.inDate === todayStr
      ? `上班中 ${openShift.inTime} · 今日 ${count}/${target}`
      : `${openShift.inDate.slice(5)} ${openShift.inTime} 班次进行中`)
    : done
      ? `已下班 · 今日 ${count}/${target}`
      : `未打上班卡 · 今日 ${count}/${target}`;

  const card = list.createDiv({
    cls: `db-habit-row${done ? " checked" : ""}${skipped ? " skipped" : ""}${resting ? " rest-day" : ""}`,
  });
  card.style.setProperty("--habit-color", habit.color);

  // 左侧信息区：点击打开习惯详情（热力图 + 趋势）
  const left = makeActivatable(card.createDiv({ cls: "db-habit-row-left" }), `查看 ${habit.name} 的打卡详情`);
  left.createDiv({ cls: "db-habit-row-icon", text: habit.icon });
  const nameWrap = left.createDiv({ cls: "db-habit-row-name-wrap" });
  nameWrap.createSpan({ cls: "db-habit-row-name", text: habit.name });
  nameWrap.createSpan({
    cls: "db-habit-row-target",
    text: resting
      ? `今日休息 · ${(habit.executeDays ?? []).map(d => "周" + WEEKDAY_CN[d - 1]).join("/")}执行`
      : habit.attendance
        ? attendanceStatus
        : target > 1
          ? `每日 ${target} 次 · 今日 ${count}/${target}`
          : `每日 1 次 · ${done ? "已打卡" : skipped ? "今日跳过" : "未打卡"}`,
  });
  left.addEventListener("click", () => {
    new HabitDetailModal(app, plugin, habit, ctx.onRefresh).open();
  });

  // 打卡按钮：休息日提示；单次=圆圈切换，多次=+1 计数
  const check = makeActivatable(card.createDiv({
    cls: `db-habit-check${done ? " done" : ""}`,
    attr: { "aria-label": resting ? `${habit.name} 今日休息` : target === 1 ? (done ? "取消今日打卡" : "今日打卡") : `为 ${habit.name} 再打一次卡` },
  }));
  if (target === 1) {
    check.createSpan({ cls: "db-habit-check-dot" });
  } else {
    check.createSpan({ cls: "db-habit-check-plus", text: "+1" });
    check.createSpan({ cls: "db-habit-check-count", text: `${count}/${target}` });
  }
  check.addEventListener("click", async () => {
    // 过天检测：界面还停在昨天时，整页按新的一天重渲染（旧计数不可信，不执行动作）
    if (nowToday() !== todayStr) {
      ctx.onRefresh();
      new Notice("ℹ️ 已跨入新的一天，界面已按今天刷新");
      return;
    }
    if (resting) {
      new Notice(`🌙 ${habit.name} 今日休息，下个执行日是${nextExecuteLabel(habit)}`);
      return;
    }
    try {
      if (target === 1 && done) {
        await clearDayCheckins(app, habit, todayStr);
        new Notice("↩️ 已取消今日打卡");
        ctx.onRefresh();
      } else if (habit.attendance) {
        // 上下班型：先选班次角色与时刻（默认按顺序推断 / 常用时间一键），再落记录
        new CheckinTimeModal(app, habit, todayStr, rows, async (t, role) => {
          if (count + 1 >= target) plugin.feedback.notify();
          const time = await checkinHabit(app, habit, nowToday(), t, role);
          const n = count + 1;
          new Notice(n >= target
            ? `✅ ${habit.name} ${time} · 今日已达标（${n}/${target}）`
            : `✅ ${habit.name} ${time}（${n}/${target}）`);
          ctx.onRefresh();
        }).open();
      } else {
        // 手势内先给反馈：多次打卡只在补满当日目标（含超出）时响
        if (count + 1 >= target) plugin.feedback.notify();
        const t = await checkinHabit(app, habit, todayStr);
        const n = count + 1;
        new Notice(n >= target
          ? `✅ ${habit.name} ${t} · 今日已达标（${n}/${target}）`
          : `✅ ${habit.name} ${t}（${n}/${target}）`);
        ctx.onRefresh();
      }
    } catch (e) {
      new Notice("打卡失败，请检查日记目录设置");
    }
  });

  // ⋯ 菜单：跳过 / 备注 / 清空 / 归档 / 编辑 / 删除
  const more = makeActivatable(card.createDiv({
    cls: `db-habit-more${note ? " has-note" : ""}`,
    attr: { "aria-label": `${habit.name} 更多操作` },
  }), "更多操作");
  setIcon(more, "more-horizontal");
  more.addEventListener("click", (e: MouseEvent) => {
    e.stopPropagation();
    // 过天检测：菜单里的"今天"操作（跳过/备注/清空）都按渲染日期执行，过天先重渲染
    if (nowToday() !== todayStr) {
      ctx.onRefresh();
      new Notice("ℹ️ 已跨入新的一天，界面已按今天刷新");
      return;
    }
    const menu = new Menu();
    if (!resting) {
      if (skipped) {
        menu.addItem(mi => mi.setIcon("undo-2").setTitle("取消跳过").onClick(async () => {
          await removeSkip(app, habit, todayStr);
          ctx.onRefresh();
        }));
      } else {
        menu.addItem(mi => mi.setIcon("skip-forward").setTitle("跳过今天（不中断连续）").onClick(async () => {
          await skipDay(app, habit, todayStr);
          new Notice("🚫 今日已跳过（不计入连续）");
          ctx.onRefresh();
        }));
      }
    }
    menu.addItem(mi => mi.setIcon("pencil").setTitle(note ? `修改备注：${note}` : "添加今日备注").onClick(() => {
      new HabitNoteModal(app, habit, todayStr, note ?? "", async (noteText) => {
        await setCheckinNote(app, habit, todayStr, noteText);
        ctx.onRefresh();
      }).open();
    }));
    if (count > 0) {
      menu.addItem(mi => mi.setIcon("eraser").setTitle("清空今日打卡").onClick(async () => {
        await clearDayCheckins(app, habit, todayStr);
        ctx.onRefresh();
      }));
    }
    menu.addItem(mi => mi
      .setIcon(habit.archived ? "archive-restore" : "archive")
      .setTitle(habit.archived ? "取消归档（恢复每日展示）" : "归档打卡（不再每日展示）")
      .onClick(async () => {
        const toArchived = !habit.archived;
        try {
          await updateHabitConfig(app, habit, { archived: toArchived });
        } catch (err) {
          new Notice("操作失败，请检查日记目录设置");
          return;
        }
        new Notice(toArchived
          ? `↩️ ${habit.name} 已取消归档`
          : `📦 ${habit.name} 已归档，可在筛选「已归档」中查看`);
        ctx.onRefresh();
      }));
    menu.addItem(mi => mi.setIcon("sliders-horizontal").setTitle("编辑打卡").onClick(() => {
      new HabitEditModal(app, habit, async (draft) => {
        try {
          await updateHabitConfig(app, habit, draft);
        } catch (err) {
          new Notice("保存失败");
          return;
        }
        ctx.onRefresh();
      }).open();
    }));
    menu.addItem(mi => mi.setIcon("trash-2").setTitle("删除打卡").onClick(() => {
      ctx.confirm("删除打卡",
        `确定删除「${habit.icon} ${habit.name}」吗？打卡文件将移入回收站。`,
        "删除", () => {
          void deleteHabitFile(app, habit).then(ctx.onRefresh).catch(() => new Notice("删除失败"));
        });
    }));
    menu.showAtMouseEvent(e);
  });
}
