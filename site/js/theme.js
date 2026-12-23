/* js/theme.js */

function applyTheme(theme) {
  metaColorSchemes = {
    light: "light",
    dark: "dark"
  };
  const systemTheme = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  theme = theme ? theme : systemTheme;
  const colorScheme = theme in metaColorSchemes ? metaColorSchemes[theme] : systemTheme;
  
  document.documentElement.setAttribute("data-theme", theme)
  document.querySelector('meta[name="color-scheme"]').content = colorScheme;
}

/**
 * setTheme(themeName) sets a custom theme when a non-empty string is passed.
 * If no value is provided, it unsets the custom theme so the system preference is used.
 * It always calls applyTheme() to update the UI.
 */
function setTheme(themeName) {
  if (themeName) {
    localStorage.setItem("theme", themeName);
  } else {
    localStorage.removeItem("theme");
  }
  applyTheme(localStorage.getItem("theme"));
  updateSystemThemeListener();
}

const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
let listenerAttached = false;
function updateSystemThemeListener() {
  const theme = localStorage.getItem("theme");
  if (theme) { // if theme is set by user, no need to watch system preferences for changes
    if (listenerAttached) {
      darkQuery.removeEventListener("change", updateSystemThemeListener);
      listenerAttached = false;
    }
  } else {
    if (!listenerAttached) {
      darkQuery.addEventListener("change", updateSystemThemeListener);
      listenerAttached = true;
    }
  }
}

applyTheme(localStorage.getItem("theme"));

// Inline QID/sqid/wikidata superscript visibility ('off' by default, 'sup' for subtle superscripts)
function applyInlineIdsMode(mode) {
  const m = mode === "sup" ? "sup" : "off";
  document.documentElement.setAttribute("data-inline-ids", m);
}
function setInlineIdsMode(mode) {
  const m = mode === "sup" ? "sup" : "off";
  try { localStorage.setItem("ueue.inlineIds", m); } catch {}
  applyInlineIdsMode(m);
}
applyInlineIdsMode(localStorage.getItem("ueue.inlineIds"));

// Separate toggle for sqid.toolforge.org links ('off' by default)
function applySqidMode(on) {
  document.documentElement.setAttribute("data-sqid", on ? "on" : "off");
}
function setSqidMode(on) {
  try { localStorage.setItem("ueue.sqid", on ? "1" : "0"); } catch {}
  applySqidMode(Boolean(on));
}
applySqidMode(localStorage.getItem("ueue.sqid") === "1");

// Synchronously mark entity pages and logged-in state before first paint so header/nav never flash
try {
  const firstSeg = location.pathname.split("/").filter(Boolean)[0] || "";
  if (new URLSearchParams(location.search).has("id") || /^(?:.+\.)?Q\d+$/i.test(firstSeg)) {
    document.documentElement.setAttribute("data-has-entity", "1");
  }
  if (localStorage.getItem("ueue.hasLogin") === "1") {
    document.documentElement.setAttribute("data-logged-in", "1");
  }
  const urlSize = new URLSearchParams(location.search).get("size");
  const prefSize = (urlSize === "s" || urlSize === "m" || urlSize === "l")
    ? urlSize
    : (localStorage.getItem("ueue.homeSize") || "");
  if (prefSize === "s" || prefSize === "m" || prefSize === "l") {
    document.documentElement.setAttribute("data-home-size", prefSize);
  }
} catch {}

// Ensure updateSystemThemeListener() is called at least once on load (e.g. if using system theme preference, watch it if it changes)
updateSystemThemeListener();

window.setTheme = setTheme;
window.setInlineIdsMode = setInlineIdsMode;
window.setSqidMode = setSqidMode;
