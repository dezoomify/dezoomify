# Privacy

Dezoomify assembles images on your device. It has no accounts, advertising,
analytics, or automatic crash reporting. Here is what each app accesses and
what can leave your device.

## What dezoomify does, in one paragraph

You provide an image page or description address. Dezoomify finds the tiles,
downloads them, and assembles them into an image you can save. Data normally travels from
the source site to your device; the website can use the project's helper proxy
when the source prevents direct access.

## Our promises

The website's direct fetches omit browser credentials. Display-only previews
use ordinary browser image requests. When direct access fails, the project's
helper proxy can fetch public description files, viewer pages, and image data.
The proxy receives the requested address and uses its own connection. It
receives neither browser cookies nor Authorization headers. The application's
proxy code does not log requested source addresses.

Desktop and CLI fetch from your device without using that helper. Recent-image
history, settings, cached tiles, and diagnostic reports stay on your device.
Clearing history does not delete saved images.

Dezoomify does not automatically send diagnostic reports. Open **Diagnostics**
to review the report. It can include full page and image addresses, query
parameters, settings, and error details. These may contain sign-in tokens or
other sensitive information.
Review the details before sharing a report. **Report a bug on GitHub** opens a
draft with diagnostics. Attach the full report if the draft asks for it.

## The browser extension

The extension examines a source page only after you click its toolbar button.
It reads a snapshot for that attempt, rather than watching unrelated browsing.
The dedicated job tab handles the download; a retry takes another snapshot.
Navigating the source page invalidates access to its old document.

### Cookies and private login information

Source-page requests can use that site's existing browser session to reach
images you are allowed to see. Cross-origin extension requests are
credential-free and require granted host permissions. The extension does not
transfer browser cookies or login credentials to the project server or desktop
app. Reports can still contain sensitive addresses; see
[extension data use](user/browser-extension.md#what-the-extension-does-with-your-data).

## Where to learn more

[User guides](user/README.md) explain each app.
