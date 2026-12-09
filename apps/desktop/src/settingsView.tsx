import { getDictionary, getLocale, type I18nKey, t } from "@dezoomify/shared-ui";
import { outputOptions } from "@dezoomify/wasm-bindings/codecs";
import type { ReactElement, ReactNode } from "react";
import { useEffect, useId, useRef } from "react";
import type { DesktopSettings, NetworkProfile, RequestHeader } from "./settings.ts";
import { NETWORK_PACING, NETWORK_PROFILES, pickDirectory } from "./settings.ts";

export interface SettingsPanel {
  topic?: "folder" | "format" | "size" | "network";
}

interface Props {
  settings: DesktopSettings;
  error: string | null;
  panel: SettingsPanel | null;
  showQuickOptions?: boolean;
  onChange(settings: DesktopSettings): void;
  onPanelChange(panel: SettingsPanel | null): void;
  onReset(): void;
}

function formatChoices(): Array<{ value: DesktopSettings["output_format"]; label: string }> {
  return outputOptions.map((option) => ({
    value: option.format,
    label: option.label_key ? t(option.label_key as I18nKey) : option.name,
  }));
}

const sizes = [
  { label: "Full HD", width: 1920, height: 1080 },
  { label: "QHD", width: 2560, height: 1440 },
  { label: "4K", width: 3840, height: 2160 },
  { label: "8K", width: 7680, height: 4320 },
  { label: "16K", width: 15360, height: 8640 },
  { label: "32K", width: 30720, height: 17280 },
  { label: "64K", width: 61440, height: 34560 },
];
type SizePreset = string;

function optionFor(format: DesktopSettings["output_format"]) {
  const option = outputOptions.find((option) => option.format === format);
  if (!option) throw new Error(`Unregistered output format: ${format}`);
  return option;
}

function formatLimit(format: DesktopSettings["output_format"]): number {
  return optionFor(format).max_side ?? 1_000_000;
}

function exceedsFormatLimit(settings: DesktopSettings, patch: Partial<DesktopSettings>): boolean {
  return (
    ("output_format" in patch || "max_width" in patch || "max_height" in patch) &&
    Math.max(settings.max_width ?? 0, settings.max_height ?? 0) >
      formatLimit(settings.output_format)
  );
}

function formatDescription(format: DesktopSettings["output_format"]): string {
  const option = optionFor(format);
  const name = format.replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase());
  const key = `desktop.quick.format.${name}` as I18nKey;
  return key in getDictionary(getLocale())
    ? t(key, {
        maxSide: new Intl.NumberFormat(getLocale()).format(option.description_max_side ?? 0),
      })
    : t("desktop.quick.format.generic", { format: option.name });
}

function estimateSize(width: number, height: number, settings: DesktopSettings): string {
  const option = optionFor(settings.output_format);
  const compression = Math.round(Math.max(0, Math.min(100, settings.compression)));
  const bytesPerPixel = option.compression_estimates[compression];
  const pixels = width * height;
  const bytes = pixels * bytesPerPixel * 1.1;
  const step = 10 ** (Math.floor(Math.log10(bytes)) - 1);
  const rounded = Math.max(1, Math.ceil(bytes / step) * step);
  const unit =
    rounded < 1_000
      ? { name: "byte", bytes: 1 }
      : rounded < 1_000_000
        ? { name: "kilobyte", bytes: 1_000 }
        : { name: "megabyte", bytes: 1_000_000 };
  return t("desktop.quick.sizeEstimate", {
    size: new Intl.NumberFormat(getLocale(), {
      style: "unit",
      unit: unit.name,
      unitDisplay: "short",
      maximumSignificantDigits: 2,
    }).format(rounded / unit.bytes),
  });
}

function sizePresetFor(settings: DesktopSettings): SizePreset {
  if (settings.max_width === null && settings.max_height === null) return "full";
  const preset = sizes.find(
    (size) => size.width === settings.max_width && size.height === settings.max_height,
  );
  if (preset) return String(preset.width);
  return "custom";
}

function presetDimensions(preset: SizePreset) {
  if (preset === "full") return { max_width: null, max_height: null };
  const size = sizes.find((option) => String(option.width) === preset);
  return size ? { max_width: size.width, max_height: size.height } : null;
}

function folderName(path: string | null): string {
  if (!path) return t("desktop.quick.askEachTime");
  return path.split(/[\\/]/).filter(Boolean).pop() ?? t("desktop.quick.chosenFolder");
}

