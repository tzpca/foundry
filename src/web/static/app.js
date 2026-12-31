document.querySelectorAll("[data-paste-target]").forEach((button) => {
  button.addEventListener("click", async () => {
    const target = document.getElementById(button.getAttribute("data-paste-target") || "");
    if (!(target instanceof HTMLTextAreaElement)) return;
    try {
      target.value = await navigator.clipboard.readText();
    } catch {
      target.focus();
    }
  });
});
