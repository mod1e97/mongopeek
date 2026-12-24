// Loaded before the page paints, so a saved theme never flashes the wrong colours.
if (localStorage.theme) document.documentElement.dataset.theme = localStorage.theme;