function QuickChoice({
  label,
  value,
  choices,
  onChange,
  children,
}: {
  label: string;
  value: string;
  choices: Array<{ value: string; label: string; hint: string; disabled?: boolean }>;
  onChange(value: string, opener: HTMLElement): void;
  children?: ReactNode;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  const selected = choices.find((choice) => choice.value === value) ?? choices[0];
  useEffect(() => {
    const dropdown = ref.current;
    if (!dropdown) return;
    const document = dropdown.ownerDocument;
    const closeOutside = (event: Event) => {
      if (!dropdown.contains(event.target as Node)) dropdown.open = false;
    };
    // WebKit may blur the summary without focusing a clicked menu button.
    // Wait for an outside interaction instead of hiding that button before click.
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("focusin", closeOutside);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("focusin", closeOutside);
    };
  }, []);
  return (
    <details
      className="dz-quick-choice"
      ref={ref}
      onKeyDown={(event) => {
        if (event.key === "Escape" && ref.current) {
          ref.current.open = false;
          ref.current.querySelector("summary")?.focus();
        }
      }}
    >
      <summary className="dz-control-group-action" aria-label={`${label}: ${selected.label}`}>
        <span className="dz-choice-selected">{selected.label}</span>
        <span className="dz-control-group-caret" aria-hidden="true">
          ▾
        </span>
      </summary>
      <fieldset className="dz-menu dz-quick-menu" aria-label={label}>
        {children}
        {choices.map((choice) => (
          <button
            key={choice.value}
            type="button"
            className="dz-menu-action"
            disabled={choice.disabled}
            aria-pressed={value === choice.value}
            onClick={(event) => {
              onChange(choice.value, ref.current?.querySelector("summary") ?? event.currentTarget);
              if (ref.current) {
                ref.current.open = false;
                ref.current.querySelector("summary")?.focus();
              }
            }}
          >
            <span>{choice.label}</span>
            <span className="dz-choice-hint">{choice.hint}</span>
          </button>
        ))}
      </fieldset>
    </details>
  );
}

function QuickOption({
  label,
  onInfo,
  children,
}: {
  label: string;
  onInfo(opener: HTMLElement): void;
  children: ReactNode;
}) {
  return (
    <div className="dz-control-group dz-quick-option">
      <span className="dz-quick-label">
        {label}
        <button
          type="button"
          className="dz-btn-ghost dz-btn-icon dz-btn-icon--compact"
          aria-label={`${label}: ${t("desktop.quick.info")}`}
          onClick={(event) => onInfo(event.currentTarget)}
        >
          <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
            <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" />
            <path d="M8 7v4M8 4.5v.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
          </svg>
        </button>
      </span>
      {children}
    </div>
  );
}

function PreferenceRow({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <div className="dz-preference-row">
      <div>
        <strong>{title}</strong>
        <span>{description}</span>
      </div>
      {children}
    </div>
  );
}

