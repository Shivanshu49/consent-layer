/* global document, navigator */
// The guide and video link also work when JavaScript is off.
const watch = document.querySelector(".watch");
const video = document.querySelector("video");
watch.addEventListener("click", async (event) => {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  video.src = watch.href;
  video.hidden = false;
  watch.hidden = true;
  video.focus({ preventScroll: true });
  try {
    await video.play();
  } catch {
    video.hidden = true;
    watch.hidden = false;
    watch.focus({ preventScroll: true });
    globalThis.location.href = watch.href;
  }
});
for (const code of document.querySelectorAll("pre:not(.json) code")) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "copy";
  button.setAttribute("aria-live", "polite");
  button.textContent = "Copy";
  let timer;
  button.addEventListener("click", async () => {
    globalThis.clearTimeout(timer);
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.textContent = "Copied";
    } catch {
      const range = document.createRange();
      range.selectNodeContents(code);
      const selection = globalThis.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      button.textContent = "Selected";
    }
    timer = globalThis.setTimeout(() => {
      button.textContent = "Copy";
    }, 2000);
  });
  code.after(button);
}
const items = Array.from(document.querySelectorAll('nav a[href^="#"]'));
const sections = items.map((link) => document.querySelector(link.hash));
function highlight() {
  const atEnd =
    globalThis.scrollY + globalThis.innerHeight >=
    document.documentElement.scrollHeight - 2;
  const index = atEnd
    ? items.length - 1
    : Math.max(
        0,
        sections.findLastIndex(
          (section) => section.getBoundingClientRect().top <= 135,
        ),
      );
  if (items[index].hasAttribute("aria-current")) return;
  for (const item of items) item.removeAttribute("aria-current");
  items[index].setAttribute("aria-current", "location");
}
highlight();
globalThis.addEventListener("scroll", highlight, { passive: true });
globalThis.addEventListener("resize", highlight);
