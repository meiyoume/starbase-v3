/**
 * 媒体库与搜盘失效状态 Store：观看历史（「继续观看」横排）、收藏 ID 集合、已知死链 shareId。
 */
import { decideResume, type HistoryEntry } from '../../shared/library';
import { bridge } from '../app/bridge';
import { createStore } from './create-store';
import { uiActions } from './ui-store';

export interface LibraryStoreState {
  readonly librarySeed: number;
  readonly favoriteIds: readonly string[];
  readonly resumeEntry: HistoryEntry | null;
  readonly resumeList: readonly HistoryEntry[];
  readonly panDead: readonly string[];
}

export const libraryStore = createStore<LibraryStoreState>({
  librarySeed: 0,
  favoriteIds: [],
  resumeEntry: null,
  resumeList: [],
  panDead: [],
});

export const libraryActions = {
  bumpLibrary(): void {
    libraryStore.setState((s) => ({ librarySeed: s.librarySeed + 1 }));
  },

  markPanDead(ids: readonly string[]): void {
    if (!ids.length) return;
    const prev = libraryStore.getState().panDead;
    const next = [...new Set([...prev, ...ids])];
    if (next.length === prev.length) return;
    libraryStore.setState({ panDead: next });
  },

  async refreshHistory(): Promise<void> {
    try {
      const list = await bridge().invoke('library:history');
      const alive = list.filter((h) => decideResume(h.currentTime, h.duration).action === 'resume').slice(0, 6);
      libraryStore.setState({ resumeList: alive, resumeEntry: alive[0] ?? null });
    } catch {
      libraryStore.setState({ resumeList: [], resumeEntry: null });
    }
  },

  async refreshFavorites(): Promise<void> {
    try {
      const list = await bridge().invoke('library:favorites');
      libraryStore.setState({ favoriteIds: list.map((f) => f.id) });
    } catch { /* 未启用时静默 */ }
  },

  removeResumeEntry(h: HistoryEntry): void {
    const prevList = libraryStore.getState().resumeList;
    const prevEntry = libraryStore.getState().resumeEntry;
    const nextList = prevList.filter((x) => x.id !== h.id);
    const nextEntry = prevEntry?.id === h.id ? (nextList[0] ?? null) : prevEntry;
    libraryStore.setState({ resumeList: nextList, resumeEntry: nextEntry });
    void bridge().invoke('library:removeHistory', h.id)
      .then((ok) => {
        if (!ok) {
          libraryStore.setState({ resumeList: prevList, resumeEntry: prevEntry });
        }
        uiActions.pushToast(ok ? `已移除「${h.title}」` : '删除失败，请稍后再试', ok ? 'info' : 'error');
        libraryActions.bumpLibrary();
      })
      .catch(() => {
        libraryStore.setState({ resumeList: prevList, resumeEntry: prevEntry });
        uiActions.pushToast('删除失败，请稍后再试', 'error');
        libraryActions.bumpLibrary();
      });
  },

  dismissResumeEntry(): void {
    const cur = libraryStore.getState().resumeEntry;
    if (!cur) return;
    libraryStore.setState({ resumeEntry: null });
    void bridge().invoke('library:removeHistory', cur.id)
      .then((removed) => {
        if (removed === false) {
          libraryStore.setState({ resumeEntry: cur });
          uiActions.pushToast('删除失败，请稍后再试', 'error');
        } else {
          uiActions.pushToast('已从「继续观看」移除');
        }
        libraryActions.bumpLibrary();
      })
      .catch(() => {
        libraryStore.setState({ resumeEntry: cur });
        libraryActions.bumpLibrary();
        uiActions.pushToast('删除失败，请稍后再试', 'error');
      });
  },
};
