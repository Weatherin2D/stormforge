/** Labelled sliders, lists and switches that read and write one setting each. */

export interface Field {
  root: HTMLElement;
  /** Shows the setting as it is now. */
  sync(): void;
}

export function make<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text) el.textContent = text;
  return el;
}

export function button(text: string, press: () => void, title = ""): HTMLButtonElement {
  const b = make("button", "", text);
  b.type = "button";
  if (title) b.title = title;
  b.addEventListener("click", press);
  return b;
}

export function slider(name: string, range: [number, number, number], show: (v: number) => string, get: () => number, set: (v: number) => void): Field {
  const root = make("label", "slide");
  const val = make("span", "slide__val");
  const input = make("input");
  input.type = "range";
  [input.min, input.max, input.step] = range.map(String);
  root.append(make("span", "slide__name", name), val, input);
  const sync = () => {
    input.value = String(get());
    val.textContent = show(get());
    input.style.setProperty("--fill", `${(100 * (Number(input.value) - range[0])) / (range[1] - range[0])}%`);
  };
  input.addEventListener("input", () => {
    set(Number(input.value));
    sync();
  });
  return { root, sync };
}

export function choice<T extends string>(name: string, all: readonly (readonly [T, string])[], get: () => T, set: (v: T) => void): Field {
  const root = make("label", "surface-field", name);
  const select = make("select");
  for (const [v, text] of all) select.append(new Option(text, v));
  root.append(select);
  select.addEventListener("change", () => set(select.value as T));
  return { root, sync: () => void (select.value = get()) };
}

export function check(name: string, get: () => boolean, set: (v: boolean) => void, title = ""): Field {
  const root = make("label", "check-inline");
  const input = make("input");
  input.type = "checkbox";
  root.title = title;
  root.append(input, name);
  input.addEventListener("change", () => set(input.checked));
  return { root, sync: () => void (input.checked = get()) };
}

export function words(name: string, get: () => string, set: (v: string) => void): Field {
  const root = make("label", "surface-field", name);
  const input = make("input");
  input.type = "text";
  input.maxLength = 60;
  root.append(input);
  input.addEventListener("input", () => set(input.value));
  return { root, sync: () => void (input.value = get()) };
}

export const percent = (v: number): string => `${Math.round(v * 100)}%`;
export const metres = (v: number): string => (v >= 1000 ? `${(v / 1000).toFixed(1)} km` : `${Math.round(v)} m`);
export const condition = (v: number): string => (v < 0.25 ? "Broken up" : v < 0.5 ? "Worn" : v < 0.8 ? "Good" : "Like new");
