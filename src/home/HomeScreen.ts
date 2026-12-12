/** Branded cold-start landing before setup. */
export class HomeScreen {
  readonly root: HTMLElement;

  constructor(onLaunch: () => void) {
    this.root = document.createElement("div");
    this.root.id = "home-screen";
    this.root.className = "screen active";
    this.root.innerHTML = `
      <div class="home-atmosphere" aria-hidden="true">
        <div class="home-sky"></div>
        <div class="home-cloud home-cloud-a"></div>
        <div class="home-cloud home-cloud-b"></div>
        <div class="home-cloud home-cloud-c"></div>
        <div class="home-rain"></div>
        <div class="home-vignette"></div>
      </div>
      <div class="home-content">
        <p class="home-brand">Stormforge</p>
        <h1 class="home-headline">Build a storm. Watch it breathe.</h1>
        <p class="home-lede">
          Edit a sounding, draw fronts, and run clouds and rain — in the browser or as a desktop app.
        </p>
        <div class="home-actions">
          <button type="button" class="primary home-launch" id="home-launch">Launch setup</button>
          <a
            class="home-secondary"
            href="https://github.com/weatherin2d/stormforge"
            target="_blank"
            rel="noopener noreferrer"
          >Source on GitHub</a>
        </div>
      </div>
    `;

    this.root.querySelector("#home-launch")!.addEventListener("click", () => {
      onLaunch();
    });
  }

  show(): void {
    this.root.classList.add("active");
  }

  hide(): void {
    this.root.classList.remove("active");
  }
}
