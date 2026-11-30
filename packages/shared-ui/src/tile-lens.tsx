type LensState = "entry" | "failed" | "completed";

export function TileLens({ state, status }: { state: LensState; status?: number }) {
  const showStatus =
    status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599;
  return (
    <figure className="dz-tile-lens" data-state={state} aria-hidden="true">
      <div className="dz-lens-panes">
        <span />
        <span />
        <span />
        <span />
      </div>
      {showStatus && <span className="dz-lens-status">{status}</span>}
    </figure>
  );
}
