(() => {
  const observer = new MutationObserver(check);
  observer.observe(document.body, { attributes: true, childList: true, subtree: true });
  document.addEventListener("focusin", check);
  check();

  function check() {
    const input = document.querySelector("#dz-url-input");
    if (
      !input ||
      input !== document.activeElement ||
      input.disabled ||
      !input.getBoundingClientRect().width ||
      getComputedStyle(input).visibility !== "visible"
    )
      return;

    observer.disconnect();
    document.removeEventListener("focusin", check);
    window.__TAURI_INTERNALS__.invoke("plugin:event|emit", {
      event: "desktop-dev-address-ready",
    });
  }
})();
