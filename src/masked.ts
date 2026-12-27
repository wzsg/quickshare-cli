import { emitKeypressEvents, type Key } from "node:readline";

// Read key events directly. On Windows a Backspace event can carry text,
// which must never become part of the password.
export function readMasked(
  message: string,
  input = process.stdin,
  output = process.stderr,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const raw = !!input.isRaw;
    const chars: string[] = [];
    const erase = () => {
      if (!chars.length) return;
      chars.pop();
      output.write("\b \b");
    };
    function finish(err?: Error) {
      input.off("keypress", press);
      input.off("end", cancel);
      input.off("error", cancel);
      input.pause();
      input.setRawMode(raw);
      output.write("\n");
      if (err) reject(err);
      else resolve(chars.join(""));
      chars.length = 0;
    }
    function cancel() {
      finish(new Error("已取消输入"));
    }
    function press(text: string | undefined, key: Key) {
      if (key.name === "return" || key.name === "enter") return finish();
      if (key.ctrl && ["c", "d"].includes(key.name ?? "")) return cancel();
      if (key.ctrl && key.name === "u") {
        while (chars.length) erase();
        return;
      }
      if (
        key.name === "backspace" ||
        key.name === "delete" ||
        text === "\b" ||
        text === "\x7f" ||
        (key.ctrl && key.name === "h")
      )
        return erase();
      if (!text || key.ctrl || key.meta || /[\x00-\x1f\x7f-\x9f]/u.test(text))
        return;
      for (const char of text) {
        chars.push(char);
        output.write("*");
      }
    }
    emitKeypressEvents(input);
    input.setRawMode(true);
    input.on("keypress", press);
    input.once("end", cancel);
    input.once("error", cancel);
    input.resume();
    output.write(message + "（退格删除，Ctrl+U 清空）: ");
  });
}
