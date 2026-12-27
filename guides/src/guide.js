if (document.querySelector("#collection") && /^#(search|project|thread)$/.test(location.hash)) {
  location.replace("start.html" + location.hash);
}
for (const quiz of document.querySelectorAll(".quiz")) {
  const buttons = Array.from(quiz.querySelectorAll("button"));
  buttons.forEach((button, i) =>
    button.addEventListener("click", () => {
      for (const b of buttons) b.setAttribute("aria-pressed", String(button === b));
      const ok = Number(quiz.dataset.right) === i;
      quiz.querySelector("[role=status]").textContent =
        (ok ? "Correct. " : "Try again. ") + quiz.dataset.answer;
    }),
  );
}
for (const btn of document.querySelectorAll(".command button")) {
  btn.addEventListener("click", async () => {
    const code = btn.previousElementSibling;
    try {
      await navigator.clipboard.writeText(code.textContent);
      btn.textContent = "Copied";
    } catch {
      const range = document.createRange();
      range.selectNodeContents(code);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      btn.textContent = "Selected · copy manually";
    }
  });
}
