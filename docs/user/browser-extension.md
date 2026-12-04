# browser-extension

# Browser extension

Use the extension to find an image behind a viewer or save from a page where
you are signed in. For images beyond browser size limits, use the
[desktop app](../../apps/desktop/desktop-app.md).

## Install

Install from the [Chrome Web Store](https://chromewebstore.google.com/detail/dezoomify/iapjjopjejpelnfdonefbffahmcndfbm)
(Chrome, Edge, Brave, and other Chromium browsers) or
[Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/dezoomify/)
(Firefox for desktop and Android). On desktop, pin Dezoomify through the browser's
extension menu if its icon is hidden.

## Save an image

1. Open the image's viewing page, sign in if needed, and let the viewer load.
   Zoom in once to ensure its image resources have loaded before starting.
2. Click Dezoomify in the browser toolbar. A dedicated job tab opens and starts
   automatically. On Firefox for Android, open **⋮ → Extensions → Dezoomify**
   from the viewing page. The source page is not reloaded.
3. If the job asks for access to another site hosting the viewer, image, or tiles, approve
   that visible request to continue.
4. On Firefox for Android, tap **Save image now** when the image is ready, then
   look in Firefox’s **Downloads** menu. On desktop, leave the job tab open until
   the browser confirms saving. Then choose **Open image** or **Show in folder**.

The extension selects the largest image and resolution that fit in a browser
tab. If it saves a smaller resolution, it shows both sizes and offers the desktop
app for full resolution.
To choose a specific image or level, use the [CLI](./command-line.md).

Clicking the toolbar button again focuses the existing job tab and cancels an
active job. Closing the job tab also stops it, including an unfinished save.
Source-page navigation ends access to the old document; a job can continue only
with discovered data it can fetch without that document's session.

## Tiled or static?

Use the browser's normal **Save image as** when it already gives you the complete
artwork. Use Dezoomify when zooming stays sharp and the viewer loads tiles.

On desktop, if tiled discovery finds no source, the extension can download a large image
already loaded on the page directly from its URL. The site may offer a
larger version. Page-created blob URLs are not supported by this fallback.
If no large image is loaded, it can also use an unambiguous image download link.
If the result is not what you wanted, open **Diagnostics** to report
it with the original discovery diagnostics.

If Dezoomify cannot find the original but can capture the viewer's rendering,
check the preview and dimensions before choosing **Save rendered canvas**.
The PNG may show only part of the original.

## If something goes wrong

If automatic retries are exhausted, **Retry once more** continues the existing
job and retains downloaded tiles; **Cancel** stops it without saving an incomplete
image. After a failed job, **Try again** reads the same source document again
and restarts the attempt. For a different image or a navigated source page, click
the toolbar button on that page. Follow [troubleshooting](./troubleshooting.md)
for other errors or a visible image that cannot be saved.

If an embedded viewer still cannot be found after granting access, open its frame
in a new tab using the browser's context menu, then click Dezoomify there. A frame
that redirects to another site can hide its final address from the parent page.

## What the extension does with your data

The extension examines only the source page you select, after your click. It
can use that site's browser session, but does not transfer login credentials
to the project server or desktop app.

**Diagnostics** includes full page and image addresses. They may
contain sensitive information, especially on signed-in sites. Review them before
sharing; reports are not automatically sanitized.

## Next steps

- [Find an image address manually](./finding-the-image-address.md)
- [Use desktop for very large images](../../apps/desktop/desktop-app.md)
