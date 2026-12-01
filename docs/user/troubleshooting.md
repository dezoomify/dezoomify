# troubleshooting

# Troubleshooting

Find the symptom below and try its next step.

## No image found

Use the address of the page showing the image. Try the
[extension](./browser-extension.md) after the viewer has loaded.
If it still can’t find the image, use the GitHub link on the failure screen
or [find the description address](./finding-the-image-address.md) manually.

## Forbidden or unauthorized errors

If the page requires sign-in, use the extension while signed in. Desktop
cannot reuse your browser login, and copying an address alone does not transfer
that access.

Some servers require the viewer page as the request's referrer. In desktop,
set that request header; on CLI use
`-H "Referer: https://the-site.example/viewer"`. If the site's own viewer also
fails, resolve access there first. Never share passwords, cookies, or sessions.

## The image appears blank, or the browser slows to a halt

Use [desktop](../../apps/desktop/desktop-app.md) for images beyond browser
limits, or CLI `--max-width` for a smaller copy. The extension has the same
image-size limits as the website.

## The image is visible but the browser cannot save it

The browser may display an image too large to encode, or the site may permit
display without readable pixels. Try desktop; for source-session access, try
the extension. Dezoomify labels display-only output rather than claiming it saved.

## The save stopped partway

Temporary tile failures retry automatically. If those retries are exhausted,
the website, extension, and desktop pause and offer **Retry once more** or
**Cancel**. Retrying keeps successfully downloaded tiles. The job waits for your
answer; it does not automatically save an incomplete image. Permanent tile
failures stop the job without saving. CLI stops when its retry budget is exhausted;
increase `--retries` for transient failures or restart using cached tiles.

For native downloads, repeat the job to reuse cached tiles; see
[resuming](../../apps/desktop/desktop-app.md#resuming-an-interrupted-save).
If the source image changed, remove its cached tiles before retrying. Browser
jobs do not use that native disk cache; reloading stops the current run.

## The output name is rejected

See [CLI output options](./command-line.md#useful-options) for supported
extensions. An extensionless path creates an IIIF folder.
JPEG and AVIF are limited to 65,535 pixels per side and WebP to 16,383. Use PNG, TIFF,
ZIF, or IIIF for larger dimensions. Choose an unused IIIF destination;
`--overwrite` does not replace an existing directory.

## The site only works without encryption

Browsers block insecure resources from secure pages. Try desktop, which can
fetch the source site's ordinary HTTP resources.

## The site limited requests for that image

Wait before retrying. On CLI, reduce concurrency or increase pacing with the
options in `dezoomify --help`. Changing apps does not remove the site's limit.

## Still stuck?

Use the GitHub link on the failure screen or beside **Diagnostics**.
Copy or save the full report from **Diagnostics** if the draft asks for it.
Add a screenshot if it helps explain what happened.

If an image worked in the [archived Dezoomify website](https://dezoomify-legacy.ophir.dev/),
mention that in your report.

## Next steps

- [Find the image address](./finding-the-image-address.md)
- [Supported formats](./supported-formats.md)
