(() => {
  const root = document.getElementById("yok-app");
  const initialTitle = document.title;
  const pages = root.querySelectorAll(".page");
  const home = root.querySelector("#home");
  const nav = root.querySelector("#main-nav-links");
  const menu = root.querySelector(".menu");
  const navLinks = nav.querySelectorAll("a");
  const sectionScroll = {
    block: "start",
    behavior: "instant",
    container: "nearest",
  };

  function setMenu(open) {
    nav.classList.toggle("open", open);
    menu.setAttribute("aria-expanded", String(open));
    menu.setAttribute("aria-label", open ? "Close menu" : "Open menu");
  }

  function showDestination(id, scroll = true) {
    if (home && (id === "blog" || /^artikel-[a-z0-9-]+$/.test(id))) {
      location.replace(id === "blog" ? "/artikel" : "/artikel/" + id.slice("artikel-".length));
      return;
    }
    if (!home) return;
    const element = document.getElementById(id);
    const destination =
      element && root.contains(element) && element.closest(".page")
        ? element
        : home;
    const currentPage = destination.closest(".page");

    for (const page of pages) {
      page.classList.toggle("active", page === currentPage);
    }

    const activeSection =
      destination === home ? "#about" : "#" + destination.id;
    for (const link of navLinks) {
      if (link.hash === activeSection)
        link.setAttribute("aria-current", "location");
      else link.removeAttribute("aria-current");
    }
    setMenu(false);

    document.title =
      currentPage.id === "kontak" ? "Contact \u2014 YokMabar" : initialTitle;

    if (!scroll) return;
    if (destination === currentPage) {
      window.scrollTo({ top: 0, behavior: "instant" });
    } else {
      destination.scrollIntoView(sectionScroll);
    }
  }

  menu.addEventListener("click", () =>
    setMenu(!nav.classList.contains("open")),
  );
  root.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && nav.classList.contains("open")) {
      setMenu(false);
      menu.focus();
    }
  });

  root.addEventListener("click", (event) => {
    const link = event.target.closest('a[href^="/#"]');
    if (
      !home ||
      !link ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.altKey
    )
      return;

    const hash = link.hash;
    event.preventDefault();
    if (location.hash === hash) showDestination(hash.slice(1));
    else location.hash = hash;
  });

  window.addEventListener("hashchange", () =>
    showDestination(location.hash.slice(1)),
  );
  showDestination(location.hash.slice(1), Boolean(location.hash));
  if (root.querySelector(".price-tabs")) initPricing();
  if (root.querySelector("#article-list")) initArticles();

  function initPricing() {
    const priceTabs = root.querySelector(".price-tabs");
    const priceMain = root.querySelector(".price-main");
    const priceHeader = root.querySelector(".site-header");
    const priceDesktop = window.matchMedia("(width > 840px)");

    function updateTabOrientation() {
      priceTabs.setAttribute(
        "aria-orientation",
        priceDesktop.matches ? "vertical" : "horizontal",
      );
    }

    updateTabOrientation();
    priceDesktop.addEventListener("change", updateTabOrientation);
    const tabs = Array.from(priceTabs.querySelectorAll('[role="tab"]'));

    function selectGame(selected) {
      if (
        priceDesktop.matches &&
        priceMain.getBoundingClientRect().top <
          priceHeader.getBoundingClientRect().bottom
      ) {
        priceMain.scrollIntoView(sectionScroll);
      }
      for (const tab of tabs) {
        const active = tab === selected;
        tab.setAttribute("aria-selected", String(active));
        tab.tabIndex = active ? 0 : -1;
        document.getElementById(tab.getAttribute("aria-controls")).hidden =
          !active;
      }
    }

    priceTabs.addEventListener("click", (event) => {
      const tab = event.target.closest('[role="tab"]');
      if (tab) selectGame(tab);
    });

    priceTabs.addEventListener("keydown", (event) => {
      const index = tabs.indexOf(event.target);
      const destinations = {
        ArrowLeft: (index - 1 + tabs.length) % tabs.length,
        ArrowRight: (index + 1) % tabs.length,
        ArrowUp:
          (index - (priceDesktop.matches ? 1 : 2) + tabs.length) % tabs.length,
        ArrowDown: (index + (priceDesktop.matches ? 1 : 2)) % tabs.length,
        Home: 0,
        End: tabs.length - 1,
      };
      if (index < 0 || !Object.hasOwn(destinations, event.key)) return;
      event.preventDefault();
      const tab = tabs[destinations[event.key]];
      selectGame(tab);
      tab.focus();
    });
  }

  function initArticles() {
    const list = root.querySelector("#article-list");
    const input = root.querySelector("#article-search");
    const count = root.querySelector("#article-count");
    const pager = root.querySelector("#article-pagination");
    const empty = root.querySelector("#article-empty");
    const pageSize = 6;
    let page = 1;

    function renderArticles() {
      const cards = Array.from(list.querySelectorAll("article"));
      const query = input.value.trim().toLocaleLowerCase("id");
      const matches = cards.filter((card) =>
        card.textContent.toLocaleLowerCase("id").includes(query),
      );
      const pageCount = Math.max(1, Math.ceil(matches.length / pageSize));
      const offset = (page - 1) * pageSize;
      const visible = new Set(matches.slice(offset, offset + pageSize));

      for (const card of cards) card.hidden = !visible.has(card);
      count.textContent =
        matches.length === 1
          ? "1 article found"
          : matches.length + " articles found";
      if (pageCount > 1)
        count.textContent += " · Page " + page + " of " + pageCount;
      empty.hidden = matches.length > 0;
      pager.hidden = pageCount === 1;
      pager.replaceChildren();
      if (pager.hidden) return;

      function addButton(label, target, disabled) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = label;
        button.disabled = disabled;
        if (label === String(page)) button.setAttribute("aria-current", "page");
        button.addEventListener("click", () => {
          const restoreFocus = document.activeElement === button;
          page = target;
          renderArticles();
          if (restoreFocus)
            pager
              .querySelector('[aria-current="page"]')
              ?.focus({ preventScroll: true });
          list.scrollIntoView(sectionScroll);
        });
        pager.append(button);
      }

      addButton("Previous", page - 1, page === 1);
      for (let number = 1; number <= pageCount; number++)
        addButton(String(number), number, false);
      addButton("Next", page + 1, page === pageCount);
    }

    input.addEventListener("input", () => {
      page = 1;
      renderArticles();
    });
    renderArticles();
  }
})();
