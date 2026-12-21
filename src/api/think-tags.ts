const OPEN = "<think>";
const CLOSE = "</think>";

export type ThinkSplit = { feed: (delta: string) => void; end: () => void; thinking: () => string; text: () => string };

function heldBack(text: string, tag: string): number {
  for (let size = Math.min(tag.length - 1, text.length); size > 0; size--) if (tag.startsWith(text.slice(-size))) return size;
  return 0;
}

export function thinkSplit(enabled: boolean, onText: (text: string) => void): ThinkSplit {
  let thinking = "", text = "", pending = "", inside = false, opened = false;
  const emit = (part: string): void => {
    if (part === "") return;
    if (inside) { thinking += part; return; }
    text += part;
    onText(part);
  };
  return {
    feed(delta) {
      if (!enabled) { emit(delta); return; }
      let rest = pending + delta;
      pending = "";
      for (;;) {
        const tag = inside ? CLOSE : OPEN;
        const at = rest.indexOf(tag);
        if (at < 0) {
          const hold = heldBack(rest, tag);
          emit(rest.slice(0, rest.length - hold));
          pending = rest.slice(rest.length - hold);
          return;
        }
        emit(rest.slice(0, at));
        opened = true;
        inside = !inside;
        rest = rest.slice(at + tag.length);
      }
    },
    end() {
      emit(pending);
      pending = "";
      const orphan = text.indexOf(CLOSE);
      if (enabled && !opened && orphan >= 0) {
        thinking = text.slice(0, orphan);
        text = text.slice(orphan + CLOSE.length);
      }
    },
    thinking: () => thinking.trim(),
    text: () => thinking.trim() === "" ? text : text.replace(/^\s+/, ""),
  };
}
