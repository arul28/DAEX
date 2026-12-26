export function triggerBrowserDownload(filename: string, text: string, mimeType = "text/markdown;charset=utf-8") {
  const blob = new Blob([text], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  let appended = false;
  try {
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    appended = true;
    anchor.click();
  } finally {
    if (appended) {
      document.body.removeChild(anchor);
    }
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
