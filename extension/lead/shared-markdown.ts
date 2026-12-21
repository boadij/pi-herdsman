import { getSelectListTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, Editor, Text } from "@earendil-works/pi-tui";

export async function editSharedMarkdown(
  ctx: ExtensionContext,
  title: string,
  original: string,
): Promise<string | undefined> {
  const edited = await ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
    const editor = new Editor(tui, {
      borderColor: (text) => theme.fg("borderMuted", text),
      selectList: getSelectListTheme(),
    });
    editor.setText(original);
    const initial = editor.getExpandedText();
    const frame = new Container();
    frame.addChild(new Text(theme.fg("accent", title), 0, 0));
    frame.addChild(editor);
    const hint = (key: Parameters<typeof keys.getKeys>[0]) => keys.getKeys(key).join("/");
    const hints = [
      `${hint("tui.input.submit")} save`,
      `${hint("tui.select.cancel")} cancel`,
      `${hint("tui.input.newLine")} newline`,
    ];
    frame.addChild(new Text(theme.fg("dim", hints.join(" · ")), 0, 0));
    return {
      get focused() {
        return editor.focused;
      },
      set focused(value: boolean) {
        editor.focused = value;
      },
      render: (width) => frame.render(width),
      invalidate: () => frame.invalidate(),
      handleInput(data: string) {
        if (keys.matches(data, "tui.select.cancel")) return done(undefined);
        // Native submit trims whitespace and clears the paste expansion table.
        if (data !== "\n" && keys.matches(data, "tui.input.submit")) {
          const text = editor.getExpandedText();
          return done(text === initial ? original : text);
        }
        editor.handleInput(data);
      },
    };
  });
  if (edited === undefined || edited === original) return edited;

  const crlf = original.includes("\r\n") && !/\r(?!\n)|(?<!\r)\n/.test(original);
  if (original.includes("\t") || (!crlf && original.includes("\r"))) {
    const confirmed = await ctx.ui.confirm(
      "Normalize Markdown formatting?",
      "Saving expands tabs to four spaces and converts mixed or bare CR line endings to LF.",
    );
    if (!confirmed) return undefined;
  }
  return crlf ? edited.replaceAll("\n", "\r\n") : edited;
}
