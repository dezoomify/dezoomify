interface ZoomLevel {
  value: number;
  min: number;
  max: number;
}

interface ZoomLabels {
  out: string;
  level: string;
  in: string;
}

const SLIDER_MAX = 120;
const BUTTON_FACTOR = 1.25;

/** Zoom values are positive image scales. Logarithmic spacing keeps the fit end usable for large images. */
export function mountZoomControl(
  host: HTMLElement,
  labels: ZoomLabels,
  onChange: (value: number) => void,
  locale?: string,
): (level: ZoomLevel) => void {
  const percentage = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 2,
  });
  host.classList.add("dz-zoom-control", "dz-control-group", "dz-control-group--pill");
  host.innerHTML = `
    <button type="button" class="dz-btn-ghost dz-btn-ghost--flush dz-btn-icon" disabled>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
        <circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.2 15.2 5.3 5.3M7.5 10.5h6"/>
      </svg>
    </button>
    <div class="dz-slider">
      <input class="dz-range dz-slider-input" type="range" min="0" max="${SLIDER_MAX}" step="1" value="0" disabled>
    </div>
    <button type="button" class="dz-btn-ghost dz-btn-ghost--flush dz-btn-icon" disabled>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
        <circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.2 15.2 5.3 5.3M7.5 10.5h6m-3-3v6"/>
      </svg>
    </button>`;
  const [out, zoomIn] = host.querySelectorAll("button");
  const slider = host.querySelector("input");
  if (!out || !zoomIn || !slider) throw new Error("Missing zoom controls");
  out.setAttribute("aria-label", labels.out);
  zoomIn.setAttribute("aria-label", labels.in);
  slider.setAttribute("aria-label", labels.level);

  let state: ZoomLevel = { value: 1, min: 1, max: 1 };
  out.addEventListener("click", () => onChange(Math.max(state.min, state.value / BUTTON_FACTOR)));
  zoomIn.addEventListener("click", () =>
    onChange(Math.min(state.max, state.value * BUTTON_FACTOR)),
  );
  slider.addEventListener("input", () => {
    const position = slider.valueAsNumber / SLIDER_MAX;
    if (position === 0) onChange(state.min);
    else if (position === 1) onChange(state.max);
    else onChange(state.min * (state.max / state.min) ** position);
  });

  return ({ value, min, max }) => {
    value = Math.max(min, Math.min(max, value));
    state = { value, min, max };
    const position = max > min ? Math.log(value / min) / Math.log(max / min) : 0;
    slider.valueAsNumber = Math.round(position * SLIDER_MAX);
    slider.style.setProperty("--dz-slider-position", `${position * 100}%`);
    slider.setAttribute("aria-valuetext", percentage.format(value));
    slider.disabled = max <= min;
    out.disabled = value <= min;
    zoomIn.disabled = value >= max;
  };
}
