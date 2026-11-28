import * as ExpoClipboard from 'expo-clipboard';

/*
 * Copy a decrypted message and wipe it from the system clipboard after 30 s, but only while the
 * clipboard still holds exactly what we copied (the user may have copied something else since).
 */
export const CLIPBOARD_CLEAR_MS = 30000;

export const createClipboardGuard = ({
  clipboard = ExpoClipboard,
  timers = { clearTimeout, setTimeout },
  delayMs = CLIPBOARD_CLEAR_MS,
} = {}) => {
  let timer = null;
  let copied = null;

  const cancel = () => {
    if (timer) {
      timers.clearTimeout(timer);
      timer = null;
    }
  };

  const wipeIfUnchanged = async () => {
    timer = null;
    const expected = copied;
    copied = null;

    if (expected === null) {
      return false;
    }

    try {
      const current = await clipboard.getStringAsync();

      if (current === expected) {
        await clipboard.setStringAsync('');

        return true;
      }
    } catch (error) {
      // clipboard unavailable (background / permission): nothing else to do
    }

    return false;
  };

  const copy = async (text) => {
    if (typeof text !== 'string' || !text) {
      return false;
    }

    cancel();
    await clipboard.setStringAsync(text);
    copied = text;
    timer = timers.setTimeout(() => {
      wipeIfUnchanged().catch(() => {});
    }, delayMs);

    return true;
  };

  const wipeNow = () => {
    cancel();

    return wipeIfUnchanged();
  };

  return { cancel, copy, wipeNow };
};

let shared = null;

export const copyMessageText = (text) => {
  if (!shared) {
    shared = createClipboardGuard();
  }

  return shared.copy(text);
};
