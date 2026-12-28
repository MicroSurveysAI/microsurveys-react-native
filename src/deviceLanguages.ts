//
// deviceLanguages.ts
//
// The device's languages, most preferred first. On iOS that's the user's
// ordered list from Settings (`AppleLanguages`, which also reflects a per-app
// language chosen in Settings), so a second language the survey has gets
// picked when the first one isn't there. Elsewhere, and if the list can't be
// read, the one language `Intl` resolves to.
//

import { Platform, Settings } from "react-native";
import { deviceLanguages as intlLanguages } from "./core";

export function nativeDeviceLanguages(): string[] {
  if (Platform.OS === "ios") {
    try {
      const list: unknown = Settings?.get("AppleLanguages");
      if (Array.isArray(list)) {
        const tags = list.filter((t): t is string => typeof t === "string" && t.trim() !== "");
        if (tags.length > 0) return tags;
      }
    } catch {
      // Fall back to Intl below.
    }
  }
  return intlLanguages();
}
