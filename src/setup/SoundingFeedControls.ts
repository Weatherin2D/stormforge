import {
  DOMAIN_EDGES,
  isDomainEdge,
  type DomainEdge,
} from "../sim/boundarySoundings";

export interface SoundingFeedState {
  edges: DomainEdge[];
  synopticModel: boolean;
}

const EDGE_LABEL: Record<DomainEdge, string> = {
  west: "West",
  east: "East",
  south: "South",
  north: "North",
};

/** Edge-target and synoptic-model controls for a sounding panel. */
export function soundingFeedMarkup(prefix: string): string {
  const chips = DOMAIN_EDGES.map(
    (edge) =>
      `<button type="button" class="edge-chip active" data-edge="${edge}" aria-pressed="true">${EDGE_LABEL[edge]}</button>`,
  ).join("");
  return `
    <div class="sounding-feed" data-feed="${prefix}">
      <div class="sounding-feed-row">
        <span class="sounding-feed-label">Update edges</span>
        <div class="edge-chip-row" role="group" aria-label="Edges that receive this sounding">${chips}</div>
      </div>
      <label class="check-inline">
        <input id="${prefix}-synoptic-model" type="checkbox" />
        Feed edges from the synoptic model
      </label>
      <p class="hint sounding-feed-status" id="${prefix}-feed-status">
        Applying writes this sounding into the selected edges only. The run keeps going.
      </p>
    </div>
  `;
}

export function defaultSoundingFeed(): SoundingFeedState {
  return { edges: [...DOMAIN_EDGES], synopticModel: false };
}

export function bindSoundingFeed(
  root: HTMLElement,
  prefix: string,
  onChange?: (state: SoundingFeedState) => void,
): {
  getState: () => SoundingFeedState;
  setState: (state: Partial<SoundingFeedState>) => void;
  setStatus: (text: string) => void;
  setDisabled: (disabled: boolean) => void;
} {
  const host = root.querySelector(`[data-feed="${prefix}"]`) as HTMLElement | null;
  const model = root.querySelector(
    `#${prefix}-synoptic-model`,
  ) as HTMLInputElement | null;
  const status = root.querySelector(
    `#${prefix}-feed-status`,
  ) as HTMLElement | null;
  let edges = new Set<DomainEdge>(DOMAIN_EDGES);

  const chips = () =>
    host
      ? Array.from(host.querySelectorAll<HTMLButtonElement>(".edge-chip"))
      : [];

  const paint = () => {
    for (const chip of chips()) {
      const edge = chip.dataset.edge ?? "";
      const on = isDomainEdge(edge) && edges.has(edge);
      chip.classList.toggle("active", on);
      chip.setAttribute("aria-pressed", on ? "true" : "false");
    }
  };

  const emit = () => {
    onChange?.(api.getState());
  };

  const api = {
    getState(): SoundingFeedState {
      return {
        edges: DOMAIN_EDGES.filter((edge) => edges.has(edge)),
        synopticModel: !!model?.checked,
      };
    },
    setState(state: Partial<SoundingFeedState>) {
      if (state.edges) {
        edges = new Set(state.edges.filter((edge) => isDomainEdge(edge)));
      }
      if (state.synopticModel != null && model) {
        model.checked = state.synopticModel;
      }
      paint();
    },
    setStatus(text: string) {
      if (status) status.textContent = text;
    },
    setDisabled(disabled: boolean) {
      for (const chip of chips()) chip.disabled = disabled;
      if (model) model.disabled = disabled;
    },
  };

  host?.addEventListener("click", (ev) => {
    const chip = (ev.target as HTMLElement).closest(
      ".edge-chip",
    ) as HTMLButtonElement | null;
    if (!chip || chip.disabled) return;
    const edge = chip.dataset.edge ?? "";
    if (!isDomainEdge(edge)) return;
    if (edges.has(edge)) {
      // Keep the last edge selected so the same edge can be edited and applied again.
      if (edges.size === 1) return;
      edges.delete(edge);
    } else {
      edges.add(edge);
    }
    paint();
    emit();
  });
  model?.addEventListener("change", () => emit());
  paint();
  return api;
}

export function edgeListLabel(edges: DomainEdge[]): string {
  if (!edges.length) return "no edges";
  if (edges.length === DOMAIN_EDGES.length) return "all edges";
  return edges.map((edge) => EDGE_LABEL[edge]).join(", ");
}
