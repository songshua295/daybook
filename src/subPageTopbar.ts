/**
 * subPageTopbar.ts — 二级页顶栏共用件（样式与交互规范见 .qoder/rules/subpage-topbar.md）
 *
 * 「⌄ 收起」按钮：左上角、chevron-down 图标，与任务详情同款几何与反馈
 * （.db-sub-head-btn：34×34 / 手机 40×40，hover / 触屏按压只变背景色）。
 * 点击只触发调用方传入的出口——退出逻辑各页自持（直接关闭 / 询问保存 /
 * popstate 哨兵回收），安卓返回键行为不受影响。
 * 手机端章节顶栏由 JournalView.syncTopbarForSubpage 统一收起，二级页顶栏
 * 借 --db-sub-top-inset 贴到状态栏正下方（应用最上面）。
 */
import { setIcon } from "obsidian";

/** 在 parent 里创建统一的「⌄ 收起」按钮，返回元素（供键盘隐藏等局部逻辑继续挂类） */
export function createSubBackBtn(parent: HTMLElement, ariaLabel: string, onBack: () => void): HTMLElement {
  const back = parent.createDiv({
    cls: "db-sub-head-btn",
    attr: { role: "button", tabindex: "0", "aria-label": ariaLabel },
  });
  setIcon(back, "chevron-down");
  back.addEventListener("click", onBack);
  return back;
}
