// Decorative icons inherit the control's color. Keep a text label on the control.
(() => {
  "use strict";

  const paths = {
    account: "M4 21v-2a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v2M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0",
    arrow: "M4 12h16m-7-7 7 7-7 7",
    arrowLeft: "M20 12H4m7-7-7 7 7 7",
    chevron: "m9 5 7 7-7 7",
    close: "m6 6 12 12M6 18 18 6",
    check: "m4 12 5 5L20 6",
    alert: "M10.3 4a2 2 0 0 1 3.4 0l8 14a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3zM12 9v5m0 3v.1",
    box: "m12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5M12 12v10M7.5 4.5l9 5",
    clock: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 6v6l4 2",
    receipt: "M5 3h14v18l-3.5-2L12 21l-3.5-2L5 21zM9 8h6m-6 4h6m-6 4h3",
    wallet: "M20 9V7H6a2 2 0 0 1 0-4h12v4M4 5v13a2 2 0 0 0 2 2h14v-4m1-5h-5a2.5 2.5 0 1 0 0 5h5z",
    qr: "M3 3h6v6H3zM15 3h6v6h-6zM3 15h6v6H3zM14 14h3v3h4m-7 1v3h3m4-7v-1m0 8h-1",
    sliders: "M3 7h3m5 0h10M3 17h10m5 0h3M11 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M18 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0",
    eye: "M2 12q10-15 20 0-10 15-20 0M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
    eyeOff: "M3 3l18 18M6 6q-2 1-4 6 6 9 14 6M10 5q7-2 12 7l-3 4M9 10a3 3 0 0 0 5 4",
    ticket: "M3 5h18v5a2 2 0 0 0 0 4v5H3v-5a2 2 0 0 0 0-4zM14 5v3m0 3v2m0 3v3",
    book: "M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5q-6-2-10 1v14",
    menu: "M3 6h18M3 12h18M3 18h18",
    store: "M3 10 5 4h14l2 6a3 3 0 0 1-6 0 3 3 0 0 1-6 0 3 3 0 0 1-6 0m2 3v7h14v-7M10 20v-4h4v4",
    gift: "M3 9h18v4H3zM5 13v8h14v-8M12 9v12M12 9C10 0 2 3 6 8q2 1 6 1C14 0 22 3 18 8q-2 1-6 1",
    chart: "M3 3v18h18M8 16v-5m5 5V6m5 10V9",
    catalog: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
    calendar: "M3 5h18v16H3zM3 10h18M8 3v4m8-4v4M8 14h2m4 0h2m-8 3h2",
    video: "M3 4h18v16H3zM10 8l6 4-6 4z",
    pin: "M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 0 1 16 0M15 10a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
    logout: "M10 4H4v16h6M9 12h12m-5-5 5 5-5 5",
    refresh: "M21 10a9 9 0 1 0-2 8M21 4v6h-6",
    search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6"
  };

  window.GUNPLA_ICON = (name) =>
    `<svg class="icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`;

  window.GUNPLA_LIGHTNING = (brand, { delayFirstStrike = false } = {}) => {
    const word = brand.querySelector("b");
    if (word.querySelector(".brand-strike")) return;
    word.insertAdjacentHTML("beforeend", `<svg class="brand-strike" aria-hidden="true" viewBox="0 0 160 32" preserveAspectRatio="none">
      <path pathLength="1" stroke-width="3"/>
      <path pathLength="1" stroke="white" stroke-width="1.2"/>
      <path pathLength="1" stroke-width="1.3"/>
      <path class="brand-sparks" d="M154 17l3 -5m-4 10 6 -1m-10 5 5 3m-15 -11 4 -1"/>
    </svg>`);
    const strike = word.lastElementChild;
    if (delayFirstStrike) strike.classList.add("brand-delayed");
    const [edge, core, forks] = strike.children;
    function draw() {
      const y = () => 20 + Math.round(Math.random() * 6);
      const fork = 64 + Math.round(Math.random() * 20);
      const main = `M2 21 16 12 13 22 29 7 23 23 48 ${y()} 44 26 ${fork} 21 ${fork - 5} 26 114 ${y()} 110 26 155 21`;
      edge.setAttribute("d", main);
      core.setAttribute("d", main);
      forks.setAttribute("d", `M16 12 10 5 19 7 23 1 M${fork} 21 l10 -2 -3 4 16 -4 M114 22 l9 4 9 -2 6 5`);
    }
    draw();
    // CSS owns the interval. Reuse the same paths until this header unmounts.
    strike.addEventListener("animationiteration", event => {
      if (event.animationName === "brand-charge") draw();
    });
  };
})();
