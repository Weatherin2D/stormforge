/** Branded cold-start landing before setup. */
export class HomeScreen {
  readonly root: HTMLElement;

  constructor(onLaunch: () => void) {
    this.root = document.createElement("div");
    this.root.id = "home-screen";
    this.root.className = "screen active";
    this.root.innerHTML = `
      <div class="home-picture" role="img" aria-label="A storm with rain falling beneath it, rendered in Stormforge"></div>
      <div class="home-content">
        <h1>Stormforge</h1>
        <p class="home-lede">
          Shape the atmosphere, draw the fronts, then watch the storm you set up grow in 3D and on 2D maps.
        </p>
        <div class="home-actions">
          <button type="button" class="primary home-launch" id="home-launch">Set up a storm</button>
          <a
            href="https://github.com/weatherin2d/stormforge"
            target="_blank"
            rel="noopener noreferrer"
          >Source code</a>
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
