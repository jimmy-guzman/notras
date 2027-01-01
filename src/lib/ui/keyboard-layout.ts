import { getKeyboardLayoutStore } from "@tanstack/react-hotkeys";

import { toast } from "@/components/ui/toast";
import { getKeyboardLayout } from "@/data/keyboard-layout";
import { disposeLater } from "@/lib/dispose-later";
import { events } from "@/server/adapters/bindings";

import { reasonOf } from "./failure";

async function readKeyboardLayout() {
  try {
    const layout = await getKeyboardLayout();

    getKeyboardLayoutStore().setState(() => layout);
  } catch (error) {
    toast.add({
      description: reasonOf(error),
      title: "could not read the keyboard layout",
      type: "error",
    });
  }
}

function readAgain() {
  void readKeyboardLayout();
}

async function readOnceSubscribed(subscription: Promise<() => void>) {
  try {
    await subscription;
  } catch (error) {
    toast.add({
      description: reasonOf(error),
      title: "could not receive keyboard layout changes",
      type: "error",
    });
  }

  await readKeyboardLayout();
}

/**
 * Labels chords bound to a key's position by what that key types on the
 * system's layout, which WebKit's missing Keyboard API leaves at the US key
 * cap. The layout is read again whenever the window regains focus or Rust
 * reports a switch. The first read waits for the subscription, since a switch
 * before it reaches no listener.
 *
 * @returns A function that stops reading.
 */
export function followKeyboardLayout(): () => void {
  const subscription = events.keyboardLayoutChanged.listen(readAgain);
  const stopListening = disposeLater(subscription);

  void readOnceSubscribed(subscription);

  globalThis.addEventListener("focus", readAgain);

  return () => {
    globalThis.removeEventListener("focus", readAgain);
    stopListening();
  };
}