/** Desktop job preferences: the quick strip plus the advanced settings dialog. */
export function DesktopSettingsView({
  settings,
  error,
  panel,
  showQuickOptions = true,
  onChange,
  onPanelChange,
  onReset,
}: Props): ReactElement {
  const formats = formatChoices();
  const help = panel?.topic;
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog) syncDialog(dialog, panel);
  }, [panel]);

  function openDialog(opener: HTMLElement, topic?: SettingsPanel["topic"]) {
    opener.focus({ preventScroll: true });
    onPanelChange({ topic });
  }

  function closeDialog() {
    if (dialogRef.current) syncDialog(dialogRef.current, null);
    onPanelChange(null);
  }

  // These caps select source levels, not resized output dimensions. The smallest
  // available level may exceed them; native encoding validates the actual canvas.
  // This guard only prevents combinations whose requested bounds already exceed
  // the encoder limit. Estimates assume those bounds and cannot guarantee a size.
  const commit = (patch: Partial<DesktopSettings>) => {
    const next = { ...settings, ...patch };
    if (!exceedsFormatLimit(next, patch)) onChange(next);
  };

  const chooseDirectory = async (key: "output_dir" | "cache_dir") => {
    const value = await pickDirectory(settings[key]);
    if (value) commit({ [key]: value });
  };

  const chooseSize = (preset: SizePreset, opener: HTMLElement) => {
    const dimensions = presetDimensions(preset);
    if (dimensions) commit(dimensions);
    else openDialog(opener);
  };

  return (
    <section
      id="dz-desktop-settings"
      className="dz-view-body dz-desktop-settings"
      aria-label="Job options"
    >
      <div className="dz-quick-options" hidden={!showQuickOptions}>
        <QuickOption
          label={t("desktop.quick.folder")}
          onInfo={(opener) => openDialog(opener, "folder")}
        >
          <button
            type="button"
            className="dz-control-group-action dz-quick-button"
            title={settings.output_dir ?? t("desktop.quick.chooseFolder")}
            onClick={() => void chooseDirectory("output_dir")}
          >
            {folderName(settings.output_dir)}
          </button>
        </QuickOption>

        <QuickOption
          label={t("desktop.quick.format")}
          onInfo={(opener) => openDialog(opener, "format")}
        >
          <QuickChoice
            label={t("desktop.quick.format")}
            value={settings.output_format}
            onChange={(value) =>
              commit({ output_format: value as DesktopSettings["output_format"] })
            }
            choices={formatOptions(settings)}
          />
        </QuickOption>

        <QuickOption
          label={t("desktop.quick.size")}
          onInfo={(opener) => openDialog(opener, "size")}
        >
          <QuickChoice
            label={t("desktop.quick.size")}
            value={sizePresetFor(settings)}
            onChange={chooseSize}
            choices={[
              {
                value: "full",
                label: t("desktop.quick.fullResolution"),
                hint: t("desktop.quick.source"),
              },
              ...sizes.map(({ label, width, height }) => ({
                value: String(width),
                label,
                hint: estimateSize(width, height, settings),
                disabled: Math.max(width, height) > formatLimit(settings.output_format),
              })),
              {
                value: "custom",
                label: t("desktop.quick.custom"),
                hint: t("desktop.quick.exact"),
              },
            ]}
          >
            <CompressionControl settings={settings} commit={commit} />
          </QuickChoice>
        </QuickOption>

        <QuickOption
          label={t("desktop.quick.network")}
          onInfo={(opener) => openDialog(opener, "network")}
        >
          <QuickChoice
            label={t("desktop.quick.network")}
            value={settings.network_profile}
            onChange={(value) => commit({ network_profile: value as NetworkProfile })}
            choices={NETWORK_PROFILES.map((profile) => ({
              value: profile,
              label: t(`desktop.quick.${profile}`),
              hint: t("desktop.quick.rate", { max: NETWORK_PACING[profile].max_rps }),
            }))}
          />
        </QuickOption>

        <button
          type="button"
          className="dz-btn-secondary dz-btn-icon dz-settings-more"
          aria-label={t("desktop.quick.more")}
          onClick={(event) => openDialog(event.currentTarget)}
        >
          <svg
            aria-hidden="true"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
          >
            <path d="M3 7h8m5 0h5M3 17h2m5 0h11" />
            <circle cx="13.5" cy="7" r="2.5" />
            <circle cx="7.5" cy="17" r="2.5" />
          </svg>
        </button>
      </div>

      <dialog
        ref={dialogRef}
        className="dz-settings-dialog dz-dialog-surface"
        aria-labelledby="dz-settings-dialog-title"
        onClose={() => onPanelChange(null)}
      >
        <header className="dz-settings-sheet-head">
          <h2 id="dz-settings-dialog-title">
            {help ? t(`desktop.quick.${help}`) : t("desktop.advanced.title")}
          </h2>
          <button
            type="button"
            className="dz-btn-secondary dz-settings-close"
            onClick={closeDialog}
          >
            {t("desktop.advanced.done")}
          </button>
        </header>
        <div className="dz-settings-sheet">
          {help ? (
            <div className="dz-settings-explanation">
              <p>{t(`desktop.quick.${help}Info`)}</p>
              {help === "format" ? (
                <dl>
                  {formats.map((format) => (
                    <div key={format.value}>
                      <dt>{format.label}</dt>
                      <dd>{formatDescription(format.value)}</dd>
                    </div>
                  ))}
                </dl>
              ) : null}
              {help === "size" ? (
                <table>
                  <thead>
                    <tr>
                      <th scope="col">{t("desktop.quick.size")}</th>
                      <th scope="col">{t("desktop.quick.maxWidth")}</th>
                      <th scope="col">{t("desktop.quick.maxHeight")}</th>
                      <th scope="col">
                        {t("desktop.quick.estimatedSize", {
                          format:
                            formats.find((format) => format.value === settings.output_format)
                              ?.label ?? "",
                        })}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <th scope="row">{t("desktop.quick.fullResolution")}</th>
                      <td>{t("desktop.quick.original")}</td>
                      <td>{t("desktop.quick.original")}</td>
                      <td>{t("desktop.quick.source")}</td>
                    </tr>
                    {sizes.map(({ label, width, height }) => (
                      <tr key={width}>
                        <th scope="row">{label}</th>
                        <td>{width.toLocaleString(getLocale())} px</td>
                        <td>{height.toLocaleString(getLocale())} px</td>
                        <td>{estimateSize(width, height, settings)}</td>
                      </tr>
                    ))}
                    <tr>
                      <th scope="row">{t("desktop.quick.custom")}</th>
                      <td>{t("desktop.quick.userDefined")}</td>
                      <td>{t("desktop.quick.userDefined")}</td>
                      <td>{t("desktop.quick.source")}</td>
                    </tr>
                  </tbody>
                </table>
              ) : null}
              {help === "network" ? (
                <>
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">{t("desktop.quick.networkMode")}</th>
                        <th scope="col">{t("desktop.quick.networkStart")}</th>
                        <th scope="col">{t("desktop.quick.networkMax")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {NETWORK_PROFILES.map((profile) => (
                        <tr key={profile}>
                          <th scope="row">{t(`desktop.quick.${profile}`)}</th>
                          <td>
                            {t("desktop.quick.requestsPerSecond", {
                              rate: NETWORK_PACING[profile].start_rps,
                            })}
                          </td>
                          <td>
                            {t("desktop.quick.requestsPerSecond", {
                              rate: NETWORK_PACING[profile].max_rps,
                            })}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <p>{t("desktop.quick.networkAdaptive")}</p>
                </>
              ) : null}
            </div>
          ) : (
            <>
              <PreferenceRow
                title={t("desktop.advanced.dimensions")}
                description={t("desktop.advanced.dimensionsDesc")}
              >
                <DimensionInputs settings={settings} commit={commit} />
              </PreferenceRow>

              <PreferenceRow
                title={t("desktop.advanced.retries")}
                description={t("desktop.advanced.retriesDesc")}
              >
                <input
                  className="dz-field dz-number-control"
                  type="number"
                  min="0"
                  max="100"
                  aria-label={t("desktop.advanced.retries")}
                  value={settings.retries}
                  onChange={(event) => commit({ retries: Number(event.currentTarget.value) })}
                />
              </PreferenceRow>

              <PreferenceRow
                title={t("desktop.advanced.resumeCache")}
                description={t("desktop.advanced.resumeCacheDesc")}
              >
                <CacheFolderControl
                  folder={settings.cache_dir}
                  onChoose={() => void chooseDirectory("cache_dir")}
                />
              </PreferenceRow>

              <HeaderEditor
                headers={settings.headers}
                onChange={(headers) => commit({ headers })}
              />

              {error ? (
                <p id="dz-settings-error" role="alert">
                  {error}
                </p>
              ) : null}
              <button type="button" className="dz-btn-ghost dz-settings-reset" onClick={onReset}>
                {t("desktop.settings.reset")}
              </button>
            </>
          )}
        </div>
      </dialog>
    </section>
  );
}

function CacheFolderControl({ folder, onChoose }: { folder: string | null; onChoose(): void }) {
  return (
    <div className="dz-cache-control">
      {folder ? <span title={folder}>{folderName(folder)}</span> : null}
      <button type="button" className="dz-btn-secondary" onClick={onChoose}>
        {t(folder ? "desktop.advanced.change" : "desktop.advanced.choose")}
      </button>
    </div>
  );
}

const emptyHeader: RequestHeader = { name: "", value: "" };

function HeaderEditor({
  headers,
  onChange,
}: {
  headers: readonly RequestHeader[];
  onChange(headers: readonly RequestHeader[]): void;
}) {
  const rows = headers.length ? headers : [emptyHeader];
  const addButton = useRef<HTMLButtonElement>(null);
  const focusNewRow = useRef(false);

  function edit(index: number, patch: Partial<RequestHeader>) {
    onChange(
      rows.map((header, position) => (position === index ? { ...header, ...patch } : header)),
    );
  }

  return (
    <details className="dz-headers-disclosure">
      <summary className="dz-btn-ghost dz-disclosure">{t("desktop.advanced.headers")}</summary>
      <p>{t("desktop.advanced.headersDesc")}</p>
      {rows.map((header, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: Rows have no identity beyond their order; removing one moves focus to Add header.
        <div className="dz-header-row" key={index}>
          <label>
            <span>{t("desktop.advanced.headerName")}</span>
            <input
              ref={(input) => {
                if (input && index === rows.length - 1 && focusNewRow.current) {
                  focusNewRow.current = false;
                  input.focus();
                }
              }}
              className="dz-field dz-field--mono"
              type="text"
              spellCheck={false}
              value={header.name}
              onChange={(event) => edit(index, { name: event.currentTarget.value })}
            />
          </label>
          <label>
            <span>{t("desktop.advanced.headerValue")}</span>
            <input
              className="dz-field dz-field--mono"
              type="text"
              spellCheck={false}
              value={header.value}
              onChange={(event) => edit(index, { value: event.currentTarget.value })}
            />
          </label>
          <button
            type="button"
            className="dz-btn-ghost dz-btn-icon"
            aria-label={t("desktop.advanced.removeHeader")}
            disabled={rows.length === 1 && !header.name && !header.value}
            onClick={() => {
              addButton.current?.focus();
              onChange(rows.filter((_, position) => position !== index));
            }}
          >
            <span aria-hidden="true">×</span>
          </button>
        </div>
      ))}
      <button
        ref={addButton}
        type="button"
        className="dz-btn-ghost dz-header-add"
        onClick={() => {
          focusNewRow.current = true;
          onChange([...rows, emptyHeader]);
        }}
      >
        {t("desktop.advanced.addHeader")}
      </button>
    </details>
  );
}

function DimensionInputs({
  settings,
  commit,
}: {
  settings: DesktopSettings;
  commit(patch: Partial<DesktopSettings>): void;
}) {
  return (
    <div className="dz-size-control">
      <label>
        <span>{t("desktop.advanced.width")}</span>
        <input
          className="dz-field dz-number-control"
          type="number"
          name="max_width"
          min="1"
          max={formatLimit(settings.output_format)}
          value={settings.max_width ?? ""}
          onChange={(event) =>
            commit({
              max_width: event.currentTarget.value ? Number(event.currentTarget.value) : null,
            })
          }
        />
      </label>
      <span aria-hidden="true">×</span>
      <label>
        <span>{t("desktop.advanced.height")}</span>
        <input
          className="dz-field dz-number-control"
          type="number"
          name="max_height"
          min="1"
          max={formatLimit(settings.output_format)}
          value={settings.max_height ?? ""}
          onChange={(event) =>
            commit({
              max_height: event.currentTarget.value ? Number(event.currentTarget.value) : null,
            })
          }
        />
      </label>
    </div>
  );
}

function formatOptions(settings: DesktopSettings) {
  const maximum = Math.max(settings.max_width ?? 0, settings.max_height ?? 0);
  return formatChoices().map((format) => ({
    ...format,
    disabled: maximum > formatLimit(format.value),
    hint: t(`desktop.quick.hint.${optionFor(format.value).hint}` as I18nKey),
  }));
}

function syncDialog(dialog: HTMLDialogElement, panel: SettingsPanel | null): void {
  const isOpen = dialog.open || dialog.hasAttribute("open");
  if (panel && !isOpen) {
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  } else if (!panel && isOpen) {
    if (typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
  }
}

function CompressionControl({
  settings,
  commit,
}: {
  settings: DesktopSettings;
  commit(patch: Partial<DesktopSettings>): void;
}) {
  const id = useId();
  const option = optionFor(settings.output_format);
  const supported = option.compression_supported;
  const warning =
    option.compression_warning_above !== undefined &&
    settings.compression > option.compression_warning_above;
  return (
    <label
      className="dz-compression-control"
      htmlFor={id}
      title={t(
        supported ? "desktop.quick.compressionInfo" : "desktop.quick.compressionUnavailable",
      )}
    >
      <span>{t("desktop.quick.compression")}</span>
      <output htmlFor={id}>
        {warning ? (
          <span
            id={`${id}-warning`}
            className="dz-compression-warning"
            role="img"
            aria-label={t("desktop.quick.compressionWarning")}
            title={t("desktop.quick.compressionWarning")}
          >
            ⚠
          </span>
        ) : null}
        {settings.compression}%
      </output>
      <input
        id={id}
        className="dz-range"
        type="range"
        min="0"
        max="100"
        step="1"
        aria-label={t("desktop.quick.compression")}
        aria-describedby={warning ? `${id}-warning` : undefined}
        disabled={!supported}
        value={settings.compression}
        onInput={(event) => {
          if (supported) commit({ compression: Number(event.currentTarget.value) });
        }}
      />
    </label>
  );
}
