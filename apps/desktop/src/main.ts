import layoutUrl from "./desktop.css?url";
import themeUrl from "./theme.css?url";

// Document links let the startup logo paint while the app's styles load and
// work with the webview's development CSP.
function loadStylesheet(href: string): Promise<void> {
  return new Promise((resolve) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    link.addEventListener("load", () => resolve(), { once: true });
    link.addEventListener("error", () => resolve(), { once: true });
    document.head.append(link);
  });
}

const root = document.getElementById("root");
if (root) {
  const [{ createDesktopApplication }] = await Promise.all([
    import("./application.ts"),
    loadStylesheet(themeUrl),
    loadStylesheet(layoutUrl),
  ]);
  createDesktopApplication(root);
  document.getElementById("dz-startup")?.remove();
}
