/**
 * aiView.ts — AI 助手独立面板（ItemView）
 *
 * 可停靠右侧边栏，也能用命令在主区标签打开：与页内 AI 页共用 AiChatPage 与
 * 写入历史（Daybook/ai/history.json），两边随时切换不丢上下文。
 * 入口与设置的关系（详见 README「AI 助手」）：
 *   设置「AI 助手在右侧栏打开」生效（桌面端）时，章节顶栏「···」→ AI 助手 打开本面板；
 *   命令「切换 AI 助手侧栏面板」始终直接开 / 收本面板，不受该设置影响。
 */
import { ItemView, WorkspaceLeaf } from "obsidian";
import type DaybookPlugin from "./main";
import { AiChatPage } from "./aiPage";

export const VIEW_TYPE_AI = "daybook-ai-view";

export class DaybookAiView extends ItemView {
  private page: AiChatPage | null = null;
  /** 写入后的日记视图重建防抖：一批确认可能连续写多个文件，合一次重建 */
  private rebuildTimer: number | null = null;

  constructor(leaf: WorkspaceLeaf, private plugin: DaybookPlugin) {
    super(leaf);
  }

  getViewType(): string { return VIEW_TYPE_AI; }
  getDisplayText(): string { return "AI 助手"; }
  getIcon(): string { return "sparkles"; }

  async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass("db-ai-view");
    const host = this.contentEl.createDiv();
    this.page = new AiChatPage(
      this.app,
      this.plugin,
      host,
      this.containerEl,
      /* 面板里的「返回」= 收起面板（页内语义是回到日记，独立面板没有日记可回） */
      () => this.leaf.detach(),
      () => this.queueJournalRebuild(),
    );
    await this.page.open();
  }

  async onClose(): Promise<void> {
    this.page?.destroy();
    this.page = null;
    if (this.rebuildTimer !== null) {
      activeWindow.clearTimeout(this.rebuildTimer);
      this.rebuildTimer = null;
    }
    this.contentEl.empty();
  }

  /** AI 写入落盘后刷新日记视图（与页内「关 AI 页后整页重建」同一效果，防抖合并批量写入） */
  private queueJournalRebuild(): void {
    if (this.rebuildTimer !== null) return;
    this.rebuildTimer = activeWindow.setTimeout(() => {
      this.rebuildTimer = null;
      this.plugin.getJournalView()?.buildUI();
    }, 400);
  }
}
